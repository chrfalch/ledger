import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parseReference } from '../follow/reference.js';
import { rules } from './rules.js';

type Snapshot = { version: number; values: Record<string, string> };
type Input = Record<string, unknown>;
const empty = (): Snapshot => ({ version: 0, values: {} });
const digest = (body: string) => createHash('sha256').update(body).digest('hex');

function check(condition: unknown, message = 'Invalid preference arguments'): asserts condition {
  if (!condition) throw Error(message);
}

function open(file: string) {
  try {
    closeSync(openSync(file, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(file);
  check(stat.isFile() && !(stat.mode & 0o077), 'Expected a private preference store');
  return new DatabaseSync(file);
}

function instruction(key: string, value: unknown) {
  check(
    Object.hasOwn(rules, key) && typeof value === 'string' && Object.hasOwn(rules[key], value),
    'Unsupported preference',
  );
  return rules[key][value];
}

function guidanceText(_key: string, value: unknown) {
  check(
    typeof value === 'string' &&
      value.length &&
      value.trim() === value &&
      Buffer.byteLength(value) <= 1200 &&
      !/[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\p{Bidi_Control}\p{Cs}]/u.test(value),
    'Invalid guidance text',
  );
  return value;
}

function diff(current: Snapshot, proposed: Snapshot, inherited: Snapshot, render: typeof instruction) {
  const keys = new Set([...Object.keys(current.values), ...Object.keys(proposed.values)]);
  return [...keys]
    .sort()
    .filter((k) => current.values[k] !== proposed.values[k])
    .map((key) => ({
      key,
      before: Object.hasOwn(current.values, key) ? render(key, current.values[key]) : null,
      after: Object.hasOwn(proposed.values, key) ? render(key, proposed.values[key]) : null,
      inherited: Object.hasOwn(inherited.values, key) ? render(key, inherited.values[key]) : null,
    }));
}

function request(db: DatabaseSync, operator: string, repositories: string[], input: Input) {
  const { action, repo, key, value, version, answer, ticket } = input;
  const guidance = input.guidance === true;
  const scopeFields = guidance ? ['guidance', 'role', 'context'] : [];
  const only = (...fields: string[]) =>
    check(Object.keys(input).every((k) => ['action', 'repo', ...scopeFields, ...fields].includes(k)));
  let scope = 'global';
  if (Object.hasOwn(input, 'repo')) {
    check(typeof repo === 'string');
    scope = parseReference(repo + '#1').repo;
    check(
      scope === repo.toLowerCase() && repositories.some((r) => r.toLowerCase() === scope),
      'Expected a registered repository',
    );
  }
  const latest = (name: string): Snapshot => {
    const row = db
      .prepare(
        'SELECT body FROM preference_versions WHERE operator=? AND scope=? ORDER BY version DESC LIMIT 1',
      )
      .get(operator, name);
    return row ? JSON.parse(String(row.body)) : empty();
  };
  // Keep guidance out of the closed provider-install vocabulary, including
  // its history, tickets and rollback targets. Every ancestor pins a version.
  const globalScope = guidance ? 'guidance:global' : 'global';
  if (guidance) scope = 'guidance:' + scope;
  const inherited = scope === globalScope ? empty() : latest(globalScope);
  let repoVersion: number | undefined;
  if (guidance && (Object.hasOwn(input, 'role') || Object.hasOwn(input, 'context'))) {
    const { role, context } = input;
    const name = /^[a-zA-Z0-9_-]{1,64}$/;
    check(
      scope !== globalScope &&
        typeof role === 'string' &&
        name.test(role) &&
        typeof context === 'string' &&
        name.test(context),
      'Expected workflow role and context',
    );
    const parent = latest(scope);
    repoVersion = parent.version;
    inherited.values = { ...inherited.values, ...parent.values };
    scope += ':' + role + ':' + context;
  }
  const current = latest(scope);
  const render = guidance ? guidanceText : instruction;
  const effective = () => ({ ...inherited.values, ...current.values });
  if (guidance && action === 'effective') {
    only();
    return { scope, current, effective: effective(), authority: 'none' as const };
  }
  if (action === 'history') {
    only();
    const history = db
      .prepare('SELECT body FROM preference_versions WHERE operator=? AND scope=? ORDER BY version')
      .all(operator, scope)
      .map((row) => JSON.parse(String(row.body)) as Snapshot);
    if (guidance)
      return {
        scope,
        current,
        history,
        inherited,
        repoVersion,
        effective: effective(),
        authority: 'none' as const,
      };
    return { scope, current, history, inherited };
  }

  // No pending draft is persisted. Bind the ticket to the operator and scope
  // without exposing the operator identifier in the encoded payload.
  const secret = db.prepare('SELECT secret FROM preference_secret WHERE id=1').get()!.secret as Uint8Array;
  const sign = (body: string) =>
    createHmac('sha256', secret)
      .update(JSON.stringify(['preferences-v1', operator, scope, body]))
      .digest('base64url');
  if (action === 'decide') {
    only('ticket', 'answer');
    const invalid = 'Unknown or altered preference ticket';
    check(answer === 'OK' || answer === 'Cancel');
    check(typeof ticket === 'string' && /^[\w-]{1,8192}\.[\w-]{43}$/.test(ticket), invalid);
    const [body, mac] = ticket.split('.');
    check(timingSafeEqual(Buffer.from(mac), Buffer.from(sign(body))), invalid);
    const id = digest(ticket);
    const previous = db.prepare('SELECT answer FROM preference_receipts WHERE digest=?').get(id);
    if (previous) check(previous.answer === answer, 'Decision already recorded');
    else {
      if (answer === 'OK') {
        const {
          proposed,
          globalVersion,
          repoVersion: pinnedRepo,
          changes,
        } = JSON.parse(Buffer.from(body, 'base64url').toString()) as {
          proposed: Snapshot;
          globalVersion: number;
          repoVersion?: number;
          changes: string;
        };
        check(
          proposed.version === current.version + 1 &&
            globalVersion === inherited.version &&
            pinnedRepo === repoVersion &&
            changes === digest(JSON.stringify(diff(current, proposed, inherited, render))),
          'Preferences changed. Request a fresh preview.',
        );
        db.prepare('INSERT INTO preference_versions VALUES(?,?,?,?)').run(
          operator,
          scope,
          proposed.version,
          JSON.stringify(proposed),
        );
      }
      db.prepare('INSERT INTO preference_receipts VALUES(?,?)').run(id, answer);
    }
    return { scope, current: latest(scope), answer, replay: !!previous, authority: 'none' as const };
  }

  let values = { ...current.values };
  if (action === 'rollback') {
    only('version');
    check(
      typeof version === 'number' &&
        Number.isSafeInteger(version) &&
        version >= 0 &&
        version < current.version,
      'Expected an earlier preference version',
    );
    values =
      version === 0
        ? {}
        : JSON.parse(
            String(
              db
                .prepare('SELECT body FROM preference_versions WHERE operator=? AND scope=? AND version=?')
                .get(operator, scope, version)!.body,
            ),
          ).values;
  } else {
    if (guidance) {
      check(
        typeof key === 'string' &&
          /^[a-z][a-z0-9-]{0,47}$/.test(key) &&
          key !== 'constructor' &&
          key !== 'prototype',
        'Invalid guidance key',
      );
    } else check(typeof key === 'string' && Object.hasOwn(rules, key), 'Unsupported preference');
    if (action === 'propose') {
      only('key', 'value');
      check(typeof value === 'string');
      render(key, value);
      values[key] = value;
    } else {
      check(action === 'remove');
      only('key');
      delete values[key];
    }
  }
  // Leave space for the preview metadata and base64 expansion within the
  // existing 8192-character ticket body and the 16 KiB signed request.
  if (guidance) check(Buffer.byteLength(JSON.stringify(values)) <= 5500, 'Guidance scope exceeds 5500 bytes');
  const proposed = { version: current.version + 1, values };
  const changes = diff(current, proposed, inherited, render);
  check(changes.length, 'No preference change');
  const body = Buffer.from(
    JSON.stringify({
      nonce: randomUUID(),
      action,
      version,
      proposed,
      globalVersion: inherited.version,
      repoVersion,
      changes: digest(JSON.stringify(changes)),
    }),
  ).toString('base64url');
  check(body.length <= 8192);
  return { scope, current, proposed, changes, ticket: body + '.' + sign(body), choices: ['OK', 'Cancel'] };
}

// Only the trusted host supplies operator identity and registered repositories.
export function preference(file: string, operator: string, repositories: string[], input: unknown) {
  check(
    typeof operator === 'string' &&
      operator.trim() &&
      operator.length <= 256 &&
      !/[\x00-\x1f]/.test(operator),
  );
  check(input && typeof input === 'object' && !Array.isArray(input));
  const db = open(file);
  try {
    db.exec(`PRAGMA busy_timeout=2000;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS preference_secret(id INTEGER PRIMARY KEY CHECK(id=1), secret BLOB NOT NULL) STRICT;
      INSERT OR IGNORE INTO preference_secret VALUES(1,randomblob(32));
      CREATE TABLE IF NOT EXISTS preference_versions(
        operator TEXT, scope TEXT, version INTEGER, body TEXT NOT NULL, PRIMARY KEY(operator,scope,version)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS preference_receipts(digest TEXT PRIMARY KEY, answer TEXT NOT NULL) STRICT;`);
    const result = request(db, operator, repositories, input as Input);
    db.exec('COMMIT');
    return result;
  } finally {
    db.close();
  }
}
