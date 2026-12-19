// One trusted trial assignment per SSH reverse forward. No parent or plan API.
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

export function workerGateway(token: string, until: number, perform: (action: 'claim' | 'review') => void) {
  if (!/^[a-f0-9]{64}$/.test(token) || !Number.isSafeInteger(until)) throw Error('Invalid grant');
  const expected = Buffer.from('Bearer ' + token);
  return createServer((req, res) => {
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (Date.now() >= until || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== 'POST' || (req.url !== '/claim' && req.url !== '/review') ||
        req.headers['transfer-encoding'] || (req.headers['content-length'] ?? '0') !== '0') {
      res.writeHead(400).end();
      return;
    }
    try {
      perform(req.url === '/claim' ? 'claim' : 'review');
      res.writeHead(204).end();
    } catch {
      // Includes uncertain outcomes. Inspect the journal before proceeding.
      res.writeHead(409).end();
    }
  });
}
