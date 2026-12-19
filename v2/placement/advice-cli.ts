import { lstat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { requirements } from '../core/requirements.js';
import { readFleet } from '../server/fleet.js';
import { advise } from './advice.js';

const usage = 'Usage: node --import tsx v2/placement/advice-cli.ts FLEET.json [repo.OWNER.NAME] [runtime.node26] [tool.xcode or "tool.xcode>=27.3"]';

// Match the canvas decision. Keep all tied winners and never infer an
// available account, reservation or launch permission from a quota reading.
export async function placementAdvice([file, ...labels]: string[], clock = Date.now) {
  if (!file || file.startsWith('-')) throw Error(usage);
  const required = requirements(labels);
  // The canvas treats missing projections as empty. An explicitly supplied
  // CLI file must exist and must not be a pipe, directory or symbolic link.
  if (!(await lstat(file)).isFile()) throw Error('Expected a regular fleet file');
  const { machines } = await readFleet(file);
  const seen = new Set<string>();
  for (const machine of machines) {
    if (seen.has(machine.id)) throw Error('Duplicate fleet machine');
    seen.add(machine.id);
  }
  const evaluatedAt = clock();
  const { picks, reason, rows } = advise(machines, evaluatedAt, required);
  const observations = rows.map((row, index) => ({ ...row, lastSeen: machines[index].lastSeen }));
  const ranked = observations.filter(row => row.load !== undefined)
    .sort((a, b) => a.load - b.load || b.quota - a.quota || a.id.localeCompare(b.id));
  const excluded = observations.filter(row => row.reason !== undefined);
  return { advisoryOnly: true, provider: 'codex', evaluatedAt, required, picks, reason, ranked, excluded };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = await placementAdvice(process.argv.slice(2));
    console.log(JSON.stringify(report));
    if (!report.picks.length) process.exitCode = 2;
  } catch (error) {
    // JSON parser errors can contain fragments of private projection data.
    console.error(error instanceof SyntaxError ? 'Malformed fleet projection' :
      error instanceof Error ? error.message : usage);
    process.exitCode = 1;
  }
}
