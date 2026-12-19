// Standalone Node client for a trusted SSH reverse forward.
import { readFileSync } from 'node:fs';

const [file, port, action] = process.argv.slice(2);
if (!file || !/^\d{1,5}$/.test(port) || !['claim', 'review'].includes(action))
  throw Error('Expected TOKEN_FILE PORT claim|review');
const token = readFileSync(file, 'utf8').trim();
if (!/^[a-f0-9]{64}$/.test(token)) throw Error('Invalid token file');
const response = await fetch(`http://127.0.0.1:${port}/${action}`, {
  method: 'POST', redirect: 'error', signal: AbortSignal.timeout(35000),
  headers: { Authorization: 'Bearer ' + token },
});
if (response.status !== 204) throw Error(`HTTP ${response.status}. Stop and reconcile with the parent.`);
console.log(action, response.status);
