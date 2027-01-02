import { HttpServer, Logger } from '@nestjs/common';
import {
  BaseRpcContext,
  CustomTransportStrategy,
  MessageHandler,
  RpcException,
  Server,
} from '@nestjs/microservices';
import {
  CLIENT_CAPABILITIES_META_KEY,
  InputResponses,
  McpServer,
  GetPromptResult,
  isInputRequiredResult,
  MissingRequiredClientCapabilityError,
  ListToolsResult,
  ProtocolError,
  PromptArgument,
  ReadResourceResult,
  ServerCapabilities,
  ProtocolErrorCode,
  ServerContext,
} from '@modelcontextprotocol/server';
import { firstValueFrom } from 'rxjs';
import { z } from 'zod';
import {
  advertisedOutputSchema,
  assertNoMcpParamHeaderMirroring,
  findUnadvertisedZodOutputSchema,
  resolveToolSchema,
} from './tool-schema';
import type { ToolInputSchema } from '../decorators/tool.decorator';

import {
  MCP_PROMPT_METADATA_KEY,
  MCP_PUBLIC_METADATA_KEY,
  MCP_RESOURCE_METADATA_KEY,
  MCP_RESOURCE_TEMPLATE_METADATA_KEY,
  MCP_ROLES_MATCH_METADATA_KEY,
  MCP_ROLES_METADATA_KEY,
  MCP_SCOPES_MATCH_METADATA_KEY,
  MCP_SCOPES_METADATA_KEY,
  MCP_TOOL_METADATA_KEY,
  PromptMetadata,
  ResourceMetadata,
  ResourceTemplateMetadata,
  ToolMetadata,
} from '../decorators';
import {
  ToolAuthorizationService,
  type ToolScopeDeficiency,
} from '../services/tool-authorization.service';
import { logNonError } from '../utils/log-non-error';
import { createMcpLogger } from '../utils/mcp-logger.factory';
import type { McpRequest } from '../interfaces/mcp-tool.interface';
import type { AuthenticatedUser } from '../interfaces/authenticated-user.interface';
import type {
  DynamicPromptDefinition,
  DynamicPromptHandler,
  DynamicResourceDefinition,
  DynamicResourceHandler,
  DynamicToolDefinition,
  DynamicToolHandler,
} from '../interfaces';
import {
  mcpTransportFor,
  McpHandlerExtras,
  McpMethodRef,
} from './mcp-transport.constants';
import { McpContext, McpContextTasks, McpSessionSeed } from './mcp-context';
import { isTaskHandle, McpTaskOutcome, McpTasks } from '../tasks/mcp-tasks';
import {
  McpTaskHandle,
  McpTaskCreateOptions,
  McpTaskRequest,
  McpTaskStore,
  TASKS_EXTENSION_ID,
  ToolTaskOptions,
} from '../tasks/task.types';
import {
  McpSkillResources,
  McpSkills,
  normalizeSkillsOption,
} from '../skills/mcp-skills';
import type { McpSkillInput } from '../skills/merged-skill-files';
import type {
  Skill,
  SkillCatalogChanges,
} from '@modelcontextprotocol/server/ext/skills';
import { McpServerOptions } from './mcp-server-options.interface';
import { McpTransportContext } from './mcp-transport.interface';
import {
  matchResourceByUri,
  matchResourceTemplateByUri,
} from './resource-matcher';

/** DI token a user can wire (`{ provide: MCP_STRATEGY, useValue: strategy }`) to inject the strategy. */
export const MCP_STRATEGY = 'MCP_STRATEGY';

type Invoke = (payload: unknown, ctx: McpContext) => Promise<unknown>;

interface ToolCapability {
  metadata: ToolMetadata;
  invoke: Invoke;
}
interface ResourceCapability {
  metadata: ResourceMetadata;
  invoke: Invoke;
}
interface TemplateCapability {
  metadata: ResourceTemplateMetadata;
  invoke: Invoke;
}
interface PromptCapability {
  metadata: PromptMetadata;
  invoke: Invoke;
}

let strategyIdCounter = 0;

/** The `-32021` of a call that needs the tasks extension from a client that did not declare it. */
const missingTasksCapability = () =>
  new MissingRequiredClientCapabilityError(
    { requiredCapabilities: { extensions: { [TASKS_EXTENSION_ID]: {} } } },
    'Missing required client capability: the tasks extension',
  );

/** Whether this request declared the tasks extension in its `_meta` envelope. */
const declaresTasks = (sdkContext?: ServerContext): boolean =>
  sdkContext?.mcpReq.envelope?.[CLIENT_CAPABILITIES_META_KEY]?.extensions?.[
    TASKS_EXTENSION_ID
  ] !== undefined;

/** `task: true` and `task: {…}` as one shape; `undefined` for a tool that never runs as a task. */
const toolTaskOptions = (
  task: boolean | ToolTaskOptions | undefined,
): ToolTaskOptions | undefined =>
  task === true ? {} : task ? task : undefined;

// For `tasks/update` too: its `inputResponses` is not in the params a handler
// sees, because the SDK lifts it, as for every multi round trip, to
// `ctx.mcpReq.inputResponses`.
const TaskIdParams = z.looseObject({ taskId: z.string() });

/**
 * The default `McpServerOptions.resolveUser`: the user a Nest guard (or
 * Passport) left on `req.user`. Runs through the same cached, fail-closed path
 * as a custom resolver, so the two cannot behave differently.
 */
const readUserProperty = (rawRequest: unknown): AuthenticatedUser | undefined =>
  (rawRequest as { user?: AuthenticatedUser }).user;

/**
 * NestJS microservice transport strategy for the Model Context Protocol.
 *
 * Construct one, declare your `@McpController` classes in a module's
 * `controllers`, and connect it: `app.connectMicroservice({ strategy })`. NestJS
 * binds every `@Tool`/`@Resource`/`@Prompt` handler whose transport id matches
 * this strategy's into its `messageHandlers`. On `listen()` the strategy reads each
 * handler's MCP metadata directly off the decorated method, builds the SDK request
 * handlers, and routes invocations through the standard NestJS RPC pipeline — so
 * MCP tools get guards, pipes, interceptors, and exception filters for free.
 *
 * No `McpModule` or DI discovery service is required.
 */
export class McpStrategy extends Server implements CustomTransportStrategy {
  public override transportId: symbol;

  public readonly moduleId: string;
  protected override readonly logger: Logger;

  private readonly authService = new ToolAuthorizationService();
  private httpAdapter?: HttpServer;
  private built = false;

  /**
   * One resolved user per raw request — see {@link getUser}. Weak, so the
   * entry dies with the request object and nothing has to clear it.
   */
  private readonly resolvedUsers = new WeakMap<
    object,
    AuthenticatedUser | undefined
  >();

  private readonly tools: ToolCapability[] = [];
  private readonly resources: ResourceCapability[] = [];
  private readonly templates: TemplateCapability[] = [];
  private readonly prompts: PromptCapability[] = [];

  private readonly dynamicTools = new Map<string, ToolCapability>();
  private readonly dynamicResources = new Map<string, ResourceCapability>();
  private readonly dynamicPrompts = new Map<string, PromptCapability>();

  private readonly skills: McpSkills;
  /**
   * The skills side of `resources/*` for each server the extension was
   * attached to — see {@link McpSkills.attach}. Weak, so it dies with the server.
   */
  private readonly skillResources = new WeakMap<McpServer, McpSkillResources>();

  /**
   * The tasks of this server (`McpServerOptions.tasks`): the store and every
   * change of a task. Use it to finish a task that the host runs itself;
   * `{ provide: McpTasks, useValue: strategy.tasks }` puts it in DI.
   */
  public readonly tasks: McpTasks;

