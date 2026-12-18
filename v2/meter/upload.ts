import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  HubMeterStore, LocalMeterJournal, createInProcessTransport,
  type MeterUploadBatch, type MeterUploadTransport,
} from './store.js';

function quote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function sshTransport([host, repo, hub, node = 'node']: string[]): MeterUploadTransport {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_@.-]*$/.test(host) || !isAbsolute(repo) || !isAbsolute(hub)
    || (node !== 'node' && !isAbsolute(node))) throw Error('Invalid remote target');

  return {
    upload(batch) {
      const command = `cd ${quote(repo)} && exec ${quote(node)} --import tsx v2/meter/upload.ts receive ${quote(hub)} ${quote(batch.installation)}`;
      const stdout = execFileSync('ssh', [
        '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', host, command,
      ], {
        input: JSON.stringify(batch), encoding: 'utf8', stdio: 'pipe',
        timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
      });
      const ack = JSON.parse(stdout);
      // The receiver commits whole batches and returns IDs in input order.
      if (JSON.stringify(ack.acceptedUsageKeys) !== JSON.stringify(batch.usage.map(row => row.dedupKey))
        || JSON.stringify(ack.acceptedEventIds) !== JSON.stringify(batch.events.map(row => row.sourceEventId))) {
        throw Error('Incomplete acknowledgement');
      }
      return ack;
    },
  };
}

async function drain(journal: LocalMeterJournal, transport: MeterUploadTransport) {
  const totals = { uploadedUsage: 0, uploadedEvents: 0, batches: 0 };
  for (;;) {
    const result = await journal.uploadPending(transport, { batchSize: 256 });
    totals.uploadedUsage += result.uploadedUsage;
    totals.uploadedEvents += result.uploadedEvents;
    if (result.ackId) totals.batches++;
    if (!result.pendingUsage && !result.pendingEvents) return totals;
  }
}

async function run([mode, file, installation, ...target]: string[]) {
  if (!file || file === ':memory:' || !installation) throw Error('Missing file or installation');
  if (mode === 'receive' && !target.length) {
    const batch: MeterUploadBatch = JSON.parse(readFileSync(0, 'utf8'));
    if (batch.installation !== installation) throw Error('Wrong worker');
    const hub = HubMeterStore.open(file);
    try {
      return hub.ingest(batch);
    } finally {
      hub.close();
    }
  }
  if (!statSync(file).isFile()) throw Error('Expected existing journal');
  const journal = LocalMeterJournal.open(file, installation);
  try {
    if (mode === 'ssh' && (target.length === 3 || target.length === 4)) {
      return await drain(journal, sshTransport(target));
    }
    if (mode !== 'local' || target.length !== 1 || !target[0] || target[0] === ':memory:') {
      throw Error('Invalid destination');
    }
    const hub = HubMeterStore.open(target[0]);
    try {
      return await drain(journal, createInProcessTransport(hub));
    } finally {
      hub.close();
    }
  } finally {
    journal.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).then(result => console.log(JSON.stringify(result))).catch(() => {
    console.error('Meter upload failed. Check paths, installation and connection. Retry with the same hub.');
    process.exitCode = 1;
  });
}
