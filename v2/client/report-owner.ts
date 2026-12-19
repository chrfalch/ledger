// Trusted setup and offline session signing. Neither operation submits a report.
import { createPrivateKey } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { PlanningStore } from '../core/planning.js';
import { bindReports, signReport } from '../core/report-owner.js';

const [verb, addressFile, first, second, third, ...extra] = process.argv.slice(2);
const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
if (extra.length || !third) throw Error('Expected bind ADDRESS PLANNING JOURNAL ROSTER or sign ADDRESS GENERATION KEY REPORT');
const address = json(addressFile);
if (verb === 'bind') {
  PlanningStore.withSnapshot(first, true, db => bindReports(db, address, second, third));
} else if (verb === 'sign') {
  const info = lstatSync(second);
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw Error('Expected private session key');
  const key = createPrivateKey(readFileSync(second));
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Expected Ed25519');
  console.log(JSON.stringify(signReport(address, json(third), Number(first), key)));
} else throw Error('Expected bind or sign');