  private readonly eventListeners = new Map<
    string,
    Array<(...a: any[]) => void>
  >();

  constructor(public readonly options: McpServerOptions) {
    super();
    // A named server gets its own transport id so NestJS routes only the
    // matching `@McpController({ server })` handlers to this strategy; an
    // unnamed server uses the default shared MCP_TRANSPORT id.
    this.transportId = mcpTransportFor(options.server);
    this.moduleId = `mcp-strategy-${strategyIdCounter++}`;
    this.httpAdapter = options.httpAdapter;
    this.logger = createMcpLogger(McpStrategy.name, this.options);
    this.skills = new McpSkills(
      normalizeSkillsOption(options.skills),
      this.logger,
      () => this.announceListChanged('resources'),
    );
    this.tasks = new McpTasks(options.tasks, this.logger);
  }

  /**
   * Use this task store, for one that needs DI (a database pool). Call it
   * before the server takes traffic. The same as `tasks.store` of the options.
   */
  setTaskStore(store: McpTaskStore): void {
    this.tasks.setStore(store);
  }

  /**
   * Runs on every `tasks/get`, `tasks/update` and `tasks/cancel`, after the
   * task was found and checked against the caller, and before anything is read
   * or changed for the client. Override it in a subclass to gate these calls as
   * the tools are gated: throw a `ProtocolError` to refuse with its code;
   * anything else that it throws is `-32603` and goes only to the log.
   *
   * `context.mcpRequest.method` is the `tasks/*` method.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  protected beforeTaskRequest(
    request: McpTaskRequest,
    context: McpContext,
  ): void | Promise<void> {}

  /** Provide the Nest HTTP adapter for HTTP transports (call after NestFactory.create). */
  setHttpAdapter(adapter: HttpServer): void {
    this.httpAdapter = adapter;
  }

  // ---------------------------------------------------------------------------
  // CustomTransportStrategy lifecycle
  // ---------------------------------------------------------------------------

  async listen(callback: (err?: unknown, ...args: unknown[]) => void) {
    try {
      this.buildCapabilities();
      this.warnIfNamedServerHasNoDecoratorCapabilities();
      this.warnIfOptedOutCapabilityHasDecorators();
      this.warnIfToolListCacheHintIsPublic();
      this.warnIfDiscoverCacheHintIsPublic();
      this.warnIfServerInfoCacheHintIsPublic();
      this.assertSkillsCanBeServed();
      // Before any transport accepts traffic: a server is created synchronously
      // per session or per request, so the catalog has to exist by then.
      await this.skills.start();
      const ctx = this.createTransportContext();
      for (const transport of this.options.transports) {
        await transport.start(ctx);
      }
      callback();
    } catch (err) {
      this.logger.error('Failed to start MCP strategy', err as Error);
      callback(err);
    }
  }

  async close() {
    // Nest calls this from `app.close()` after the providers' `onModuleDestroy`
    // and `beforeApplicationShutdown` hooks (it closes the microservices in
    // `dispose()`), so work still running here may meet closed resources; a
    // host that needs it stopped first calls `tasks.shutdown()` from such a
    // hook itself. See docs/tasks.md.
    await this.tasks.shutdown();
    for (const transport of this.options.transports) {
      try {
        await transport.close();
      } catch (err) {
        this.logger.error('Error closing MCP transport', err as Error);
      }
    }
    this.eventListeners.clear();
  }

  on<
    EventKey extends string = string,
    // eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
    EventCallback extends Function = Function,
  >(event: EventKey, callback: EventCallback): void {
    const list = this.eventListeners.get(event) ?? [];
    list.push(callback as unknown as (...args: any[]) => void);
    this.eventListeners.set(event, list);
  }

  unwrap<T>(): T {
    return {
      transports: this.options.transports,
      httpAdapter: this.httpAdapter,
    } as T;
  }

  /**
   * A named server (`McpStrategy({ server })`) that bound zero decorator
   * capabilities almost certainly has a name mismatch: no
   * `@McpController({ server: <name> })` targets it, so it would serve an empty
   * endpoint silently. Warn so the misconfiguration is visible at startup.
   *
   * Scoped to named servers on purpose: an unnamed (default) server is commonly
   * populated only at runtime via `registerTool()` (see the dynamic-capabilities
   * multi-server example), and we don't want to warn on that supported pattern.
   * For the same reason the message notes dynamic registration as the escape hatch.
   */
  private warnIfNamedServerHasNoDecoratorCapabilities(): void {
    if (!this.options.server) return;
    const decoratorCount =
      this.tools.length +
      this.resources.length +
      this.templates.length +
      this.prompts.length;
    if (decoratorCount > 0) return;
    this.logger.warn(
      `MCP server '${this.options.server}' started with no @McpController ` +
        `capabilities bound to it. Check that a @McpController({ server: ` +
        `'${this.options.server}' }) exists and is listed in a module's ` +
        `controllers. (Safe to ignore if this server is populated at runtime ` +
        `via strategy.registerTool()/registerResource()/registerPrompt().)`,
    );
  }

  /**
   * `capabilities: { tools: undefined }` (or `resources`/`prompts`) opts the
   * server out of that capability, and with it out of the request handlers —
   * so decorator capabilities of that kind would be silently unreachable.
   */
  private warnIfOptedOutCapabilityHasDecorators(): void {
    const declared = this.options.capabilities ?? {};
    const counts = {
      tools: this.tools.length,
      resources: this.resources.length + this.templates.length,
      prompts: this.prompts.length,
    };
    for (const kind of ['tools', 'resources', 'prompts'] as const) {
      if (kind in declared && !declared[kind] && counts[kind] > 0) {
        this.logger.warn(
          `MCP server '${this.options.name}' opts out of the '${kind}' ` +
            `capability (capabilities.${kind} is ${String(declared[kind])}), ` +
            `so its ${counts[kind]} decorated ${kind} will not be served.`,
        );
      }
    }
  }

  /**
   * Warn — but do not refuse — when `tools/list` is hinted `cacheScope: 'public'`
   * on a server whose tool list depends on who is asking. See
   * {@link McpServerOptions.cacheHints} for what that leaks.
   *
   * A warning rather than a hard failure: a `public` hint is not *always* wrong
   * (an operator may front the endpoint with a cache keyed on the access token,
   * or know the list is uniform in ways we cannot see — authorization enforced
   * entirely inside a guard, tools registered dynamically after startup).
   * Refusing to boot on a spec-legal configuration would be overruling the
   * operator; refusing *silently* is what this actually fixes.
   */
  private warnIfToolListCacheHintIsPublic(): void {
    if (this.options.cacheHints?.['tools/list']?.cacheScope !== 'public')
      return;
    if (!this.toolListVariesByCaller()) return;
    this.logger.warn(
      `cacheHints['tools/list'].cacheScope is 'public', but this server filters ` +
        `tools/list per caller (@ToolScopes / @ToolRoles / ` +
        `allowUnauthenticatedAccess). A public result may be cached by a client ` +
        `and reused outside the requesting caller's authorization context, so one ` +
        `user's visible tool set can be served to another. Use ` +
        `cacheScope: 'private' unless the list is genuinely identical for every caller.`,
    );
  }

  /**
   * Same reasoning as {@link warnIfToolListCacheHintIsPublic}, for
   * `server/discover`: its result carries `instructions`, so when those are
   * resolved per request a `public` hint lets a shared cache serve one
   * caller's instructions to another.
   */
  private warnIfDiscoverCacheHintIsPublic(): void {
    if (this.options.cacheHints?.['server/discover']?.cacheScope !== 'public')
      return;
    if (typeof this.options.instructions !== 'function') return;
    this.logger.warn(
      `cacheHints['server/discover'].cacheScope is 'public', but instructions ` +
        `are resolved per request. A public discover result may be cached by a ` +
        `client or shared gateway and reused outside the requesting caller's ` +
        `authorization context, so one caller's instructions can be served to ` +
        `another. Use cacheScope: 'private' unless the resolver returns the same ` +
        `instructions for every caller.`,
    );
  }

