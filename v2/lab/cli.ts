import { constants, openSync, fstatSync, readFileSync, closeSync } from 'node:fs';
import type { Command, Result } from './types.js';

const reads = ['run', 'history', 'pending', 'review'];
const writes = ['preflight', 'revoke', 'admit', 'consume', 'record-dispatch', 'decide',
  'claim', 'progress', 'blocked', 'deliver'];

function config(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600)
      throw Error();
    const { url, token, run, operation, revision } = JSON.parse(readFileSync(fd, 'utf8'));
    if (![url, token, run, operation].every(s => typeof s === 'string' && s.trim()) ||
        /\s/.test(token) || !Number.isSafeInteger(revision) || revision < 0) throw Error();
    const endpoint = new URL(url);
    const local = ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname);
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
        !['/', '/lab'].includes(endpoint.pathname) ||
        !(endpoint.protocol === 'https:' || (local && endpoint.protocol === 'http:'))) throw Error();
    endpoint.pathname = '/lab';
    return { endpoint, token, run, operation, revision };
  } finally {
    closeSync(fd);
  }
}

async function main([path, action, file, ...extra]: string[]) {
  if (extra.length || !(file ? writes : reads).includes(action)) throw Error();
  const { endpoint, token, run, operation, revision } = config(path);
  const command: Command = { action, run, operation, revision };
  if (file) {
    const { expected, request, data } = JSON.parse(readFileSync(file, 'utf8'));
    if (!Number.isSafeInteger(expected) || expected < 0 || typeof request !== 'string' ||
        !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(request) ||
        !data || typeof data !== 'object' || Array.isArray(data)) throw Error();
    Object.assign(command, { expected, request, data });
  }
  const response = await fetch(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(command),
  });
  const result = await response.json() as Result | { error: string };
  if (!response.ok || 'error' in result) {
    console.error(JSON.stringify({ error: 'error' in result && typeof result.error === 'string'
      ? result.error.replaceAll(token, '[redacted]') : 'Lab request rejected' }));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(result));
}

main(process.argv.slice(2)).catch(() => {
  console.error('Lab command failed. Check CONFIG (0600), ACTION and optional DATA_FILE. Read run before retrying.');
  process.exitCode = 1;
});
