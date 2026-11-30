# Server Examples

This guide walks through different ways to set up MCP servers using mcp-nest with various transport types and configurations. Each pattern below links to its explanation in this document and to a runnable example in the examples directory:

- [Stateful MCP Server](#stateful-mcp-server) — [`main-stateful.ts`](../examples/server-examples/src/main-stateful.ts)
- [Stateless MCP Server](#stateless-mcp-server) — [`main-stateless.ts`](../examples/server-examples/src/main-stateless.ts)
- [STDIO MCP Server](#stdio-server) — [`main-stdio.ts`](../examples/server-examples/src/main-stdio.ts)
- [Fastify Adapter](#fastify-server) — [`main-fastify.ts`](../examples/server-examples/src/main-fastify.ts)
- [OAuth Authentication](#server-with-authentication) — [`per-tool-authorization-oauth/`](../examples/per-tool-authorization-oauth/)
- [Custom Request Handling](#custom-request-handling)
- [Async Configuration](#async-configuration)
- [Multiple Transports](#multiple-transport-types)
- [Custom Endpoints](#custom-endpoints)
- [Global Prefix Integration](#global-prefix-integration)
- [Server Metadata](#server-metadata)
- [Protocol Revisions](#protocol-revisions)

> **All of these serve two protocol eras at once.** Every `StreamableHttpTransport`
> and `StdioTransport` below answers both the 2025-era protocol (`initialize` +
> sessions) and the stateless `2026-07-28` revision, out of the box. The
> `statefulMode`/`enableJsonResponse`/`sessionIdGenerator` options shape the
> 2025-era leg only. See [Protocol Revisions](#protocol-revisions).

## Stateful MCP Server

The most common setup for web applications with session management:

```typescript
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  MCP_STRATEGY,
  McpStrategy,
  StreamableHttpTransport,
} from '@rekog/mcp-nest';
import { GreetingTool } from './greeting.tool';
import { GreetingResource } from './greeting.resource';
import { GreetingPrompt } from './greeting.prompt';

// The strategy is the whole configuration — there is no McpModule.
const mcp = new McpStrategy({
  name: 'example-mcp-server',
  version: '0.0.1',
  transports: [
    // Stateless is the default; opt into session management with statefulMode.
    new StreamableHttpTransport({ statefulMode: true }),
  ],
});

@Module({
  // Capability classes are @McpController() and go in `controllers`.
  controllers: [GreetingResource, GreetingTool, GreetingPrompt],
  // Optional: only needed if a provider injects the strategy (e.g. dynamic registration).
  providers: [{ provide: MCP_STRATEGY, useValue: mcp }],
})
class AppModule {}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  mcp.setHttpAdapter(app.getHttpAdapter()); // needed for HTTP transports
  app.connectMicroservice({ strategy: mcp });
  await app.startAllMicroservices(); // BEFORE listen()
  await app.listen(3030);
  console.log('MCP server started on port 3030');
}

void bootstrap();
```

> **Order matters:** call `startAllMicroservices()` before `listen()` so the MCP HTTP routes are mounted before the server starts accepting connections.

**Endpoints exposed:**

- `POST /mcp` - Main MCP operations (both protocol eras)
- `GET /mcp` - SSE stream for real-time updates (2025-era sessions only)
- `DELETE /mcp` - Session termination (2025-era sessions only)

`GET`/`DELETE` are session operations, and `2026-07-28` has no sessions — a
modern client never uses them, so `statefulMode` costs it nothing.

**Run:**

```bash
cd examples/server-examples && npm install
PORT=3010 npx ts-node-dev --respawn src/main-stateful.ts
```

**Test:**

```bash
npx @modelcontextprotocol/inspector@0.16.2
```

Connect to: `http://localhost:3010/mcp`

## Stateless MCP Server

Simpler setup without session management, good for REST-like usage. This is the
**default** mode — a bare `new StreamableHttpTransport()` is stateless and
returns a JSON reply to a plain POST (no SSE stream to manage):

> This is about the *2025-era* leg. On `2026-07-28` there are no sessions at all,
> so a modern client is served identically here and on the stateful server above.

```typescript
const mcp = new McpStrategy({
  name: 'example-mcp-server',
  version: '0.0.1',
  transports: [new StreamableHttpTransport()],
});

@Module({
  controllers: [GreetingResource, GreetingTool, GreetingPrompt],
  providers: [{ provide: MCP_STRATEGY, useValue: mcp }],
})
class AppModule {}

// Bootstrap is identical to the stateful server (setHttpAdapter +
// connectMicroservice + startAllMicroservices + listen).
```

**Endpoints exposed:**

- `POST /mcp` - All MCP operations
- `GET`/`DELETE /mcp` - `405` with a JSON-RPC error body

**Run:**

```bash
cd examples/server-examples && npm install
PORT=3010 npx ts-node-dev --respawn src/main-stateless.ts
```

## STDIO Server

For command-line tools and desktop applications. STDIO holds a long-lived connection (it supports progress and logging), but stdout carries the protocol, so disable logging (`logging: false` on the strategy + `{ logger: false }` on the app):

```typescript
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { McpStrategy, StdioTransport } from '@rekog/mcp-nest';
import { GreetingTool } from './greeting.tool';
import { GreetingResource } from './greeting.resource';
import { GreetingPrompt } from './greeting.prompt';

const mcp = new McpStrategy({
  name: 'example-stdio-server',
  version: '0.0.1',
  transports: [new StdioTransport()],
  logging: false, // stdout is reserved for the protocol
});

@Module({
  controllers: [GreetingTool, GreetingPrompt, GreetingResource],
})
class AppModule {}

async function bootstrap() {
  // STDIO needs no HTTP adapter — create a pure microservice.
  const app = await NestFactory.createMicroservice(AppModule, {
    strategy: mcp,
    logger: false, // Disable logging for STDIO
  });
  await app.listen();
}

void bootstrap();
```

`@Tool`, `@Resource`, and `@Prompt` classes must also be decorated with
`@McpController()` and listed in `controllers`, as in the example above. In v2
they are Nest microservice message handlers; registering them as `providers`
(the v1 pattern) starts successfully but leaves `tools/list` empty.

Start the entry point directly with Node/`ts-node`. Do not use a watcher or a
launcher that writes to stdout: stdout is exclusively the MCP protocol stream.

The era is negotiated from the **opening exchange**: a `server/discover` probe
selects `2026-07-28`, an `initialize` selects the 2025-era protocol, and one
server instance is pinned for the connection's lifetime. Pass
`new StdioTransport({ legacy: 'reject' })` to accept modern openings only.

**Run:**

```bash
cd examples/server-examples && npm install
npx ts-node src/main-stdio.ts
```

**Test with MCP Client:**
Configure in your MCP client to run the entry file directly with `ts-node`:

```json
{
  "mcpServers": {
    "greeting": {
      "command": "npx",
      "args": ["ts-node", "examples/server-examples/src/main-stdio.ts"]
    }
  }
}
```

## Multiple Transport Types

You select transports by passing instances in the `transports` array. Each transport mounts its own routes:

```typescript
import {
  McpStrategy,
  StreamableHttpTransport,
  // StdioTransport,
} from '@rekog/mcp-nest';

const mcp = new McpStrategy({
  name: 'multi-transport-server',
  version: '0.0.1',
  transports: [
    new StreamableHttpTransport(),
    // new StdioTransport(), // Uncomment to enable STDIO
  ],
});

@Module({
  controllers: [GreetingTool],
  providers: [{ provide: MCP_STRATEGY, useValue: mcp }],
})
class AppModule {}
```

**Endpoints exposed:**

- `POST /mcp` - Streamable HTTP operations

## Server with Authentication

Mount the MCP transport route as a real Nest controller (via `McpHttpControllerFor`) so authentication runs as a standard NestJS guard. Authentication then has two parts:

- **Authenticate** with a NestJS guard on the MCP controller (`@UseGuards(YourGuard)`) that sets `req.user` (and throws `UnauthorizedException` when appropriate). Because the guard is on a real controller, it runs at the HTTP layer on every transport request. The bespoke `ToolAuthorizationService` reads `req.user` to enforce `@PublicTool`, `@ToolScopes`, and `@ToolRoles`.
- **Enforce** per-tool access with standard `@UseGuards()` on the `@McpController` class or method — these run inside the RPC pipeline at call time. In such a guard, read the context with `context.switchToRpc().getContext<McpContext>()` and `.getRawRequest()`.

If you use the built-in OAuth authorization server (`McpAuthModule`), install the auth package alongside `@rekog/mcp-nest`:

```bash
npm install @rekog/mcp-nest-auth cookie-parser
npm install --save-dev @types/cookie-parser
```

`cookie-parser` is required for the browser handshake: `/auth/authorize` sets the
`oauth_session` / `oauth_state` cookies and `/auth/callback` reads them back off
`req.cookies`. `McpAuthModule` does not register the middleware itself, so
without `app.use(cookieParser())` the application refuses to start, with a
bootstrap error naming the missing middleware.

```typescript
import { Controller, UseGuards } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { McpHttpControllerFor } from '@rekog/mcp-nest';
import { AuthGuard } from './auth.guard';

// Shared transport instance so the guarded controller binds to the SAME
// transport; referencing it here auto-disables the transport's self-mount.
const mcpTransport = new StreamableHttpTransport();

const mcp = new McpStrategy({
  name: 'secure-mcp-server',
  version: '0.0.1',
  transports: [mcpTransport],
});

// The MCP route as a real Nest controller, so `AuthGuard` authenticates every
// transport request (initialize, tools/list, tools/call) at the HTTP layer.
@Controller('mcp')
@UseGuards(AuthGuard)
class McpHttpController extends McpHttpControllerFor(mcpTransport) {}

@Module({
  controllers: [McpHttpController, GreetingTool],
  providers: [AuthGuard, { provide: MCP_STRATEGY, useValue: mcp }],
})
class AppModule {}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.use(cookieParser()); // OAuth session plumbing — see the note above
  mcp.setHttpAdapter(app.getHttpAdapter());
  app.connectMicroservice({ strategy: mcp });
  await app.startAllMicroservices();
  await app.listen(3030);
}
```

Standard `@UseGuards()` on `@McpController` classes and methods are applied automatically by the RPC pipeline at call time. Combine them with `@PublicTool()`, `@ToolScopes()`, and `@ToolRoles()` (which read `req.user` via the bespoke authorization service) and the `allowUnauthenticatedAccess` flag to control per-tool visibility. See [Per-Tool Authorization](per-tool-authorization.md) for details.

### Disabling OAuth Discovery Endpoints

If you want to define the endpoints yourself, then you can disable the default discovery endpoints:

```typescript
@Module({
  imports: [
    McpAuthModule.forRoot({
      // ... required options
      disableEndpoints: {
        wellKnownAuthorizationServerMetadata: true,
        wellKnownProtectedResourceMetadata: false,
      },
    }),
  ],
  controllers: [GreetingTool],
  providers: [{ provide: MCP_STRATEGY, useValue: mcp }],
})
class AppModule {}
```

## Fastify Server

Using Fastify instead of Express. The strategy wiring is the same — the HTTP adapter just happens to be Fastify:

```typescript
import { NestFastifyApplication, FastifyAdapter } from '@nestjs/platform-fastify';

async function bootstrap() {
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter(),
  );
  mcp.setHttpAdapter(app.getHttpAdapter());
  app.connectMicroservice({ strategy: mcp });
  await app.startAllMicroservices();
  await app.listen(3030, '0.0.0.0');
  console.log('Fastify MCP server started on port 3030');
}
```

**Run:**

```bash
cd examples/server-examples && npm install
PORT=3010 npx ts-node src/main-fastify.ts
```

## Testing Your Servers

### Using MCP Inspector

1. Start your server
2. Run the inspector:

   ```bash
   npx @modelcontextprotocol/inspector@0.16.2
   ```

3. Connect to your server URL
4. Test tools, resources, and prompts interactively

### Using curl (HTTP servers)

```bash
# List available tools
curl -X POST http://localhost:3030/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}'

# Execute a tool
curl -X POST http://localhost:3030/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 2,
    "method": "tools/call",
    "params": {
      "name": "greet-user",
      "arguments": {"name": "Alice", "language": "en"}
    }
  }'
```

## Custom Request Handling

Because every tool/resource/prompt is a real `@MessagePattern` handler, the full NestJS RPC pipeline applies — you no longer need bespoke controllers (the old `createStreamableHttpController`/`createSseController` factories and `McpStreamableHttpService` have been removed). Apply custom guards, pipes, and interceptors directly with standard NestJS decorators:

```typescript
@McpController()
@UseGuards(MyGuard)
@UseInterceptors(MyInterceptor)
export class GreetingTool {
  @Tool({ name: 'greet-user', description: '...', parameters: z.object({ name: z.string() }) })
  @UsePipes(MyPipe)
  greet(@Payload() { name }: { name: string }) {
    return { content: [{ type: 'text', text: `Hello ${name}` }] };
  }
}
```

In a guard/interceptor, read the MCP context with `context.switchToRpc().getContext<McpContext>()` and the raw HTTP request via `.getRawRequest()`.

There are actually **two layers** where request-handling pieces attach — the HTTP route (`McpHttpControllerFor`) and the RPC capability class (`@McpController`) — and they act on different things (every transport request vs. one tool call). For the full treatment (the granularity ladder, why middleware is HTTP-only, and using `McpExceptionFilter` to surface a tool's real error), see [Custom Request Handling: the two-layer pipeline](custom-controllers.md) and the runnable [`custom-controllers`](../examples/custom-controllers/) example.

To customize endpoint paths, set them on the transport constructors (see [Custom Endpoints](#custom-endpoints)). If you need to mount additional routes, add normal Nest controllers to the module's `controllers` array alongside your `@McpController` classes — they share the same HTTP adapter.

## Async Configuration

There is no `forRootAsync` because the strategy is a plain object you construct yourself — resolve any async/config values before building it:

```typescript
async function bootstrap() {
  const config = await loadConfig();

  const mcp = new McpStrategy({
    name: config.mcpName ?? 'async-mcp-server',
    version: config.mcpVersion ?? '0.0.1',
    transports: [new StreamableHttpTransport()],
  });

  @Module({
    controllers: [GreetingTool],
    providers: [{ provide: MCP_STRATEGY, useValue: mcp }],
  })
  class AppModule {}

  const app = await NestFactory.create(AppModule);
  mcp.setHttpAdapter(app.getHttpAdapter());
  app.connectMicroservice({ strategy: mcp });
  await app.startAllMicroservices();
  await app.listen(3030);
}
```

If you need `ConfigService`, instantiate the Nest app first and read config from `app.get(ConfigService)`, then construct/connect the strategy before `startAllMicroservices()`.

## Custom Endpoints

Endpoints are set directly on the transport constructors — there is no longer an `apiPrefix`/`mcpEndpoint` module option:

```typescript
const mcp = new McpStrategy({
  name: 'custom-endpoints-server',
  version: '0.0.1',
  transports: [
    new StreamableHttpTransport({ endpoint: '/api/v1/mcp-operations' }),
  ],
});
```

**Endpoints exposed:**

- `POST /api/v1/mcp-operations` - MCP operations

## Global Prefix Integration

MCP transports mount their routes directly on the HTTP adapter, so `app.setGlobalPrefix()` does not apply to them — there is no `apiPrefix` to coordinate. A global prefix on your normal Nest controllers and the MCP endpoints coexist without conflict:

```typescript
async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  // Affects your normal Nest controllers only; MCP routes are unaffected.
  app.setGlobalPrefix('/api');

  // MCP routes stay at the transport endpoints you configured (e.g. /mcp).
  mcp.setHttpAdapter(app.getHttpAdapter());
  app.connectMicroservice({ strategy: mcp });
  await app.startAllMicroservices();
  await app.listen(3030);
}
```

If you want the MCP routes under a prefix, set it explicitly on the transport constructors (e.g. `new StreamableHttpTransport({ endpoint: '/api/mcp' })`).

## Server Metadata

Beyond the required `name` and `version`, the `McpStrategy` constructor accepts optional metadata that is advertised to clients on `initialize` (2025 era) and on `server/discover` (`2026-07-28`, where the identity arrives under `_meta["io.modelcontextprotocol/serverInfo"]`):

| Option | Type | Description |
| --- | --- | --- |
| `name` (required) | `string` | Server name (MCP `Implementation.name`). |
| `version` (required) | `string` | Server version (MCP `Implementation.version`). |
| `title` | `string \| ((ctx: McpInstructionsContext) => string \| undefined)` | Human-readable display name. Accepts a per-caller function exactly like `instructions` (e.g. a white-labelled product name); if it throws or returns a non-string, the error is logged and no title is sent. Every `2026-07-28` result carries the server info in its `_meta`, so do not combine a function with any `cacheScope: 'public'` hint. |
| `description` | `string \| ((ctx: McpInstructionsContext) => string \| undefined)` | Short description of what the server does. Accepts a per-caller function, like `title`. |
| `websiteUrl` | `string` | URL of the website associated with the server. |
| `icons` | `Icon[]` | Icons representing the server (MCP SDK `Icon`: `{ src, mimeType?, sizes?, theme? }`). |
| `instructions` | `string \| ((ctx: McpInstructionsContext) => string \| undefined)` | Server instructions sent to clients on discovery. Pass a function to choose them per caller: it receives `{ request, user, era, transport }`, where `user` is the caller as per-tool authorization sees it (`resolveUser`, else `req.user`) and `request` is the raw Node request (`undefined` on STDIO). The function is synchronous. If it throws or returns a non-string, the error is logged and no instructions are sent. Do not combine it with `cacheHints['server/discover'].cacheScope: 'public'`. |
| `capabilities` | `ServerCapabilities` | Extra MCP capabilities, merged with the defaults. By default `tools`, `resources` and `prompts` (`{ listChanged: true }`) and `logging` are always advertised, even with nothing registered yet; a value given here replaces that key's default, and passing a key explicitly as `undefined` (e.g. `{ prompts: undefined }`) stops advertising it. See [Starting empty](./dynamic-capabilities.md#starting-empty). |
| `server` | `string` | Logical server name for multi-server isolation — binds only `@McpController({ server })` classes. Omit for the default server. |

```typescript
import { McpStrategy, StreamableHttpTransport } from '@rekog/mcp-nest';

const mcp = new McpStrategy({
  name: 'example-mcp-server',
  version: '0.0.1',
  title: 'Example MCP Server',
  description: 'Greeting tools, resources, and prompts.',
  websiteUrl: 'https://example.com',
  instructions: 'Use greet-user for greetings. Prefer structured tools when available.',
  icons: [
    { src: 'https://example.com/icon.png', mimeType: 'image/png', sizes: ['48x48'] },
  ],
  transports: [new StreamableHttpTransport()],
});
```

## Protocol Revisions

Both transports are **dual-era** by default: one endpoint answers the 2025-era
protocol and the stateless `2026-07-28` revision, concurrently. Nothing about
your `@Tool`/`@Resource`/`@Prompt` code changes between them.

### Streamable HTTP options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `protocol` | `'dual' \| 'modern-only' \| 'legacy-only'` | `'dual'` | Which eras this endpoint serves. `modern-only` answers 2025-era traffic with the unsupported-protocol-version error; `legacy-only` is the pre-`2026-07-28` behaviour. |
| `responseMode` | `'auto' \| 'sse' \| 'json'` | `'auto'` | **Modern era** response shaping — the counterpart of `enableJsonResponse`. `'auto'` sends a JSON body, upgrading to SSE only if the handler emits progress/logs first. |
| `statefulMode` | `boolean` | `false` | **Legacy era only** — session management via `mcp-session-id`, `GET`/`DELETE /mcp`. |
| `enableJsonResponse` | `boolean` | `!statefulMode` | **Legacy era only** — JSON reply instead of an SSE stream. |
| `sessionIdGenerator` | `() => string` | `randomUUID` | **Legacy era only** — `2026-07-28` has no sessions. |

```typescript
const mcp = new McpStrategy({
  name: 'example-mcp-server',
  version: '0.0.1',
  transports: [
    new StreamableHttpTransport({
      statefulMode: true,     // 2025-era clients get sessions …
      responseMode: 'auto',   // … 2026-era clients get per-request streams
    }),
  ],
});
```

### STDIO options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `legacy` | `'serve' \| 'reject'` | `'serve'` | Whether a 2025-era opening (`initialize`) is served or answered with the unsupported-protocol-version error. |

```typescript
new StdioTransport();                     // dual-era
new StdioTransport({ legacy: 'reject' }); // modern openings only
```

Legacy clients cannot fall forward to a newer revision, so on `modern-only` /
`legacy: 'reject'` that error is the only diagnostic an old client will surface.
Prefer the defaults unless you have a reason not to.

`@rekog/mcp-nest` requires MCP SDK `2.4.0` or newer (`server` and `core`). See
[Protocol Revisions & Dual-Era Serving](protocol-revisions.md) for the era-aware
`Context` accessors, the `logLevel` opt-in for modern-era logging, testing
recipes, and the one genuine breaking edge (`elicitInput`/sampling).

## Logging Configuration

Control the MCP logging behavior independently from your application's logging via the `logging` option on the `McpStrategy`:

### Disable All MCP Logging

Completely disable MCP logging (recommended for STDIO servers, where stdout carries the protocol):

```typescript
const mcp = new McpStrategy({
  name: 'quiet-mcp-server',
  version: '0.0.1',
  transports: [new StreamableHttpTransport()],
  logging: false, // Disables all MCP logging
});
```

### Filter Log Levels

Only show specific log levels:

```typescript
const mcp = new McpStrategy({
  name: 'filtered-mcp-server',
  version: '0.0.1',
  transports: [new StreamableHttpTransport()],
  logging: {
    level: ['error', 'warn'], // Only show errors and warnings
  },
});
```

### Available Log Levels

You can configure any combination of these log levels:

- `'log'` - General information
- `'error'` - Error messages
- `'warn'` - Warning messages
- `'debug'` - Debug information
- `'verbose'` - Detailed verbose output

### Default Behavior

When the `logging` option is not specified, the strategy uses standard NestJS logging and respects your application's global logger configuration.

### Use Cases

**Production environments:**
```typescript
logging: {
  level: ['error', 'warn'], // Only critical messages
}
```

**Development environments:**
```typescript
logging: {
  level: ['log', 'error', 'warn', 'debug'], // More detailed logs
}
```

**Testing/CI:**
```typescript
logging: false, // Reduce noise in test output
```

## Related

- [Protocol Revisions & Dual-Era Serving](protocol-revisions.md) - Serving the 2025-era protocol and `2026-07-28` from one endpoint
- [Custom Request Handling](custom-controllers.md) - The two-layer pipeline: middleware, interceptors, exception filters, `McpExceptionFilter`
- [Tools](tools.md) - Define executable functions
- [Resources](resources.md) - Provide data sources
- [Prompts](prompts.md) - Create instruction templates
