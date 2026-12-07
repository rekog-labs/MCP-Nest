/**
 * A load balancer with no affinity, for the replica run of
 * `scripts/tasks-conformance.sh`: each request goes to the next upstream in
 * turn, so the requests of one task land on different replicas.
 *
 *   PORT=3917 UPSTREAMS=http://localhost:3918,http://localhost:3919 bun run tests/conformance/round-robin-proxy.ts
 */
const upstreams = (process.env.UPSTREAMS ?? '').split(',').filter(Boolean);
if (upstreams.length === 0) throw new Error('UPSTREAMS is empty');
let next = 0;

Bun.serve({
  port: Number(process.env.PORT ?? 3917),
  idleTimeout: 120,
  async fetch(request) {
    const url = new URL(request.url);
    const upstream = upstreams[next++ % upstreams.length];
    const headers = new Headers(request.headers);
    headers.delete('host');
    return fetch(`${upstream}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body: request.body,
      redirect: 'manual',
    });
  },
});
