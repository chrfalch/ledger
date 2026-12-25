// The recording adapter of LLP 0023's qualification. It writes each call to a
// local file and cannot start a process: this module imports nothing that can.
// It is the only adapter until an adapter LLP has passed its qualification.
// @ref LLP 0023#qualification
import { appendFileSync, readFileSync } from 'node:fs';

const mode = { mode: 'record', allows: 'Records the call on this machine and starts nothing.' };

export function recordingAdapter(file) {
  const calls = () => {
    try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  return {
    name: 'record',
    describe: () => [{ provider: 'record', models: ['record'], modes: [mode] }],
    // One line per call. The key is recorded apart from the prompt.
    async launch(call) {
      appendFileSync(file, JSON.stringify({ key: call.key, repository: call.repository, base: call.base, branch: call.branch,
        provider: call.provider, model: call.model, mode: call.mode, digest: call.digest, at: Date.now() }) + '\n', { mode: 0o600 });
      return { receipt: { session: 'record-' + call.key, mode: call.mode, account: 'record' } };
    },
    // Reads only.
    async lookup({ key }) {
      const found = calls().find(call => call.key === key);
      return found ? { found: true, receipt: { session: 'record-' + key, mode: found.mode, account: 'record' }, findings: ['recorded call found'] }
        : { found: false, findings: ['no recorded call with the key'] };
    },
    calls,
  };
}
