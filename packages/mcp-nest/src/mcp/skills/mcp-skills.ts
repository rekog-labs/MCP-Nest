import { McpServer } from '@modelcontextprotocol/server';
import type {
  ReadResourceResult,
  Resource,
  ResourceTemplate,
  ServerContext,
} from '@modelcontextprotocol/server';
import type {
  Skill,
  SkillCatalog,
  SkillCatalogChanges,
  SkillCatalogOptions,
  SkillSource,
  SkillsExtension,
  SkillsOptions,
  SkillWarning,
} from '@modelcontextprotocol/server/ext/skills';
import type { Logger } from '@nestjs/common';
import { isDefinedSkill } from './define-skill';
import { loadSdkSkills } from './load-sdk-skills';
import {
  isSkillFiles,
  isSkillsExtension,
  McpSkillInput,
  MergedSkillFiles,
  SKILLS_EXTENSION_PASSED,
} from './merged-skill-files';

/**
 * Skills configuration, for when a source or a list of sources is not enough.
 *
 * Use either `sources` (folders, `defineSkill()`s and `SkillFiles` adapters,
 * merged into one catalog the SDK builds and verifies) or `source` (a catalog
 * you answer for yourself) — not both.
 */
export interface McpSkillsOptions {
  /** What to serve: folder paths, `defineSkill()` results, `SkillFiles` adapters. */
  sources?: McpSkillInput[];
  /**
   * A catalog you build yourself, for skills that are per-user, generated per
   * request, or too many to enumerate. Excludes `sources`,
   * `strategy.registerSkills()` and the options marked "catalog only".
   */
  source?: SkillSource;
  /** With `source` only: every URI it serves starts with this. Default `skill://`. */
  baseUri?: string;
  /** Catalog only. Organisational prefix: `'acme'` serves `skill://acme/<skill>/…`. */
  prefix?: SkillCatalogOptions['prefix'];
  /** Catalog only. Entries per `skills/list` and directory page. Default 100. */
  pageSize?: SkillCatalogOptions['pageSize'];
  /** Catalog only. Per-skill limits. Default 512 files and 16 MiB. */
  limits?: SkillCatalogOptions['limits'];
  /**
   * Turn skill problems into errors. By default an invalid skill (bad
   * frontmatter, a name that does not match its folder, a symlink inside) is
   * logged and left out while the rest are served; with `strict` it fails
   * startup, or the reload that found it.
   */
  strict?: boolean;
  /**
   * `ttlMs` / `cacheScope` for `skills/list`, `skills/get`, directory reads and
   * skill files on `2026-07-28`. Default `0` / `private`.
   */
  cacheHint?: SkillsOptions['cacheHint'];
  /** Where skill warnings go. Default: the strategy's logger, at `warn`. */
  onWarning?: (warning: SkillWarning) => void;
}

/** Everything `McpServerOptions.skills` accepts. */
export type McpSkillsOption = McpSkillInput | McpSkillInput[] | McpSkillsOptions;

export function normalizeSkillsOption(
  option: McpSkillsOption | undefined,
): McpSkillsOptions {
  if (option === undefined) return {};
  if (Array.isArray(option)) return { sources: option };
  // Not an options object either: without this it would read as one, empty.
  if (isSkillsExtension(option)) throw new TypeError(SKILLS_EXTENSION_PASSED);
  if (
    typeof option === 'string' ||
    isDefinedSkill(option) ||
    isSkillFiles(option)
  ) {
    return { sources: [option] };
  }
  return option;
}

/**
 * The skills side of `resources/*` on one server: what the strategy's own
 * resource handlers fall through to for a URI that is none of its resources.
 */
export interface McpSkillResources {
  /** The entry `resources/templates/list` shows for the skill namespace. */
  readonly template: { name: string; uriTemplate: string };
  /** `ttlMs` / `cacheScope` for skill files, when configured. */
  readonly cacheHint?: SkillsOptions['cacheHint'];
  /** The skill resources `resources/list` shows (each skill's `SKILL.md`). */
  list(ctx: ServerContext): Promise<Resource[]>;
  /** A skill file, or `undefined` when `uri` is outside the skill namespace. */
  read(uri: string, ctx: ServerContext): Promise<ReadResourceResult | undefined>;
}

/**
 * Owns a strategy's skills: the merged sources, the SDK extension that serves
 * them, and the wiring of that extension onto each `McpServer` the strategy
 * creates.
 */
