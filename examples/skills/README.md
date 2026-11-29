# try-docs / skills

Greenfield project for [`docs/skills.md`](../../docs/skills.md) — **Agent Skills
over MCP** (the `io.modelcontextprotocol/skills` extension, SEP-2640).

What it serves:

| Kind | Name | Where it comes from |
| --- | --- | --- |
| skill | `order-support` | the folder `src/skills/order-support/` — `SKILL.md`, a reference document and a script |
| skill | `tone-of-voice` | `defineSkill()` in `src/main.ts` |
| tool | `get-order` | `src/orders.tool.ts` — the tool the `order-support` skill tells a model to use |

## Run

```bash
npm install
npm start                  # http://localhost:3000/mcp
```

The server prints the skills it serves. `npm start` runs the TypeScript sources,
so `join(__dirname, 'skills')` finds `src/skills/`. A compiled app needs the
folder copied into `dist/` — see
[Shipping the folder with your build](../../docs/skills.md#shipping-the-folder-with-your-build).

## See what a host sees

Most MCP hosts do not support the Skills extension yet, so the project ships a
small client that does what a host would: list the skills, then load one, with
every file verified against the digest in its entry.

```bash
npm run client                    # 2026-07-28
npm run client -- --era legacy    # 2025-era client
```

```
extension supported: true

- order-support (3 file(s))
  Answer a customer's question about an order, and decide whether it can be refunded. …
- tone-of-voice (1 file(s))
  How this shop talks to customers. Use for every reply a customer will read.

--- skill://order-support/SKILL.md (verified: true) ---
# Order support
…
```

A client without the extension still sees the files as ordinary resources:

```bash
bunx @modelcontextprotocol/inspector --cli http://localhost:3000/mcp --transport http --method resources/list
bunx @modelcontextprotocol/inspector --cli http://localhost:3000/mcp --transport http --method resources/read --uri "skill://order-support/SKILL.md"
```

## Change a skill while the server runs

Edit `src/skills/order-support/SKILL.md`, or add a new skill folder next to it,
then tell the server to scan again:

```bash
kill -HUP <pid of the node process>
```

The server logs what changed (`added` / `removed` / `changed`) and notifies
connected clients when the skill list itself changed. `src/main.ts` wires the
signal to `mcp.reloadSkills()`; an admin endpoint or a file watcher works the
same way.
