# Skills

An [Agent Skill](https://agentskills.io) is a folder with a `SKILL.md`:
instructions for a model, plus whatever the instructions point at — reference
documents, scripts, templates. The MCP **Skills extension**
(`io.modelcontextprotocol/skills`,
[SEP-2640](https://modelcontextprotocol.io/seps/2640-skills-extension)) lets a
server ship its skills next to its tools, so the manual travels with the
product: a client that supports the extension discovers them, shows the model
their names and descriptions, and loads one when it becomes relevant.

mcp-nest serves skills from the `skills` option of `McpStrategy`. Point it at a
folder, write a skill in code, or both. Runnable project:
[`examples/skills`](../examples/skills/).

**Contents:**
  - [Quick start: a skills folder](#quick-start-a-skills-folder)
  - [Shipping the folder with your build](#shipping-the-folder-with-your-build)
  - [A skill in code: `defineSkill()`](#a-skill-in-code-defineskill)
  - [Several sources](#several-sources)
  - [Skills that change](#skills-that-change)
  - [Skills stored somewhere else](#skills-stored-somewhere-else)
  - [Options](#options)
  - [What goes over the wire](#what-goes-over-the-wire)
  - [Good to know](#good-to-know)
  - [Conformance](#conformance)
  - [API reference](#api-reference)

## Quick start: a skills folder

```
src/
├── main.ts
└── skills/
    └── order-support/
        ├── SKILL.md
        ├── references/
        │   └── refund-policy.md
        └── scripts/
            └── refund-amount.py
```

`SKILL.md` starts with YAML frontmatter. `name` must equal the folder name;
`description` is what a model reads to decide whether to load the skill, so say
what it does **and when to use it**:

```markdown
---
name: order-support
description: Answer a customer's question about an order, and decide whether it can be refunded. Use when a user mentions an order number, a delivery, or a refund.
---

# Order support

1. Call the `get-order` tool with the order number. Never guess a status.
2. For a refund, read `references/refund-policy.md` and apply it.
```

Then tell the strategy where the folder is:

```typescript
import { join } from 'node:path';
import { McpStrategy, StreamableHttpTransport } from '@rekog/mcp-nest';

export const mcp = new McpStrategy({
  name: 'shop',
  version: '1.0.0',
  skills: join(__dirname, 'skills'),
  transports: [new StreamableHttpTransport()],
});
```

That is all. Every file under `skills/order-support/` is served at
`skill://order-support/<path>`, and the skill appears in `skills/list`.

The path may be a **folder of skill folders** (as above) or **one skill folder**
(a folder with `SKILL.md` directly inside, served under its folder name). Use an
absolute path: a relative one is resolved against the process working directory,
which is rarely where your compiled code lives.

Skills load when the strategy starts. **A missing folder fails startup** rather
than serving nothing quietly.

## Shipping the folder with your build

`nest build` (and plain `tsc`) emit compiled TypeScript only. A `skills/` folder
of markdown files stays behind in `src/`, and the app that worked with
`nest start` fails in production with `Skills folder not found`. List the folder
as an asset in `nest-cli.json`:

```json
{
  "sourceRoot": "src",
  "compilerOptions": {
    "assets": [{ "include": "skills/**/*", "watchAssets": true }]
  }
}
```

In a container, copy the folder (or `dist/` after the build above) into the
image like any other runtime file.

## A skill in code: `defineSkill()`

For trying an idea out, for tests, or for the short skill that does not deserve
a folder:

```typescript
import { defineSkill, McpStrategy, StreamableHttpTransport } from '@rekog/mcp-nest';

export const mcp = new McpStrategy({
  name: 'shop',
  version: '1.0.0',
  skills: defineSkill({
    name: 'tone-of-voice',
    description:
      'How this shop talks to customers. Use for every reply a customer will read.',
    instructions: '# Tone of voice\n\nBe brief and concrete. Say what happens next.',
    // Optional: other frontmatter fields, and supporting files.
    frontmatter: { license: 'MIT', metadata: { version: '1.0.0' } },
    files: {
      'references/glossary.md': '# Glossary\n…',
    },
  }),
  transports: [new StreamableHttpTransport()],
});
```

`defineSkill()` builds the same thing a folder holds — it generates the
`SKILL.md` from `name`, `description`, `frontmatter` and `instructions` — so the
skill is served, listed and hashed exactly like one loaded from disk. It throws
at definition time for an invalid name (lowercase letters, digits and single
hyphens, at most 64 characters), a missing description, or a file path that
leaves the skill folder.

A skill with long instructions or many files is easier to write, review and lint
as real files. Prefer a folder once a skill grows past a screen.

## Several sources

`skills` accepts an array, mixing folders, `defineSkill()` results and
[storage adapters](#skills-stored-somewhere-else):

```typescript
skills: [
  join(__dirname, 'skills'),
  join(__dirname, '..', 'shared-skills'),
  defineSkill({ name: 'tone-of-voice', description: '…', instructions: '…' }),
],
```

All sources form **one catalog**. A skill folder name must be unique across
them: two sources that both contain `order-support/` fail startup with an error
that names both, instead of one silently overriding the other.

A provider can add sources too — the same pattern as
[dynamic capabilities](./dynamic-capabilities.md):

```typescript
@Injectable()
export class TeamSkills implements OnModuleInit {
  constructor(@Inject(MCP_STRATEGY) private readonly strategy: McpStrategy) {}

  async onModuleInit() {
    await this.strategy.registerSkills(join(__dirname, 'skills'));
  }
}
```

`registerSkills()` works before and after startup; `removeSkills()` takes a
source back out. `removeSkills()` matches sources by identity, not by skill
name, so pass the same path, `defineSkill()` result or adapter object you
added. Both reject, leaving the served catalog untouched, when the change
cannot be applied (missing folder, name collision, an invalid skill under
`strict`).

## Skills that change

Skills are closer to configuration than to code, and they change more often.
The catalog is a snapshot taken at startup; call `reloadSkills()` to take a new
one:

```typescript
const changes = await strategy.reloadSkills();
// { added: ['skill://release-notes/SKILL.md'], removed: [], changed: [], listChanged: true }
```

- **All or nothing.** If the scan fails, the previous catalog keeps serving and
  the error is thrown to you.
- **Clients are told.** When a skill was added or removed, or a name or
  description changed, `resources/list_changed` goes out to legacy sessions and
  to `2026-07-28` `subscriptions/listen` streams. An edit to a supporting file
  changes that skill's digests (`changed`) but not the list, so no notification.
- **No redeploy needed.** Mount the skills folder as a volume (or sync it from
  git), and call `reloadSkills()` when it changes — from an admin endpoint, a
  signal handler, or a watcher:

```typescript
import { watch } from 'node:fs';

let timer: NodeJS.Timeout | undefined;
watch(skillsDir, { recursive: true }, () => {
  clearTimeout(timer);
  timer = setTimeout(() => {
    strategy.reloadSkills().catch((error) => logger.error(error));
  }, 200);
});
```

## Skills stored somewhere else

Two SDK interfaces cover storage that is not a local folder. Both are
re-exported from `@rekog/mcp-nest` as types.

**`SkillFiles`** — when the skills are still files, just not on local disk
(object storage, a database table, a git tree). Two methods; the SDK does the
rest: it walks the tree, parses frontmatter, computes digests, enforces limits.

```typescript
import type { SkillFiles } from '@rekog/mcp-nest';

const bucketSkills: SkillFiles = {
  // Direct children of a folder. '' is the root: the folder of skill folders.
  async list(dir) {
    return (await bucket.listFolder(dir)).map((item) => ({
      name: item.name,
      kind: item.isFolder ? 'directory' : 'file',
    }));
  },
  // A file's bytes, by path relative to the root.
  async read(path) {
    return bucket.download(path);
  },
};

new McpStrategy({ /* … */ skills: [join(__dirname, 'skills'), bucketSkills] });
```

A `SkillFiles` adapter is a source like any other: it can be mixed with folders
and reloaded with `reloadSkills()`.

**`SkillSource`** — when there is no fixed set of files: skills that differ per
user, are generated per request, or are too many to enumerate. You answer the
protocol questions yourself (`list`, `get`, `read`, optionally `readDirectory`
and `listResources`); each receives the SDK's per-request `ServerContext`.

```typescript
import { skillEntry } from '@modelcontextprotocol/server/ext/skills';
import type { SkillSource } from '@rekog/mcp-nest';

const source: SkillSource = {
  list: async () => ({ skills: await loadEntries() }),
  get: async (uri) => (await loadEntries()).find((entry) => entry.uri === uri),
  read: async (uri) => {
    const text = await loadFile(uri);
    return text === undefined ? undefined : { text, mimeType: 'text/markdown' };
  },
};

new McpStrategy({ /* … */ skills: { source } });
```

`skillEntry(path, files)` from the SDK builds a valid entry — digests, sizes,
frontmatter — from one skill's files. A custom `source` is the whole catalog:
it cannot be combined with `sources` or `registerSkills()`, and
`reloadSkills()` then only sends the change notification. A `SkillSource` given
anywhere else (`skills: source`, in `sources`, to `registerSkills()`) fails at
startup or at the call with a hint to use `skills: { source }`. Do not pass an
SDK `SkillsExtension` or `SkillCatalog` yourself: McpStrategy builds and
attaches the extension.

## Options

Pass an object instead of a source when you need settings:

```typescript
skills: {
  sources: [join(__dirname, 'skills')],
  strict: true,
  prefix: 'acme',
  cacheHint: { ttlMs: 60_000, cacheScope: 'public' },
},
```

| Option | Default | Meaning |
| --- | --- | --- |
| `sources` | — | Folder paths, `defineSkill()` results, `SkillFiles` adapters. |
| `source` | — | A custom `SkillSource`, instead of `sources`. |
| `strict` | `false` | Fail startup (or the reload) on an invalid skill. By default the skill is logged and left out, and the rest are served. |
| `prefix` | none | Organisational prefix: `'acme'` serves `skill://acme/<skill>/…`. |
| `pageSize` | `100` | Entries per `skills/list` and directory page. |
| `limits` | 512 files, 16 MiB | Per-skill publication limits. Hosts must accept skills up to the defaults. |
| `cacheHint` | `0` / `private` | `ttlMs` / `cacheScope` on `2026-07-28` skill results, files included. |
| `onWarning` | strategy logger | Where skill problems are reported. |
| `baseUri` | `skill://` | With `source` only: the prefix of every URI it serves. |

## What goes over the wire

Skills ride on the Resources primitive; the extension adds discovery on top.

| Request | Answer |
| --- | --- |
| `server/discover` / `initialize` | `capabilities.extensions["io.modelcontextprotocol/skills"]` |
| `skills/list` | Every skill: its `SKILL.md` URI, verbatim frontmatter, and a manifest of all its files with SHA-256 digests and sizes |
| `skills/get` | One skill's entry by URI |
| `resources/read` | A skill file — `skill://order-support/references/refund-policy.md` |
| `resources/directory/read` | The direct children of a skill directory |
| `resources/list` | Your own resources, plus each skill's `SKILL.md` |

The digests are why a skill should be real, enumerable files: a host binds the
user's approval of a skill to its content and verifies every file it reads.

To see it work without a host, use the SDK's client:

```typescript
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';

const skills = new SkillsClient(client);
const { skills: entries } = await skills.list();
const manifest = await skills.read(entries[0]); // verified against the entry
const policy = await skills.read(entries[0], 'references/refund-policy.md');
```

## Good to know

- **Both protocol eras.** Skills work on `2026-07-28` and on the 2025-era
  protocol, over Streamable HTTP and STDIO.
- **Clients without the extension** see `skill://` files as ordinary resources.
  Nothing breaks; they just do not treat them as skills. Client support is still
  arriving — check your host before you rely on it.
- **Scripts are served, never run.** The server hands out bytes. Whether and how
  a script runs is the host's decision. Executable bits and symlinks are not
  carried; a skill that contains a symlink is skipped.
- **Not in the RPC pipeline.** Skill requests are answered by the SDK's
  extension, like [dynamic capabilities](./dynamic-capabilities.md): guards,
  pipes and interceptors on `@McpController` classes do not run for them.
  Whatever protects the HTTP endpoint itself (a guard on the transport,
  middleware) still does. Every caller that reaches the endpoint sees the same
  catalog; for per-user skills use a `SkillSource`.
- **Your resources win.** A `@Resource` or `@ResourceTemplate` that matches a
  URI is used before the skill namespace is consulted.
- **A server that starts without skills** declares the extension once the first
  one is registered — for new sessions and every `2026-07-28` request. A
  2025-era session opened earlier keeps the capabilities it negotiated.
- **Requires `@modelcontextprotocol/server` 2.4.0 or newer.** The SDK's skills
  module is loaded only when a strategy has skills, so apps on an older SDK are
  unaffected until they use the option.
- **Do not attach the SDK extension yourself** (`loadSkills(dir).attach(server)`
  in a `serverMutator`). The strategy binds its own resource handlers, so the
  skill files would be listed but unreadable. Use the `skills` option.

## Conformance

`npm run conformance:skills` runs the official
[MCP conformance suite](https://github.com/modelcontextprotocol/conformance)'s
SEP-2640 server scenarios (`sep-2640-skills-enumeration`, `-manifest`,
`-directory`) against an mcp-nest server, on both protocol eras. One of the two
catalogs it serves is the fixture the TypeScript SDK's own conformance server
uses, so both are judged on the same content.

## API reference

```typescript
// McpServerOptions
skills?: string | DefinedSkill | SkillFiles | Array<string | DefinedSkill | SkillFiles> | McpSkillsOptions;

// McpStrategy
registerSkills(...sources): Promise<void>;
removeSkills(...sources): Promise<void>;
reloadSkills(): Promise<SkillCatalogChanges | undefined>;
getSkills(): readonly Skill[];

// Helper
defineSkill({ name, description, instructions, frontmatter?, files? }): DefinedSkill;
```
