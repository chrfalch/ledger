import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { assertDisposable, inventoryV1Fixture, type InventoryInput } from './inventory.js';

// The operator has already reconciled Git and frozen every writer. Build a
// separate candidate so a conflict can never overwrite a replica's only copy.
export function reconcileLocalFiles(input: InventoryInput) {
  const root = assertDisposable(input.fixtureRoot, input.fixtureRoot, 'root');
  const before = inventoryV1Fixture(input);
  if (!before.replicas.length || before.replicas.some(r =>
    r.reasons.some(reason => reason !== 'unique-aliases' && reason !== 'unique-evidence'))) {
    throw Error('Reconcile and freeze all Git replicas first');
  }
  const store = assertDisposable(root, input.storeRoot, 'store');
  if (!input.replicas.some(r => r.path && assertDisposable(root, r.path, 'clone') === store))
    throw Error('Include the source checkout in the replica inventory');
  const tip = before.replicas[0].head!;
  const aliases = new Map(Object.entries(before.aliases));
  const files = new Map<string, { source: string; digest: string }>();
  function include(dir: string, entries: Record<string, string>) {
    for (const [name, digest] of Object.entries(entries)) {
      const prior = files.get(name);
      if (prior && prior.digest !== digest) throw Error('Conflicting evidence path');
      files.set(name, { source: join(dir, name), digest });
    }
  }
  include(input.evidenceDir ?? join(input.storeRoot, 'evidence'), before.evidenceDigests);
  for (const replica of before.replicas) {
    for (const [key, target] of Object.entries(replica.uniqueAliases)) {
      if (aliases.has(key) && aliases.get(key) !== target) throw Error('Conflicting repository alias');
      aliases.set(key, target);
    }
    const spec = input.replicas.find(r => r.id === replica.id)!;
    if (spec.evidenceDir) include(spec.evidenceDir, replica.uniqueEvidence);
  }
  for (const key of aliases.keys()) {
    const seen = new Set<string>();
    for (let k = key; aliases.has(k); k = aliases.get(k)!) {
      if (seen.has(k)) throw Error('Repository alias cycle');
      seen.add(k);
    }
  }
  const stage = mkdtempSync(join(root, 'reconciled-'));
  try {
    const aliasesFile = join(stage, 'aliases.json'), evidenceDir = join(stage, 'evidence');
    mkdirSync(evidenceDir);
    writeFileSync(aliasesFile, JSON.stringify(Object.fromEntries(aliases)), { flag: 'wx' });
    for (const [name, { source, digest }] of files) {
      const bytes = readFileSync(assertDisposable(root, source, 'evidence'));
      if (createHash('sha256').update(bytes).digest('hex') !== digest) throw Error('Evidence changed');
      const destination = join(evidenceDir, name);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, bytes, { flag: 'wx' });
    }
    const inventory = inventoryV1Fixture({ ...input, aliasesFile, evidenceDir, frozenRemoteTip: tip });
    if (inventory.activationBlocked) throw Error('Reconciled inventory still blocked');
    return { aliasesFile, evidenceDir, inventory };
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}