  /**
   * Same reasoning, for a per-request `title` or `description`. On
   * `2026-07-28` traffic the SDK stamps the server info into the `_meta` of
   * every result, not only `server/discover`, so any `public` hint lets a
   * shared cache serve one caller's server info to another.
   */
  private warnIfServerInfoCacheHintIsPublic(): void {
    const perCaller = (['title', 'description'] as const).filter(
      (field) => typeof this.options[field] === 'function',
    );
    if (perCaller.length === 0) return;
    const publicMethods = Object.entries(this.options.cacheHints ?? {})
      .filter(([, hint]) => hint?.cacheScope === 'public')
      .map(([method]) => method);
    if (publicMethods.length === 0) return;
    this.logger.warn(
      `cacheHints for ${publicMethods.join(', ')} ` +
        `${publicMethods.length === 1 ? 'has' : 'have'} cacheScope 'public', but ` +
        `${perCaller.join(' and ')} ${perCaller.length === 1 ? 'is' : 'are'} ` +
        `resolved per caller. Every 2026-07-28 result carries the server info ` +
        `in its _meta, so a public result may be cached by a client or shared ` +
        `gateway and serve one caller's ${perCaller.join(' and ')} to another. ` +
        `Use cacheScope: 'private' unless the resolver returns the same value ` +
        `for every caller.`,
    );
  }

  // ---------------------------------------------------------------------------
  // Capability discovery — straight from the bound handlers' metadata
  // ---------------------------------------------------------------------------

  private buildCapabilities(): void {
    if (this.built) return;
    this.built = true;

    for (const [route, handler] of this.messageHandlers) {
      const extras = (handler as MessageHandler & { extras?: McpHandlerExtras })
        .extras;
      if (!extras?.mcpType) {
        // Prune stray non-MCP @MessagePattern handlers bound via the
        // undefined-transport clause, so the MCP server only sees MCP handlers.
        this.messageHandlers.delete(route);
        continue;
      }

      const { mcpType, mcpMethodKey, mcpMethodRef } = extras;
      const invoke: Invoke = (payload, ctx) =>
        this.invokeViaPipeline(handler, payload, ctx);

      switch (mcpType) {
        case 'tool':
          this.tools.push({
            metadata: this.readToolMetadata(mcpMethodRef, mcpMethodKey),
            invoke,
          });
          break;
        case 'resource':
          this.resources.push({
            metadata: this.readMetadata<ResourceMetadata>(
              MCP_RESOURCE_METADATA_KEY,
              mcpMethodRef,
              mcpMethodKey,
            ),
            invoke,
          });
          break;
        case 'resource-template':
          this.templates.push({
            metadata: this.readMetadata<ResourceTemplateMetadata>(
              MCP_RESOURCE_TEMPLATE_METADATA_KEY,
              mcpMethodRef,
              mcpMethodKey,
            ),
            invoke,
          });
          break;
        case 'prompt':
          this.prompts.push({
            metadata: this.readMetadata<PromptMetadata>(
              MCP_PROMPT_METADATA_KEY,
              mcpMethodRef,
              mcpMethodKey,
            ),
            invoke,
          });
          break;
      }
    }
  }

  private readToolMetadata(
    methodRef: McpMethodRef,
    methodKey: string,
  ): ToolMetadata {
    const base: ToolMetadata = {
      ...(Reflect.getMetadata(
        MCP_TOOL_METADATA_KEY,
        methodRef,
      ) as ToolMetadata),
    };
    if (!base.name) base.name = methodKey;
    if (!base.parameters) base.parameters = z.object({});

    const isPublic = Reflect.getMetadata(MCP_PUBLIC_METADATA_KEY, methodRef);
    const requiredScopes = Reflect.getMetadata(
      MCP_SCOPES_METADATA_KEY,
      methodRef,
    );
    const requiredScopesMatch = Reflect.getMetadata(
      MCP_SCOPES_MATCH_METADATA_KEY,
      methodRef,
    );
    const requiredRoles = Reflect.getMetadata(
      MCP_ROLES_METADATA_KEY,
      methodRef,
    );
    const requiredRolesMatch = Reflect.getMetadata(
      MCP_ROLES_MATCH_METADATA_KEY,
      methodRef,
    );
    if (isPublic !== undefined) base.isPublic = isPublic;
    if (requiredScopes) base.requiredScopes = requiredScopes;
    if (requiredScopesMatch) base.requiredScopesMatch = requiredScopesMatch;
    if (requiredRoles) base.requiredRoles = requiredRoles;
    if (requiredRolesMatch) base.requiredRolesMatch = requiredRolesMatch;
    // Fail at startup rather than serving a schema whose SEP-2243 contract we
    // cannot honour — see `assertNoMcpParamHeaderMirroring`.
    if (base.parameters) {
      assertNoMcpParamHeaderMirroring(
        base.parameters,
        `@Tool({ name: '${base.name}' })`,
      );
    }
    if (base.outputSchema) {
      this.warnUnadvertisedOutputSchema(
        base.outputSchema,
        `@Tool({ name: '${base.name}' })`,
      );
    }
    return base;
  }

  private readMetadata<T extends { name?: string }>(
    key: string,
    methodRef: McpMethodRef,
    methodKey: string,
  ): T {
    const metadata = { ...(Reflect.getMetadata(key, methodRef) as T) };
    if (!metadata.name) metadata.name = methodKey;
    return metadata;
  }

  private getTools(): ToolCapability[] {
    return [...this.tools, ...this.dynamicTools.values()];
  }

  /**
   * Whether `tools/list` can answer differently for different callers.
   *
   * `tools/list` always runs through `canAccessTool`, but that only *narrows* the
   * list when per-tool authorization is actually declared: freemium mode
   * (`allowUnauthenticatedAccess`, where an undecorated tool needs a resolved
   * `req.user`) or a tool carrying `@ToolScopes()`/`@ToolRoles()`.
   * `@PublicTool()` alone never narrows anything outside freemium mode.
   *
   * Used to judge a SEP-2549 `cacheScope: 'public'` hint on `tools/list`: a
   * public hint lets a client cache the result and reuse it across authorization
   * contexts, which on a caller-dependent list means one user's visible tool
   * set leaking to another.
   */
  private toolListVariesByCaller(): boolean {
    if (this.options.allowUnauthenticatedAccess) return true;
    return this.getTools().some(
      ({ metadata }) =>
        (metadata.requiredScopes?.length ?? 0) > 0 ||
        (metadata.requiredRoles?.length ?? 0) > 0,
    );
  }
  private getResources(): ResourceCapability[] {
    return [...this.resources, ...this.dynamicResources.values()];
  }
  private getTemplates(): TemplateCapability[] {
    return [...this.templates];
  }
  private getPrompts(): PromptCapability[] {
    return [...this.prompts, ...this.dynamicPrompts.values()];
  }

  // ---------------------------------------------------------------------------
  // SDK server + request handlers
  // ---------------------------------------------------------------------------

  private createTransportContext(): McpTransportContext {
    return {
      createServer: (session, rawRequest) =>
        this.createServer(session, rawRequest),
      bindRequestHandlers: (server, session, rawRequest) =>
        this.bindRequestHandlers(server, session, rawRequest),
      createBoundServer: (session, rawRequest) =>
        this.createBoundServer(session, rawRequest),
      toolCallScopeDeficiency: (toolName, rawRequest) =>
        this.toolCallScopeDeficiency(toolName, rawRequest),
      httpAdapter: this.httpAdapter,
      options: this.options,
      logger: this.logger,
    };
  }

