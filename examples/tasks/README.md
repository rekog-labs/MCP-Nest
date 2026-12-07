# try-docs / tasks

Greenfield project for [`docs/tasks.md`](../../docs/tasks.md) — **tasks**, the
`io.modelcontextprotocol/tasks` extension of protocol revision `2026-07-28`: a
tool call answers at once with a task, and the client polls for the result.

| Tool | How it runs |
| --- | --- |
| `build_report` | `task: { … }`: a task for a client with the extension, a plain slow call for any other; progress messages become the task's status message; a cancel stops it |
| `refund_order` | `support: 'required'`: asks for a confirmation in the middle of the task (`input_required` → `tasks/update`) |
| `start_import` | `manual: true` + `ctx.createTask()`: the host's queue finishes the task later through `McpTasks` |

## Run

```bash
npm install
npm start                  # http://localhost:3000/mcp
npm run client             # drives all three on the 2026-07-28 wire
npm run client -- cancel   # starts build_report and cancels it
```

The scripted client posts the JSON-RPC itself, because no SDK client has a task
runtime yet. Any MCP client that speaks `2026-07-28` and declares the extension
can call these tools; a client without it gets plain calls (and `-32021` for
`refund_order`).