export class McpSkills {
  private readonly merged = new MergedSkillFiles();
  private extension?: SkillsExtension;
  private catalog?: SkillCatalog;
  private started = false;
  /** Serialises loads and reloads; `add()` racing `reload()` must not build twice. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly options: McpSkillsOptions,
    private readonly logger: Logger,
    private readonly announceChange: () => void,
  ) {
    if (options.source && options.sources?.length) {
      throw new Error(
        'McpStrategy `skills`: pass either `sources` (folders, defineSkill(), ' +
          'SkillFiles adapters) or `source` (a custom SkillSource), not both.',
      );
    }
    for (const input of options.sources ?? []) this.merged.add(input);
  }

  /** Whether this strategy has anything to serve as skills right now. */
  get configured(): boolean {
    return this.options.source !== undefined || this.merged.size > 0;
  }

  /** The skills currently served from `sources`, exactly as clients receive them. */
  get entries(): readonly Skill[] {
    return this.catalog?.entries ?? [];
  }

  /** Builds the catalog. Called once, from the strategy's `listen()`. */
  async start(): Promise<void> {
    this.started = true;
    if (this.options.source) {
      const { SkillsExtension } = loadSdkSkills();
      const extension = new SkillsExtension({
        source: this.options.source,
        ...definedOnly({
          baseUri: this.options.baseUri,
          cacheHint: this.options.cacheHint,
          strict: this.options.strict,
        }),
        onWarning: this.onWarning,
      });
      assertAttachable(extension);
      this.extension = extension;
      return;
    }
    if (this.merged.size > 0) await this.enqueue(() => this.build(false));
  }

  async add(inputs: McpSkillInput[]): Promise<void> {
    this.assertCatalogMode('registerSkills()');
    const added = inputs.filter((input) => !this.merged.has(input));
    for (const input of added) this.merged.add(input);
    if (!this.started || added.length === 0) return;

    try {
      await this.enqueue(() => this.buildOrReload());
    } catch (error) {
      // The previous catalog is still the one being served; take the sources
      // that broke the scan back out so the next reload is not doomed too.
      for (const input of added) this.merged.remove(input);
      throw error;
    }
  }

  async remove(inputs: McpSkillInput[]): Promise<void> {
    this.assertCatalogMode('removeSkills()');
    const removed: { input: McpSkillInput; index: number }[] = [];
    for (const input of inputs) {
      const index = this.merged.remove(input);
      if (index !== -1) removed.push({ input, index });
    }
    if (!this.started || removed.length === 0 || !this.catalog) return;

    try {
      await this.enqueue(() => this.buildOrReload());
    } catch (error) {
      // The previous catalog is still the one being served, and it still holds
      // these sources' skills; put them back where they were so that the next
      // reload does too. Last removed first, so each index is the one it had.
      for (const { input, index } of removed.reverse()) {
        this.merged.restore(input, index);
      }
      throw error;
    }
  }

  /**
   * Scans the sources again. With a custom `source` there is nothing to scan;
   * the call then only tells clients that the skill list changed.
   */
  async reload(): Promise<SkillCatalogChanges | undefined> {
    if (this.options.source) {
      if (this.started) this.announceChange();
      return undefined;
    }
    if (!this.started) return undefined;
    return this.enqueue(() => this.buildOrReload());
  }

  /**
   * Serves the skills on `server`. Must run before the server connects (the
   * capability is declared here).
   *
   * The SDK extension is attached through a thin facade rather than to the
   * server itself, for two reasons:
   *
   * 1. `attach()` registers the skill namespace with `server.registerResource()`.
   *    The strategy does not use the SDK's resource registry — it binds its own
   *    `resources/*` handlers so that reads run through the NestJS pipeline —
   *    so that registration would be shadowed and every `skill://` read would
   *    answer "Unknown resource". The facade takes the registration instead and
   *    hands it back as {@link McpSkillResources}, which the strategy's handlers
   *    fall through to. `skills/list`, `skills/get`, `resources/directory/read`
   *    and the capability go straight to the real server.
   * 2. After a reload the SDK notifies every attached server that is still
   *    connected. The strategy already fans `list_changed` out through its
   *    transports (which also reaches `2026-07-28` subscription streams, which
   *    the SDK cannot), so the facade reports "not connected" and the strategy
   *    stays the one sender.
   */
  attach(server: McpServer): McpSkillResources | undefined {
    return this.extension
      ? attachThroughFacade(this.extension, server, this.options.cacheHint)
      : undefined;
  }

