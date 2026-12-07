/**
 * Drives the tasks of this server on the 2026-07-28 wire, as a client with
 * the extension does: no SDK client has a task runtime yet, so this posts the
 * JSON-RPC itself.
 *
 *   npm run client             # build_report, then refund_order (answers yes), then start_import
 *   npm run client -- cancel   # starts build_report and cancels it
 */
const ENDPOINT = process.env.MCP_URL ?? 'http://localhost:3000/mcp';
const VERSION = '2026-07-28';
const TASKS = 'io.modelcontextprotocol/tasks';
let id = 1;

async function rpc(method: string, params: Record<string, unknown>) {
  const name = (params.name ?? params.taskId) as string | undefined;
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': VERSION,
      'Mcp-Method': method,
      ...(name ? { 'Mcp-Name': name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: id++,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': VERSION,
          'io.modelcontextprotocol/clientCapabilities': {
            elicitation: {},
            extensions: { [TASKS]: {} },
          },
          'io.modelcontextprotocol/clientInfo': { name: 'tasks-client', version: '1' },
        },
      },
    }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${JSON.stringify(body.error)}`);
  return body.result;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function follow(taskId: string, answer?: (requests: Record<string, any>) => Record<string, unknown>) {
  const answered = new Set<string>();
  for (;;) {
    const task = await rpc('tasks/get', { taskId });
    console.log(`  ${task.status}${task.statusMessage ? ` — ${task.statusMessage}` : ''}`);
    if (task.status === 'input_required' && answer) {
      const open = Object.fromEntries(
        Object.entries(task.inputRequests).filter(([k]) => !answered.has(k)),
      );
      if (Object.keys(open).length > 0) {
        Object.keys(open).forEach((k) => answered.add(k));
        await rpc('tasks/update', { taskId, inputResponses: answer(open) });
      }
    }
    if (['completed', 'failed', 'cancelled'].includes(task.status)) return task;
    await sleep(task.pollIntervalMs ?? 1000);
  }
}

async function main() {
  if (process.argv[2] === 'cancel') {
    const created = await rpc('tools/call', { name: 'build_report', arguments: { quarter: 'Q3', seconds: 30 } });
    console.log(`build_report → task ${created.taskId.slice(0, 8)}…`);
    await sleep(3000);
    await rpc('tasks/cancel', { taskId: created.taskId });
    console.log((await follow(created.taskId)).status);
    return;
  }

  const report = await rpc('tools/call', { name: 'build_report', arguments: { quarter: 'Q3', seconds: 5 } });
  console.log(`build_report → task ${report.taskId.slice(0, 8)}…`);
  console.log((await follow(report.taskId)).result.content[0].text);

  const refund = await rpc('tools/call', { name: 'refund_order', arguments: { orderId: 'A-1001' } });
  console.log(`refund_order → task ${refund.taskId.slice(0, 8)}…`);
  const refunded = await follow(refund.taskId, (requests) =>
    Object.fromEntries(
      Object.entries(requests).map(([key, request]) => {
        console.log(`  asked: ${request.params.message} → yes`);
        return [key, { action: 'accept', content: { confirm: true } }];
      }),
    ),
  );
  console.log(refunded.result.content[0].text);

  const imported = await rpc('tools/call', { name: 'start_import', arguments: { source: 'orders.csv' } });
  console.log(`start_import → task ${imported.taskId.slice(0, 8)}…`);
  console.log((await follow(imported.taskId)).result.content[0].text);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