  private createServer(
    session?: McpSessionSeed,
    rawRequest?: unknown,
  ): McpServer {
    const capabilities: ServerCapabilities = {
      ...(this.options.capabilities ?? {}),
    };
    // `tools`, `resources` and `prompts` are advertised whatever the current
    // count. Any strategy can gain or lose entries at runtime
    // (`registerTool()`/`removeTool()`…), and the capability set is fixed when
    // the server is created — at `initialize` for a 2025-era session, and per
    // request on 2026-07-28. Deriving it from the count meant a server that
    // started empty never offered tools registered later, and a modern client
    // asking `tools/list` after the last tool was removed got `-32601`. An
    // empty list is a valid answer to every list method.
    //
    // A user-supplied value wins; opt out by passing the key explicitly as
    // `undefined` (e.g. `capabilities: { prompts: undefined }`) — the same `in`
    // check as `logging` below. An opted-out kind also gets no request
    // handlers (see `bindRequestHandlers`).
    for (const kind of ['tools', 'resources', 'prompts'] as const) {
      if (!(kind in capabilities)) {
        capabilities[kind] = { listChanged: true };
      }
    }
    // `Context.log` is available to every handler, and the spec requires that
    // "servers that emit log message notifications MUST declare the `logging`
    // capability". Opt out by passing the key explicitly as
    // `capabilities: { logging: undefined }` — hence the `in` check rather than
    // `??`, which cannot tell "absent" from "explicitly undefined".
    if (!('logging' in capabilities)) {
      capabilities.logging = {};
    }

    const title = this.resolvePerCaller('title', session, rawRequest);
    const description = this.resolvePerCaller(
      'description',
      session,
      rawRequest,
    );
    const server = new McpServer(
      {
        name: this.options.name,
        version: this.options.version,
        ...(title && { title }),
        ...(description && { description }),
        ...(this.options.websiteUrl && { websiteUrl: this.options.websiteUrl }),
        ...(this.options.icons && { icons: this.options.icons }),
      },
      {
        capabilities,
        instructions:
          this.resolvePerCaller('instructions', session, rawRequest) ?? '',
        // Era-blind by design: the SDK carries the hint to the wire codec on a
        // symbol-keyed property that is never serialized, so it fills the
        // required `ttlMs`/`cacheScope` fields on 2026-era results and leaves
        // 2025-era responses byte-identical.
        ...(this.options.cacheHints && { cacheHints: this.options.cacheHints }),
        // MRTR (2026-07-28): the `requestState` verify hook and the round
        // knobs ride the SDK server too, so one setting covers every transport
        // and both eras (the legacy shim re-enters through the same seam).
        ...(this.options.requestState && {
          requestState: this.options.requestState,
        }),
        ...(this.options.inputRequired && {
          inputRequired: this.options.inputRequired,
        }),
      },
    );

    // Tasks are an extension of 2026-07-28 only: in 2025 `tasks/get` is a core
    // method of another design, and a 2025 client cannot declare the extension.
    if (session?.era === 'modern' && this.servesTasks()) {
      server.server.registerCapabilities({
        extensions: { [TASKS_EXTENSION_ID]: {} },
      });
    }

    const mutated = this.options.serverMutator
      ? this.options.serverMutator(server)
      : server;

    // After the mutator, so an instrumenting wrapper sees the skills methods
    // too; here rather than in `bindRequestHandlers`, because the extension
    // declares a capability and the legacy HTTP leg connects the server before
    // it binds handlers.
    if (mutated.server.getCapabilities().resources) {
      const skillResources = this.skills.attach(mutated);
      if (skillResources) this.skillResources.set(mutated, skillResources);
    }
    return mutated;
  }

  /**
   * SEP-2640: "A server declaring this extension MUST also declare the
   * `resources` capability" — skill files are resources. Fail at startup rather
   * than serve a `skills/list` whose every entry is unreadable.
   */
  private assertSkillsCanBeServed(): void {
    const capabilities = this.options.capabilities;
    if (
      this.skills.configured &&
      capabilities &&
      'resources' in capabilities &&
      !capabilities.resources
    ) {
      throw new Error(
        `MCP server "${this.options.name}" has \`skills\` configured but opts ` +
          'out of the `resources` capability. Skill files are served as ' +
          'resources; remove `capabilities.resources: undefined`.',
      );
    }
  }

