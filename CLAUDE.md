# CLAUDE.md

## What this repo is
This is a NestJS package that lets *users* expose their existing NestJS providers as MCP tools, resources,
and prompts, with DI, guards, pipes, interceptors, and filters applying natively.

**Dual-era**: one endpoint serves both the 2025-era protocol (`initialize` handshake, sessions)
and the new stateless revision `2026-07-28`. Each POST is classified with the SDK's own
`classifyInboundRequest`; modern traffic goes to `createMcpHandler`, 2025 traffic to the
existing wiring. `GET`/`DELETE`, `statefulMode`, `enableJsonResponse` and `sessionIdGenerator`
are all **legacy-era only**. See `docs/protocol-revisions.md` and `SPEC-2026-07-28-SUPPORT.md`.
Do not read `LATEST_PROTOCOL_VERSION` from the SDK as "the newest revision we speak" — it is
`2025-11-25`; the modern revision string is not exported and must be written literally.

## Packages
- `packages/mcp-nest` → **`@rekog/mcp-nest`** (core). `McpStrategy` (a NestJS
  `CustomTransportStrategy`), `@McpController`, the `@Tool`/`@Resource`/`@ResourceTemplate`/`@Prompt`
  decorators, Streamable HTTP + STDIO transports, and per-tool authorization primitives
  (`@ToolScopes`/`@ToolRoles`). Deliberately dependency-light.
- `packages/mcp-nest-auth` → **`@rekog/mcp-nest-auth`** (optional). A *built-in OAuth
  authorization server* (`McpAuthModule`): your Nest app itself implements the MCP auth spec —
  dynamic client registration, consent, token issuance — while federating user login to an IdP
  (GitHub, Google, Keycloak…). Users who already have an MCP-spec-compliant authz server don't
  need this package at all; they just expose protected-resource metadata (see
  `docs/external-authorization-server.md`).

## Layout
- `docs/` — user-facing guides; `docs/README.md` is the index. Most docs have a matching runnable
  project in `examples/` under the same name.
- `examples/<project>` — standalone npm projects consuming the published or local packages.
- `tests/` — unit/integration specs for the packages (bun test).
- `e2e/` — separate suite driving `examples/` with a **pinned old MCP client** to check
  backward compatibility.

## Commands
- `npm test` / `npm run test:watch` — bun test over `tests/` and `packages/**/*.spec.ts`.
  Most specs are parameterised over both protocol eras via `describe.each(ERAS)`; run one
  era with `bun test tests/ -t "modern era"` (or `"legacy era"`).
- `npm run e2e` — e2e suite driven by a pinned OLD MCP client; `npm run e2e:local` builds first
- `npm run conformance:skills` — the official MCP conformance suite's SEP-2640 server scenarios
  against `tests/conformance/skills-server.ts` (both eras, two catalogs). Needs network for `npx`.
- `npm run conformance:tasks` — the suite's SEP-2663 (tasks) server scenarios against
  `tests/conformance/tasks-server.ts`: one process, then two replicas on one SQLite store behind a
  round-robin proxy. Needs network for `npx`.
  Both conformance scripts run in CI as the `conformance` job of `pipeline.yml` (not a required check).
- `npm run examples:local` / `npm run examples:published` — repoint examples at local vs published packages
- Each `examples/<project>` is a standalone npm project — see `examples/README.md`

## Gotchas
- **There is no `McpModule`.** v2 is a NestJS microservice transport strategy (`McpStrategy`) plus
  `@McpController`. See `docs/migration-to-v2.md`. Anything you recall about `McpModule.forRoot()`
  is v1 and will not compile.
- `@rekog/mcp-nest-auth` ships as a separate package so core stays free of
  `typeorm`/`passport`/`@nestjs/jwt`. Import every auth symbol from it, not from core.
- Tool methods are `(args, context, request)` — `request` is `undefined` under STDIO.
- MRTR (Multi Round-Trip Requests, `2026-07-28`): handlers return `inputRequired({...})` and read
  the retry's answers via `McpContext.getAcceptedContent/getInputResponse/getRequestState`. The
  `requestState.verify` hook and `inputRequired` shim knobs are `McpServerOptions`. Works on both
  eras (the SDK shim converts on legacy). See `docs/mrtr.md`.
- Tool `parameters` accept any Standard Schema, not just Zod (`zod` is not a core dependency).
- Skills (SEP-2640, `McpServerOptions.skills`, `packages/mcp-nest/src/mcp/skills/`) are served by the
  SDK's `SkillsExtension`, attached through a facade that captures its `registerResource()` call:
  the strategy binds its own `resources/*` handlers, so a plain `attach(server)` leaves skill
  files unreadable. `ext/skills` exists only from SDK 2.4.0, which is the floor of the
  `@modelcontextprotocol/server`/`core` peer range. See `docs/skills.md`.
- Tasks (`io.modelcontextprotocol/tasks`, `2026-07-28` only, `packages/mcp-nest/src/mcp/tasks/`): the option
  `task` of `@Tool` runs the tool's whole Nest pipeline in the background; `McpTasks` is the ONE place that
  changes a task (compare-and-set on the `McpTaskStore`, a terminal task never changes). The server keeps no
  task state of its own, so any replica serves `tasks/*`. Inside a task a `ProtocolError` thrown in the
  pipeline is masked by Nest like any error; `runAsTask` work runs outside it. `npm run conformance:tasks`
  runs the suite on one process and on two replicas. See `docs/tasks.md`.
- `jest.config.js` at the root is a dead leftover; tests run under `bun test`.
- The only root lockfile is `package-lock.json` (CI uses `npm ci`). Do not add a root `bun.lock`.
- Releases: create a GitHub release `vX.Y.Z` → `publish.yml`. Security patches release
  themselves (`auto-release.yml`, Dependabot auto-merge, rollback on a failed smoke test);
  see `SECURITY-AUTOMATION-PLAN.md` before touching `.github/workflows/`.

## Directives
- don't run linting, I don't care about it or formatting
