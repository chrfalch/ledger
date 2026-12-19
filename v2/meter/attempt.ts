import { pathToFileURL } from 'node:url';
import { decodeAttempt } from './decode.js';
export { decodeAttempt } from './decode.js';
import { LocalMeterJournal, HubMeterStore, createInProcessTransport } from './store.js';
import { readUsage } from './usage-report.js';

async function run([outbox, hub, ...extra]: string[]) {
  if (!outbox || outbox === ':memory:' || !hub || hub === ':memory:' || extra.length) throw Error('Invalid paths');
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw Error('Oversized packet');
    chunks.push(chunk);
  }
  return ingestAttempt(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))), outbox, hub);
}

export async function ingestAttempt(input: unknown, outbox: string, hub: string) {
  if (!outbox || outbox === ':memory:' || !hub || hub === ':memory:') throw Error('Expected persistent paths');
  const packet = decodeAttempt(input);
  const journal = LocalMeterJournal.open(outbox, packet.installation);
  try {
    journal.recordAttempt(packet.event, packet.rows);
    const store = HubMeterStore.open(hub);
    try {
      await journal.uploadPending(createInProcessTransport(store));
    } finally { store.close(); }
  } finally { journal.close(); }
  return readUsage(hub, packet.event.parentTaskId ?? packet.event.taskId);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).then(report => console.log(JSON.stringify(report))).catch(() => {
    console.error('Meter attempt failed. Verify metadata and paths. Retry identical input with the same journal and hub.');
    process.exitCode = 1;
  });
}
