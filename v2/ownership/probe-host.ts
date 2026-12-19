// One scratch directory per test. This is a fixed process probe, never a
// general command runner. The parent invokes it explicitly outside Ledger.
import { spawnSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { checkAssignment, expected, program, sha, type Assignment } from './probe.js';

process.umask(0o077);
const target = { host: hostname(), cwd: process.cwd(), node: process.execPath, version: process.version };
const action = process.argv[2];
if (action === 'init') {
  const address = JSON.parse(readFileSync(0, 'utf8'));
  writeFileSync('address.json', JSON.stringify(address), { flag: 'wx' });
  const keys = generateKeyPairSync('ed25519');
  const observer = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  writeFileSync('observer.pem', keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx' });
  const db = new DatabaseSync('probe.sqlite');
  db.exec('CREATE TABLE attempt(id INTEGER PRIMARY KEY CHECK(id = 1), digest TEXT, proof TEXT) STRICT');
  db.close();
  console.log(JSON.stringify({ ...target, observer }));
} else if (action === 'read' || action === 'attempt' || action === 'interrupt') {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const a: Assignment = action === 'read' ? input : input.assignment;
  const digest = sha(expected(a));
  const db = new DatabaseSync('probe.sqlite', { readOnly: action === 'read' });
  if (action !== 'read') {
    const privateKey = readFileSync('observer.pem');
    const address = JSON.parse(readFileSync('address.json', 'utf8'));
    const observer = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64');
    if (a.observer !== observer || a.host !== target.host || a.cwd !== target.cwd || a.node !== target.node ||
        a.version !== target.version || !/^op-[a-z0-9-]{1,64}$/.test(a.operation)) throw Error('Wrong target');
    db.exec('PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
    checkAssignment(address, a, input.original, input.receipt);
    // A crash anywhere after this commit leaves a hold. Never spawn on replay.
    const inserted = db.prepare('INSERT OR IGNORE INTO attempt VALUES(1,?,NULL)').run(digest);
    if (!db.prepare('SELECT 1 FROM attempt WHERE digest=?').get(digest)) throw Error('Conflicting assignment');
    db.exec('COMMIT');
    if (action === 'interrupt') process.exit(73);
    if (inserted.changes === 1) {
      const child = spawnSync(target.node, ['--permission', '-e', program, a.operation],
        { env: {}, cwd: target.cwd, timeout: 5000, encoding: 'utf8' });
      if (child.status === 0 && !child.error && child.stdout === a.operation && !child.stderr) {
        const body = expected(a);
        const signature = sign(null, Buffer.from(body), privateKey).toString('base64');
        db.prepare('UPDATE attempt SET proof=? WHERE id=1').run(JSON.stringify({ body, signature }));
      }
    }
    console.log(JSON.stringify({ inserted: inserted.changes === 1 }));
  } else {
    const row = db.prepare('SELECT digest,proof FROM attempt WHERE id=1').get();
    const state = !row ? 'absent' : row.digest !== digest ? 'conflict' : row.proof ? 'recorded' : 'held';
    console.log(JSON.stringify({ state, proof: state === 'recorded' ? JSON.parse(String(row!.proof)) : undefined }));
  }
  db.close();
} else throw Error('Expected init, attempt or read');
