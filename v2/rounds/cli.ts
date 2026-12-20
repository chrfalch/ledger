import {
  mkdirSync,
  rmdirSync,
  renameSync,
  unlinkSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runRound } from './engine.js';
import { intent, preview, recipe, scopeFor, type Recipe } from './recipe.js';
import { additions } from './preview.js';

const schema = {
  mode: 'disposable fixture only',
  authority: 'none',
  definition: {
    operator: 'demo',
    space: 'trial',
    repo: 'example/app',
    repoId: '123',
    parentId: 'week',
    version: 1,
    workflowVersion: 1,
    since: 1,
    role: 'reviewer',
    context: 'sdk-duty',
    policy: 'confirmed-external',
    enabled: true,
  },
  usage: 'schema | --fixture PRIVATE_DIR COMMAND [JSON via stdin]',
  commands: [
    'preview',
    'save',
    'history',
    'on-call round',
    'resume on-call round',
    'what changed?',
    'page',
    'pause',
    'transfer',
    'offer',
    'dismiss',
    'answer',
    'finish',
    'additions',
  ],
};
function check(ok: unknown, reason = 'Expected a valid round command. See schema.'): asserts ok {
  if (!ok) throw Error(reason);
}
function load(dir: string) {
  const history: Recipe[] = [];
  for (let i = 1; ; i++) {
    const path = join(dir, 'definition-' + i + '.json');
    if (!existsSync(path)) return history;
    const stat = lstatSync(path);
    check(stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077), 'Expected a private definition');
    const next = recipe(JSON.parse(readFileSync(path, 'utf8')));
    preview(history.at(-1), next);
    history.push(next);
  }
}
export function cli(args: string[], input: () => string) {
  if (args.length === 1 && args[0] === 'schema') return schema;
  const [flag, dir, ...words] = args;
  const command = words.join(' ');
  check(flag === '--fixture' && dir && schema.commands.includes(command));
  const stat = lstatSync(dir);
  check(
    stat.isDirectory() && !(stat.mode & 0o077) && stat.uid === process.getuid?.(),
    'Expected own private fixture directory',
  );
  if (command !== 'save' && command !== 'on-call round') return execute(dir, command, input);
  // Serialize definition publication with checkpoint creation. Never steal a stale lock.
  const lock = join(dir, '.definition-lock');
  mkdirSync(lock, { mode: 0o700 });
  try {
    return execute(dir, command, input);
  } finally {
    rmdirSync(lock);
  }
}

function execute(dir: string, command: string, input: () => string) {
  const history = load(dir);
  if (command === 'history') return history;
  const current = history.at(-1);
  const data = intent(command) === 'read' ? {} : JSON.parse(input());
  check(data && typeof data === 'object' && !Array.isArray(data));
  const file = (v: number) => join(dir, 'checkpoint-' + v + '.sqlite');
  if (command === 'preview') return preview(current, recipe(data));
  if (command === 'save') {
    const offer = preview(current, recipe(data.next));
    check(data.confirm === offer.digest, 'Confirm the exact definition preview');
    if (current?.enabled && existsSync(file(current.version))) {
      check(
        !runRound(file(current.version), scopeFor(current), { action: 'read' }).active,
        'Finish the current round first',
      );
    }
    const target = join(dir, 'definition-' + offer.next.version + '.json');
    const temp = target + '.pending';
    writeFileSync(temp, JSON.stringify(offer.next), { flag: 'wx', mode: 0o600 });
    try {
      renameSync(temp, target);
    } catch (error) {
      unlinkSync(temp);
      throw error;
    }
    return offer.next;
  }
  check(current, 'No definition. Preview one explicit scope first.');
  const scope = scopeFor(current);
  const path = file(current.version);
  if (command === 'additions') {
    check(
      Array.isArray(data.known) &&
        data.known.every(
          (p: unknown) => Array.isArray(p) && p.length === 2 && p.every((v) => typeof v === 'string'),
        ),
    );
    const known = new Map<string, string>(data.known);
    check(known.size === data.known.length, 'Conflicting task readback');
    return additions(scope, runRound(path, scope, { action: 'read' }), data.parentRevision, known);
  }
  const action = intent(command);
  return runRound(path, scope, { ...data, action: action === 'unmatched' ? command : action });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(
      JSON.stringify(
        cli(process.argv.slice(2), () => readFileSync(0, 'utf8')),
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(
      error instanceof Error && !(error instanceof SyntaxError) ? error.message : 'Invalid round input',
    );
    process.exitCode = 1;
  }
}