  private readonly onWarning = (warning: SkillWarning): void => {
    if (this.options.onWarning) this.options.onWarning(warning);
    else this.logger.warn(`Skill ${warning.path}: ${warning.message}`);
  };

  private assertCatalogMode(method: string): void {
    if (!this.options.source) return;
    throw new Error(
      `${method} adds to the catalog built from \`sources\`; this strategy ` +
        'serves a custom `source`, which answers for its own skills.',
    );
  }

  private async buildOrReload(): Promise<SkillCatalogChanges> {
    if (!this.catalog) return this.build(true);
    let changes: SkillCatalogChanges;
    try {
      await this.merged.verify();
      changes = await this.catalog.reload();
    } catch (error) {
      this.merged.rollback();
      throw error;
    }
    this.merged.commit();
    if (changes.listChanged) this.announceChange();
    return changes;
  }

  private async build(announce: boolean): Promise<SkillCatalogChanges> {
    const { SkillsExtension } = loadSdkSkills();
    let catalog: SkillCatalog;
    try {
      await this.merged.verify();
      catalog = await SkillsExtension.load(this.merged, {
        ...definedOnly({
          prefix: this.options.prefix,
          pageSize: this.options.pageSize,
          limits: this.options.limits,
          cacheHint: this.options.cacheHint,
          strict: this.options.strict,
        }),
        onWarning: this.onWarning,
      });
      assertAttachable(catalog);
    } catch (error) {
      this.merged.rollback();
      throw error;
    }
    this.merged.commit();
    this.catalog = catalog;
    this.extension = catalog;
    const added = catalog.entries.map((entry) => entry.uri);
    // A catalog that first appears after startup changes what servers created
    // from now on list; sessions already open keep the capabilities they got.
    if (announce && added.length > 0) this.announceChange();
    return { added, removed: [], changed: [], listChanged: added.length > 0 };
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

/**
 * Attaches `extension` to `server` through the facade described at
 * {@link McpSkills.attach}, and returns what the facade captured.
 */
function attachThroughFacade(
  extension: SkillsExtension,
  server: McpServer,
  cacheHint: SkillsOptions['cacheHint'],
): McpSkillResources {
  let registered:
    | {
        name: string;
        template: ResourceTemplate;
        read: (
          uri: URL,
          variables: Record<string, unknown>,
          ctx: ServerContext,
        ) => Promise<ReadResourceResult> | ReadResourceResult;
      }
    | undefined;

  const facade = new Proxy(server, {
    get: (target, property) => {
      if (property === 'registerResource') {
        return (
          name: string,
          template: ResourceTemplate,
          _config: unknown,
          read: NonNullable<typeof registered>['read'],
        ) => {
          registered = { name, template, read };
        };
      }
      if (property === 'isConnected') return () => false;
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function'
        ? (value.bind(target) as unknown)
        : value;
    },
  });

  extension.attach(facade);

  if (!registered || typeof registered.template?.uriTemplate?.match !== 'function') {
    throw new Error(
      'The installed @modelcontextprotocol/server wires its Skills extension ' +
        'differently from the version @rekog/mcp-nest supports. Please report ' +
        'this with both package versions.',
    );
  }

  const { name, template, read } = registered;
  return {
    template: { name, uriTemplate: template.uriTemplate.toString() },
    cacheHint,
    list: async (ctx) =>
      template.listCallback
        ? (await template.listCallback(ctx)).resources
        : [],
    read: async (uri, ctx) => {
      let parsed: URL;
      try {
        parsed = new URL(uri);
      } catch {
        return undefined;
      }
      const variables = template.uriTemplate.match(parsed.toString());
      if (!variables) return undefined;
      return read(parsed, variables, ctx);
    },
  };
}

/**
 * Attaches `extension` once to a throwaway server, so that an SDK whose
 * `attach()` no longer works with the facade fails startup (or the reload that
 * built the catalog) instead of every session or request that follows.
 */
function assertAttachable(extension: SkillsExtension): void {
  attachThroughFacade(
    extension,
    new McpServer(
      { name: 'mcp-nest-skills-probe', version: '0.0.0' },
      { capabilities: { resources: {} } },
    ),
    undefined,
  );
}

function definedOnly<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  ) as Partial<T>;
}
