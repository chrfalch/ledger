// Loaded with NODE_OPTIONS=--import into every node process of an evaluation run. It sends
// requests for the fake canvas origin to the local fixture server, as Tailscale Serve would:
// same Host header, plus the Serve login. Every other request is left alone.
import { request } from 'node:http';

const origin = process.env.LEDGER_EVAL_ORIGIN;
const port = Number(process.env.LEDGER_EVAL_PORT);
const login = process.env.LEDGER_EVAL_LOGIN ?? 'eval@example.com';
const real = globalThis.fetch;

if (origin && port) {
  const host = new URL(origin).host;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    if (url.origin !== origin) return real(input, init);
    const headers = Object.fromEntries(new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined)));
    const body = init.body === undefined || init.body === null ? undefined : Buffer.from(typeof init.body === 'string' ? init.body : await new Response(init.body).arrayBuffer());
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method: init.method ?? 'GET', path: url.pathname + url.search,
        headers: { ...headers, host, 'tailscale-user-login': login, ...(body ? { 'content-length': body.length } : {}) } }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => resolve(new Response(res.statusCode === 204 ? null : Buffer.concat(chunks),
          { status: res.statusCode, headers: Object.entries(res.headers).flatMap(([k, v]) => (Array.isArray(v) ? v.map(x => [k, x]) : v === undefined ? [] : [[k, String(v)]])) })));
        res.on('error', reject);
      });
      req.on('error', reject);
      init.signal?.addEventListener('abort', () => req.destroy(init.signal.reason));
      req.end(body);
    });
  };
}