  /**
   * {@link McpServerOptions.instructions}, {@link McpServerOptions.title} or
   * {@link McpServerOptions.description}, resolved for the request creating the
   * server. Fails soft: these are presentation and guidance, not access
   * control, so a resolver that throws or returns a non-string (an `async`
   * resolver that got past the types) is logged and the server goes out
   * without that field, rather than failing every request on the endpoint.
   */
  private resolvePerCaller(
    field: 'instructions' | 'title' | 'description',
    session: McpSessionSeed | undefined,
    rawRequest: unknown,
  ): string | undefined {
    const option = this.options[field];
    if (typeof option !== 'function') return option;
    let resolved: unknown;
    try {
      resolved = option({
        request: rawRequest,
        user: this.getUser(rawRequest),
        era: session?.era ?? 'legacy',
        transport: session?.transport ?? 'streamable-http',
      });
    } catch (error) {
      this.logger.error(
        `${field} resolver threw; sending no ${field}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return undefined;
    }
    if (resolved === undefined) return undefined;
    if (typeof resolved !== 'string') {
      this.logger.error(
        `${field} resolver returned ${
          typeof (resolved as { then?: unknown } | null)?.then === 'function'
            ? 'a promise (it must be synchronous)'
            : `a ${typeof resolved}`
        }; sending no ${field}.`,
      );
      return undefined;
    }
    return resolved;
  }

  bindRequestHandlers(
    server: McpServer,
    session: McpSessionSeed,
    rawRequest?: unknown,
  ): void {
    // Bound by capability, not by count: the handlers read the live registry on
    // every request, so they answer `[]` while a kind is empty and pick up
    // runtime registrations without a re-bind. The SDK refuses to bind a
    // handler for a capability the server does not declare, so a kind the user
    // opted out of (or a `serverMutator` removed) is skipped.
    const declared = server.server.getCapabilities();
    if (declared.tools) this.bindToolHandlers(server, session, rawRequest);
    if (declared.resources) {
      this.bindResourceHandlers(server, session, rawRequest);
    }
    if (declared.prompts) this.bindPromptHandlers(server, session, rawRequest);
    if (session.era === 'modern' && declared.extensions?.[TASKS_EXTENSION_ID]) {
      this.bindTaskHandlers(server, session, rawRequest);
    }
  }

  /** The server serves the tasks extension: it is configured, or a tool runs as a task. */
  private servesTasks(): boolean {
    return (
      this.options.tasks !== undefined ||
      this.getTools().some((tool) => tool.metadata.task)
    );
  }

  /**
   * Create a server with its request handlers already bound — the shape the SDK
   * serving entries (`createMcpHandler`, `serveStdio`) expect from an
   * `McpServerFactory`.
   *
   * They call the factory once per serving unit (one HTTP request on the modern
   * era, one connection on stdio) and own the transport themselves, so there is
   * no separate `connect()` step for the caller.
   */
  createBoundServer(session: McpSessionSeed, rawRequest?: unknown): McpServer {
    const server = this.createServer(session, rawRequest);
    this.bindRequestHandlers(server, session, rawRequest);
    return server;
  }

  private buildContext(
    server: McpServer,
    request: McpRequest,
    session: McpSessionSeed,
    rawRequest?: unknown,
    sdkContext?: ServerContext,
    tasks?: McpContextTasks,
  ): McpContext {
    const era = session.era ?? 'legacy';
    // Protocol sessions were removed in 2026-07-28, so a modern request never
    // has one — don't go fishing for a session id on the transport there.
    const sessionId =
      era === 'modern'
        ? undefined
        : (session.sessionId ??
          (server.server.transport as { sessionId?: string } | undefined)
            ?.sessionId);
    return new McpContext(
      [server, request, { ...session, era, sessionId }, rawRequest, sdkContext],
      this.logger,
      // Lazily, so a handler that never asks who the user is does not pay for
      // the resolver — and so a handler that does asks the same cached question
      // `@ToolScopes()` was judged on.
      () => this.getUser(rawRequest),
      tasks,
    );
  }

  /**
   * The user per-tool authorization judges: `options.resolveUser(rawRequest)`
   * when configured, else `rawRequest.user`. The single place it is read, so
   * `tools/list`, `tools/call`, the step-up pre-check and
   * {@link McpContext.getUser} cannot disagree. No request (STDIO) means no
   * user, and the resolver is not consulted.
   *
   * Resolved once per request and cached in {@link resolvedUsers}, on both the
   * default and the custom path: a `tools/call` with step-up enabled asks three
   * times (pre-dispatch, in the pipeline, and again if the handler reads
   * {@link McpContext.getUser}), and a resolver that costs something — or that
   * is not perfectly pure — must not be able to answer those questions
   * differently.
   *
   * Fails closed. `resolveUser` is user code on a hot path that no longer sits
   * inside a `try` on the step-up route, so a throw here would escape as an
   * unhandled rejection rather than as a denial. A throw, a thenable (an `async`
   * resolver that got past the types) or any non-object is logged and treated as
   * "no user", which denies rather than grants: `allowUnauthenticatedAccess`
   * decides on `!user`, and a truthy non-user would read as authenticated. The
   * default `rawRequest.user` read goes through the same check, so a guard that
   * leaves a non-object there is refused the same way.
   */
  private getUser(rawRequest?: unknown): AuthenticatedUser | undefined {
    if (!rawRequest) return undefined;

    const cacheable = typeof rawRequest === 'object';
    if (cacheable && this.resolvedUsers.has(rawRequest as object)) {
      return this.resolvedUsers.get(rawRequest as object);
    }
    const { resolveUser } = this.options;
    const user = resolveUser
      ? this.resolveUserSafely('resolveUser', resolveUser, rawRequest)
      : this.resolveUserSafely('rawRequest.user', readUserProperty, rawRequest);
    if (cacheable) this.resolvedUsers.set(rawRequest as object, user);
    return user;
  }

  /**
   * {@link getUser}'s fail-closed call into a resolver. `source` names it in the
   * log line, so the operator can tell a broken `resolveUser` from a guard that
   * left something other than an object on `req.user`.
   */
  private resolveUserSafely(
    source: 'resolveUser' | 'rawRequest.user',
    resolveUser: NonNullable<McpServerOptions['resolveUser']>,
    rawRequest: unknown,
  ): AuthenticatedUser | undefined {
    let resolved: unknown;
    try {
      resolved = resolveUser(rawRequest);
    } catch (error) {
      this.logger.error(
        `${source} threw — treating the request as unauthenticated`,
        error as Error,
      );
      return undefined;
    }
    if (resolved === undefined || resolved === null) return undefined;
    if (
      typeof resolved !== 'object' ||
      typeof (resolved as { then?: unknown }).then === 'function'
    ) {
      this.logger.error(
        `${source} must yield an object or undefined, synchronously — ` +
          'treating the request as unauthenticated',
      );
      return undefined;
    }
    return resolved as AuthenticatedUser;
  }

  /**
   * The scope shortfall a `tools/call` would be denied for, for a transport that
   * wants to answer it as `403 insufficient_scope` instead of letting the
   * JSON-RPC pipeline deny it inside an HTTP 200 (see
   * {@link McpTransportContext.toolCallScopeDeficiency}).
   *
   * Resolves the tool exactly the way the `tools/call` handler does — including
   * runtime-registered tools — and delegates the decision to the same
   * `ToolAuthorizationService` instance, so this cannot drift from what the
   * handler will do a moment later. An unknown tool yields `undefined`: it must
   * reach the handler to get its `-32602`, not a 403.
   */
  private toolCallScopeDeficiency(
    toolName: string,
    rawRequest?: unknown,
  ): ToolScopeDeficiency | undefined {
    const tool = this.getTools().find((t) => t.metadata.name === toolName);
    if (!tool) return undefined;
    return this.authService.findScopeDeficiency(this.getUser(rawRequest), tool);
  }

  private bindToolHandlers(
    server: McpServer,
    session: McpSessionSeed,
    rawRequest?: unknown,
  ): void {
    const allowUnauthenticatedAccess =
      this.options.allowUnauthenticatedAccess ?? false;

    server.server.setRequestHandler('tools/list', () => {
      const user = this.getUser(rawRequest);
      const tools = this.getTools()
        .filter((tool) =>
          this.authService.canAccessTool(
            user,
            tool,
            allowUnauthenticatedAccess,
          ),
        )
        .map((tool) => {
          const schema: Record<string, unknown> = {
            name: tool.metadata.name,
            title: tool.metadata.title,
            description: tool.metadata.description,
            annotations: tool.metadata.annotations,
            _meta: tool.metadata._meta,
          };
          const securitySchemes = this.authService.generateSecuritySchemes(
            tool,
            allowUnauthenticatedAccess,
          );
          if (securitySchemes.length > 0) {
            schema._meta = { ...(schema._meta as object), securitySchemes };
          }
          const input = tool.metadata.parameters
            ? resolveToolSchema(tool.metadata.parameters).toJsonSchema('input')
            : undefined;
          if (input) schema.inputSchema = input;
          if (tool.metadata.outputSchema) {
            const output = advertisedOutputSchema(tool.metadata.outputSchema);
            if (output) {
              // Advertise the schema as authored. This used to force
              // `type: 'object'`, which corrupted every non-object output
              // schema: SEP-2106 widened `structuredContent` to any JSON value
              // and the spec documents array `outputSchema`s explicitly, so a
              // conforming client validating against a mangled schema fails on a
              // perfectly valid result. Every schema path (Zod, Standard
              // Schema, raw JSON Schema) can yield a non-object root here; on
              // the 2025 era the SDK wraps it as `{ result: <schema> }` and
              // `tools/call` wraps the value to match (`projectCallToolResult`).
              schema.outputSchema = output;
            }
          }
          return schema;
        });
      return { tools } as unknown as ListToolsResult;
    });

    server.server.setRequestHandler('tools/call', async (request, sdkCtx) => {
      const tool = this.getTools().find(
        (t) => t.metadata.name === request.params.name,
      );
      if (!tool) {
        // An unknown *tool* is a bad `params.name`, not an unimplemented RPC
        // *method*. The spec reserves -32601 for "the server does not implement
        // the requested RPC method" (answered with HTTP 404), which clients also
        // use for era/transport detection — so emitting it here invites a client
        // to conclude `tools/call` itself is unsupported. The spec's own
        // unknown-tool example uses -32602.
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Unknown tool: ${request.params.name}`,
        );
      }

      this.authService.validateToolAccess(
        this.getUser(rawRequest),
        tool,
        allowUnauthenticatedAccess,
      );

      if (tool.metadata.parameters) {
        const validation = await resolveToolSchema(
          tool.metadata.parameters,
        ).validate(request.params.arguments ?? {});
        if (!validation.success) {
          return {
            content: [
              {
                type: 'text',
                text: `Invalid parameters: ${validation.message}`,
              },
            ],
            isError: true,
          };
        }
        request.params.arguments = validation.data as Record<string, unknown>;
      }

      // Tasks (2026-07-28): only for a client that declared the extension on
      // this very request; a tool that needs one refuses any other client
      // before its handler runs.
      const taskOptions = toolTaskOptions(tool.metadata.task);
      const clientTasks =
        session.era === 'modern' &&
        !!server.server.getCapabilities().extensions?.[TASKS_EXTENSION_ID] &&
        declaresTasks(sdkCtx);
      if (taskOptions?.support === 'required' && !clientTasks) {
        throw missingTasksCapability();
      }

      const args = request.params.arguments ?? {};
      const tasks = this.contextTasks(server, tool, clientTasks, () => ctx);
      const ctx = this.buildContext(
        server,
        request,
        session,
        rawRequest,
        sdkCtx,
        tasks,
      );
      if (taskOptions && !taskOptions.manual && clientTasks) {
        // The whole pipeline of the tool runs inside the task, so its guards,
        // interceptors, pipes and filters apply to the work as to a plain call.
        try {
          return await tasks.run((handle) =>
            tool.invoke(
              args,
              this.buildContext(
                server,
                request,
                session,
                rawRequest,
                sdkCtx,
                this.contextTasks(server, tool, clientTasks, () => ctx, handle),
              ),
            ),
          );
        } catch (error) {
          // The store or `taskOwner` failed: what it says (a connection
          // string, say) goes to the log, never to the client.
          if (error instanceof ProtocolError) throw error;
          this.logger.error(
            `No task was created for ${tool.metadata.name}`,
            error as Error,
          );
          throw new ProtocolError(
            ProtocolErrorCode.InternalError,
            'Internal error',
          );
        }
      }
      try {
        const result = await tool.invoke(args, ctx);
        const formatted = await this.formatToolResult(
          result,
          tool.metadata.outputSchema,
          tool.metadata.disableResponseValidation,
        );
        if (isInputRequiredResult(formatted)) return formatted;
        // Only a handle of `ctx.runAsTask()` / `ctx.createTask()`, which are
        // made only for a client with the extension.
        if (isTaskHandle(formatted)) return formatted;
        // On the 2025 era a non-object `outputSchema` is advertised wrapped as
        // `{ result: <schema> }` (the SDK rewrites it in `tools/list`), so the
        // value must be wrapped as `{ result: <value> }` too. The SDK does this
        // for `McpServer.registerTool` tools only; a raw `tools/call` handler
        // like this one must call the projection itself. Identity for object
        // values on the 2026 era.
        const advertised = tool.metadata.outputSchema
          ? advertisedOutputSchema(tool.metadata.outputSchema)
          : undefined;
        // eslint-disable-next-line @typescript-eslint/no-unsafe-return
        return server.server.projectCallToolResult(formatted, advertised);
      } catch (error) {
        // `createTask()`/`runAsTask()` refused a client without the extension.
        // Nest's exception handler has turned that `-32021` into an opaque
        // error by now, so the binding remembers it.
        if (tasks.refused) throw missingTasksCapability();
        // eslint-disable-next-line @typescript-eslint/no-unsafe-return
        return this.toErrorResult(error);
      }
    });
  }

  private bindResourceHandlers(
    server: McpServer,
    session: McpSessionSeed,
    rawRequest?: unknown,
  ): void {
    // Skills are resources (SEP-2640), served by the SDK's Skills extension.
    // The strategy's own resources come first; a URI that is none of them falls
    // through to the skill namespace.
    const skills = this.skillResources.get(server);

    server.server.setRequestHandler(
      'resources/list',
      async (_request, sdkCtx) => {
        const own = this.getResources().map((r) => r.metadata);
        if (!skills) return { resources: own };
        // An own resource at a skill URI is the one `resources/read` serves,
        // so it is also the one listed.
        const claimed = new Set(own.map((r) => r.uri));
        const skillFiles = await skills.list(sdkCtx);
        return {
          resources: [...own, ...skillFiles.filter((r) => !claimed.has(r.uri))],
        };
      },
    );

    server.server.setRequestHandler('resources/templates/list', () => ({
      resourceTemplates: [
        ...this.getTemplates().map((r) => r.metadata),
        ...(skills ? [skills.template] : []),
      ],
    }));

    server.server.setRequestHandler(
      'resources/read',
      async (request, sdkCtx) => {
        const uri = request.params.uri;
        // As in the SDK's McpServer, a resource registered at exactly this URI
        // goes before any pattern: `users://{id}` also matches `users://me`.
        const exact = this.getResources().find((r) => r.metadata.uri === uri);
        const templateMatch = exact
          ? undefined
          : matchResourceTemplateByUri(
              this.getTemplates().map((cap) => ({
                uriTemplate: cap.metadata.uriTemplate,
                cap,
              })),
              uri,
            );
        const resourceMatch = exact
          ? { resource: { cap: exact }, params: {} }
          : matchResourceByUri(
              this.getResources().map((cap) => ({ uri: cap.metadata.uri, cap })),
              uri,
            );

        let invoke: Invoke;
        let params: Record<string, unknown>;
        if (templateMatch) {
          invoke = templateMatch.template.cap.invoke;
          params = { ...templateMatch.params, ...request.params };
        } else if (resourceMatch) {
          invoke = resourceMatch.resource.cap.invoke;
          params = { ...resourceMatch.params, ...request.params };
        } else {
          const skillFile = await skills?.read(uri, sdkCtx);
          if (skillFile) {
            // `ttlMs`/`cacheScope` are 2026-07-28 result fields; a 2025-era
            // response must not carry them.
            return session.era === 'modern' && skills?.cacheHint
              ? { ...skillFile, ...skills.cacheHint }
              : skillFile;
          }
          // Spec: "If the requested resource does not exist, servers MUST
          // return a JSON-RPC error with code -32602 (Invalid Params)." The
          // older -32002 is reserved and MUST NOT be emitted on this revision.
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            `Unknown resource: ${uri}`,
          );
        }

        const ctx = this.buildContext(
          server,
          request,
          session,
          rawRequest,
          sdkCtx,
        );
        return (await invoke(params, ctx)) as ReadResourceResult;
      },
    );
  }

  private bindPromptHandlers(
    server: McpServer,
    session: McpSessionSeed,
    rawRequest?: unknown,
  ): void {
    server.server.setRequestHandler('prompts/list', () => ({
      prompts: this.getPrompts().map((prompt) => ({
        name: prompt.metadata.name,
        title: prompt.metadata.title,
        description: prompt.metadata.description,
        arguments: prompt.metadata.parameters
          ? Object.entries(prompt.metadata.parameters.shape).map(
              ([name, field]): PromptArgument => ({
                name,
                description: field.description,
                required: !field.isOptional(),
              }),
            )
          : [],
      })),
    }));

    server.server.setRequestHandler('prompts/get', async (request, sdkCtx) => {
      const prompt = this.getPrompts().find(
        (p) => p.metadata.name === request.params.name,
      );
      if (!prompt) {
        // -32602, not -32601 — same reasoning as the unknown-tool case above.
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Unknown prompt: ${request.params.name}`,
        );
      }
      const ctx = this.buildContext(
        server,
        request,
        session,
        rawRequest,
        sdkCtx,
      );
      return (await prompt.invoke(
        request.params.arguments,
        ctx,
      )) as GetPromptResult;
    });
  }

  // ---------------------------------------------------------------------------
  // RPC pipeline invocation
  // ---------------------------------------------------------------------------

  private async invokeViaPipeline(
    handler: MessageHandler,
    payload: unknown,
    ctx: BaseRpcContext,
  ): Promise<unknown> {
    let resultPromise!: Promise<unknown>;
    const done = () => {
      resultPromise = (async () => {
        const resultOrStream: unknown = await handler(payload, ctx);
        return firstValueFrom(this.transformToObservable(resultOrStream));
      })();
      return resultPromise;
    };
    // onProcessingStartHook may be async (request-scoped lifecycle); the base
    // type declares it `void`, so wrap to await defensively without a lint error.
    await Promise.resolve(
      this.onProcessingStartHook(this.transportId, ctx, done),
    );
    try {
      return await resultPromise;
    } finally {
      this.onProcessingEndHook?.(this.transportId, ctx);
    }
  }

  /** Warn when a tool's Zod `outputSchema` cannot be advertised. */
  private warnUnadvertisedOutputSchema(
    outputSchema: ToolInputSchema,
    toolLabel: string,
  ): void {
    const reason = findUnadvertisedZodOutputSchema(outputSchema);
    if (!reason) return;
    this.logger.warn(
      `${toolLabel} has an outputSchema with no JSON Schema form (${reason}). ` +
        `tools/list does not advertise it; results are still validated against it.`,
    );
  }

  private async formatToolResult(
    result: any,
    outputSchema?: ToolInputSchema,
    disableResponseValidation?: boolean,
  ): Promise<any> {
    if (isInputRequiredResult(result) || isTaskHandle(result)) {
      return result;
    }
    if (result && typeof result === 'object' && Array.isArray(result.content)) {
      return result;
    }
    const defaultContent =
      result === undefined || result === null
        ? []
        : [{ type: 'text', text: JSON.stringify(result) }];
    if (outputSchema) {
      // A tool's own setting wins over the server-wide one, in both directions.
      const skipValidation =
        disableResponseValidation ??
        this.options.disableResponseValidation ??
        false;
      if (skipValidation) {
        return { structuredContent: result, content: defaultContent };
      }

      const validation = await resolveToolSchema(outputSchema).validate(result);
      if (!validation.success) {
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Tool result does not match outputSchema: ${validation.message}`,
        );
      }
      return { structuredContent: validation.data, content: defaultContent };
    }
    return { content: defaultContent };
  }

  /**
   * Turn an error thrown while invoking a tool into a result the calling agent
   * can act on.
   *
   * We deliberately surface the most specific message available so the agent can
   * tell *why* the call failed and whether retrying makes sense:
   *
   * - `McpError` is re-thrown so the SDK emits a real JSON-RPC error with its
   *   code (e.g. invalid params, output-schema mismatch).
   * - Errors raised intentionally for the client — `throw new RpcException('…')`
   *   or anything surfaced by a `@UseFilters` exception filter — carry an
   *   explicit message/payload, which we return verbatim as an `isError` result.
   * - Unexpected errors (`throw new Error('boom')` in a handler) are masked to a
   *   generic "Internal server error" by NestJS's default RPC exception handler
   *   *before* they reach here. That is intentional (don't leak internals); to
   *   surface a custom message, throw `RpcException` or register the exported
   *   `McpExceptionFilter`. Either way the agent gets `isError: true` and knows
   *   the failure is server-side, not a bad-input problem it can fix by retrying.
   *
   * Logging follows Nest's own transports: the exception filter that handled the
   * error decides what to log. Filters hand over a plain payload, so an `Error`
   * here met no filter (a dynamic tool, `runAsTask()` work, a result that cannot
   * be formatted) and would be lost if it were not logged. An `RpcException` is
   * meant for the client and is not logged, as in Nest.
   */
  private toErrorResult(error: unknown): any {
    if (error instanceof ProtocolError) {
      throw error;
    }
    let message = 'Internal server error';
    if (error instanceof Error) {
      message = error.message;
    } else if (typeof error === 'string') {
      message = error;
    } else if (
      error &&
      typeof error === 'object' &&
      typeof (error as { message?: unknown }).message === 'string'
    ) {
      // RpcException payloads arrive as `{ status: 'error', message: '…' }`.
      message = (error as { message: string }).message;
    }
    if (error instanceof Error && !(error instanceof RpcException)) {
      this.logger.error(error);
    }
    return { content: [{ type: 'text', text: message }], isError: true };
  }

  // ---------------------------------------------------------------------------
  // Tasks (extension io.modelcontextprotocol/tasks, protocol revision 2026-07-28)
  // ---------------------------------------------------------------------------

  /**
   * What a `tools/call` context gets for tasks: whether this call may become
   * one, and the two ways to make it one. `context` is lazy, because the
   * context is built with this. `handle`: the context runs inside that task.
   */
  private contextTasks(
    server: McpServer,
    tool: ToolCapability,
    supported: boolean,
    context: () => McpContext,
    handle?: McpTaskHandle,
  ): McpContextTasks & { refused?: boolean } {
    const settings = toolTaskOptions(tool.metadata.task) ?? {};
    const start = (options: McpTaskCreateOptions = {}, held: boolean) => {
      if (handle) {
        // The outer task would end with this one still working until its TTL.
        throw new Error(
          `Task ${handle.taskId} cannot start another task; it is one already`,
        );
      }
      if (!supported) {
        binding.refused = true;
        throw missingTasksCapability();
      }
      return this.tasks.create({
        owner: this.tasks.ownerOf(context()),
        toolName: tool.metadata.name,
        ttlMs: options.ttlMs !== undefined ? options.ttlMs : settings.ttlMs,
        pollIntervalMs: options.pollIntervalMs ?? settings.pollIntervalMs,
        statusMessage: options.statusMessage,
        held,
      });
    };
    const binding: McpContextTasks & { refused?: boolean } = {
      supported,
      ...(handle && { handle }),
      create: async (options) =>
        McpTasks.toCreateTaskResult(await start(options, false)),
      run: async (work, options) => {
        const task = await start(options, true);
        this.tasks.run(task, (handle) =>
          this.taskOutcome(server, tool, handle.signal, () => work(handle)),
        );
        return McpTasks.toCreateTaskResult(task);
      },
    };
    return binding;
  }

  /**
   * The end of a task's work, as the spec separates them: a result (an
   * `isError` one included) is `completed`, a JSON-RPC error is `failed`. The
   * result is formatted as a plain call's, output schema included.
   */
  private async taskOutcome(
    server: McpServer,
    tool: ToolCapability,
    signal: AbortSignal,
    work: () => Promise<unknown>,
  ): Promise<McpTaskOutcome> {
    try {
      const formatted = await this.formatToolResult(
        await work(),
        tool.metadata.outputSchema,
        tool.metadata.disableResponseValidation,
      );
      if (isInputRequiredResult(formatted) || isTaskHandle(formatted)) {
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Tool ${tool.metadata.name} answered a task with ${
            isTaskHandle(formatted) ? 'another task' : 'input_required'
          }; inside a task, ask with ctx.task.input()`,
        );
      }
      const advertised = tool.metadata.outputSchema
        ? advertisedOutputSchema(tool.metadata.outputSchema)
        : undefined;
      return {
        result: server.server.projectCallToolResult(
          formatted,
          advertised,
        ) as Record<string, unknown>,
      };
    } catch (error) {
      // The work stopped because the task was cancelled: the task is terminal
      // already and this outcome is dropped, so it is no error to log.
      if (signal.aborted) {
        return { error: { code: ProtocolErrorCode.InternalError, message: 'Aborted' } };
      }
      if (error instanceof ProtocolError) {
        return {
          error: {
            code: error.code,
            message: error.message,
            ...(error.data !== undefined && { data: error.data }),
          },
        };
      }
      return { result: this.toErrorResult(error) as Record<string, unknown> };
    }
  }

  private bindTaskHandlers(
    server: McpServer,
    session: McpSessionSeed,
    rawRequest?: unknown,
  ): void {
    const serve = async <T>(
      method: McpTaskRequest['method'],
      params: { taskId: string; inputResponses?: Record<string, unknown> },
      sdkCtx: ServerContext,
      act: (task: McpTaskRequest['task']) => Promise<T>,
    ): Promise<T> => {
      if (!declaresTasks(sdkCtx)) throw missingTasksCapability();
      try {
        const ctx = this.buildContext(
          server,
          { method, params } as unknown as McpRequest,
          session,
          rawRequest,
          sdkCtx,
        );
        const task = await this.tasks.get(params.taskId);
        // Another caller's task is the same "not found" as no task, so an id
        // tells nothing about whether it exists.
        if (!task || (task.owner !== null && task.owner !== this.tasks.ownerOf(ctx))) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidParams,
            'Failed to retrieve task: Task not found',
          );
        }
        await this.beforeTaskRequest(
          {
            method,
            taskId: params.taskId,
            task,
            ...(params.inputResponses && {
              inputResponses: params.inputResponses as InputResponses,
            }),
          },
          ctx,
        );
        return await act(task);
      } catch (error) {
        if (error instanceof ProtocolError) throw error;
        this.logger.error(`${method} failed`, error as Error);
        throw new ProtocolError(ProtocolErrorCode.InternalError, 'Internal error');
      }
    };

    server.server.setRequestHandler(
      'tasks/get',
      { params: TaskIdParams },
      (params, sdkCtx) =>
        serve('tasks/get', params, sdkCtx, (task) =>
          Promise.resolve(McpTasks.toDetailedTask(task)),
        ) as never,
    );
    server.server.setRequestHandler(
      'tasks/update',
      { params: TaskIdParams },
      (params, sdkCtx) => {
        const inputResponses = (sdkCtx.mcpReq.inputResponses ??
          {}) as InputResponses;
        return serve(
          'tasks/update',
          { ...params, inputResponses },
          sdkCtx,
          async (task) => {
            await this.tasks.answer(task.taskId, inputResponses);
            return {};
          },
        ) as never;
      },
    );
    server.server.setRequestHandler(
      'tasks/cancel',
      { params: TaskIdParams },
      (params, sdkCtx) =>
        serve('tasks/cancel', params, sdkCtx, async (task) => {
          await this.tasks.cancel(task.taskId, 'Cancelled by the client');
          return {};
        }) as never,
    );
  }

  // ---------------------------------------------------------------------------
  // Dynamic capability registration
  // ---------------------------------------------------------------------------

  /** Fan a runtime capability change out to every transport that can deliver it. */
  private announceListChanged(kind: 'tools' | 'resources' | 'prompts'): void {
    for (const transport of this.options.transports) {
      try {
        transport.notifyListChanged?.(kind);
      } catch (err) {
        this.logger.error(
          `Failed to announce ${kind} list change`,
          err as Error,
        );
      }
    }
  }

  registerTool(definition: DynamicToolDefinition): void {
    const handler: DynamicToolHandler = definition.handler;
    if (definition.parameters) {
      assertNoMcpParamHeaderMirroring(
        definition.parameters,
        `registerTool('${definition.name}')`,
      );
    }
    if (definition.outputSchema) {
      this.warnUnadvertisedOutputSchema(
        definition.outputSchema,
        `registerTool('${definition.name}')`,
      );
    }
    this.dynamicTools.set(definition.name, {
      metadata: {
        name: definition.name,
        title: definition.title,
        description: definition.description,
        parameters: definition.parameters ?? z.object({}),
        outputSchema: definition.outputSchema,
        disableResponseValidation: definition.disableResponseValidation,
        annotations: definition.annotations,
        _meta: definition._meta,
        task: definition.task,
        isPublic: definition.isPublic,
        requiredScopes: definition.requiredScopes,
        requiredScopesMatch: definition.requiredScopesMatch,
        requiredRoles: definition.requiredRoles,
        requiredRolesMatch: definition.requiredRolesMatch,
      },
      invoke: (payload, ctx) =>
        logNonError(
          this.logger,
          () => handler(payload as any, ctx, ctx.getRawRequest()) as unknown,
          ctx.task?.signal,
        ),
    });
    this.announceListChanged('tools');
  }

  registerResource(definition: DynamicResourceDefinition): void {
    const handler: DynamicResourceHandler = definition.handler;
    this.dynamicResources.set(definition.uri, {
      metadata: {
        uri: definition.uri,
        name: definition.name ?? definition.uri,
        title: definition.title,
        description: definition.description,
        mimeType: definition.mimeType,
        _meta: definition._meta,
      },
      invoke: (payload, ctx) =>
        Promise.resolve(
          handler(payload as any, ctx, ctx.getRawRequest()) as unknown,
        ),
    });
    this.announceListChanged('resources');
  }

  registerPrompt(definition: DynamicPromptDefinition): void {
    const handler: DynamicPromptHandler = definition.handler;
    this.dynamicPrompts.set(definition.name, {
      metadata: {
        name: definition.name,
        title: definition.title,
        description: definition.description,
        parameters: definition.parameters,
      },
      invoke: (payload, ctx) =>
        Promise.resolve(
          handler(payload as any, ctx, ctx.getRawRequest()) as unknown,
        ),
    });
    this.announceListChanged('prompts');
  }

  /**
   * Add skill sources at runtime: folder paths, `defineSkill()` results or
   * `SkillFiles` adapters. Resolves once the skills are being served (or, before
   * the strategy has started, immediately — they load with the rest).
   *
   * Rejects, leaving the served catalog as it was, when a source cannot be
   * read or its skill folder names collide with another source's. A session
   * that was opened before the strategy had any skills does not gain the
   * extension; a new session, and every `2026-07-28` request, does.
   */
  async registerSkills(...sources: McpSkillInput[]): Promise<void> {
    await this.skills.add(sources);
  }

  /**
   * Remove sources added with {@link registerSkills} or the `skills` option.
   *
   * Sources are matched by identity, not by skill name: pass the same path
   * string, the same `defineSkill()` result or the same `SkillFiles` object that
   * was added, so keep a reference to it. Like {@link registerSkills}, rejects
   * and keeps serving the previous catalog, removed sources included, when the
   * scan of the remaining sources fails.
   */
  async removeSkills(...sources: McpSkillInput[]): Promise<void> {
    await this.skills.remove(sources);
  }

  /**
   * Scan the skill sources again and serve the result — call it after the
   * files changed on disk or in your storage. All or nothing: if the scan
   * fails, the previous catalog keeps serving and the error is thrown.
   *
   * Clients are told (`resources/list_changed`) when a skill was added or
   * removed, or a name or description changed. With a custom `source` there is
   * nothing to scan: the call only sends that notification, and resolves
   * `undefined`.
   */
  async reloadSkills(): Promise<SkillCatalogChanges | undefined> {
    return this.skills.reload();
  }

  /**
   * The skills currently served from folders, `defineSkill()` and `SkillFiles`
   * sources, exactly as `skills/list` returns them. Empty before startup and
   * with a custom `source`.
   */
  getSkills(): readonly Skill[] {
    return this.skills.entries;
  }

  removeTool(name: string): void {
    this.dynamicTools.delete(name);
    this.announceListChanged('tools');
  }
  removeResource(uri: string): void {
    this.dynamicResources.delete(uri);
    this.announceListChanged('resources');
  }
  removePrompt(name: string): void {
    this.dynamicPrompts.delete(name);
    this.announceListChanged('prompts');
  }
}
