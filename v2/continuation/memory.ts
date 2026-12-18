import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Request, Response, Section, Snapshot } from './types.js'

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function fields(value: unknown, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !keys.includes(key))) throw Error('Invalid memory fields')
  return value as Record<string, unknown>
}

function required(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || /[\u0000\uD800-\uDFFF]/u.test(value))
    throw Error('Invalid memory text')
  return value.replace(/\r\n?/g, '\n')
}

function identifier(value: unknown) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw Error('Invalid memory ID')
  return value
}

function reference(value: unknown) {
  const ref = fields(value, ['path', 'section', 'revision'])
  const path = required(ref.path)
  const section = required(ref.section)
  const revision = required(ref.revision)
  if (/[\\:#?\u0000-\u001f]/.test(path) || path.split('/').some(part => ['', '.', '..'].includes(part)) ||
      section.includes('\n') || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(revision))
    throw Error('Expected a repository-relative path, section and full revision')
  return { path, section, revision }
}

function edit(value: unknown) {
  const input = fields(value, ['operation', 'actor', 'mode', 'id', 'kind', 'provenance', 'text', 'refs'])
  const { mode, refs = [] } = input
  const kind = required(input.kind)
  const provenance = required(input.provenance)
  if ((mode !== 'add' && mode !== 'replace') ||
      !['decision', 'rationale', 'rejected', 'question', 'reference', 'next'].includes(kind) ||
      !['observation', 'inference', 'operator-decision'].includes(provenance) || !Array.isArray(refs))
    throw Error('Invalid memory edit')
  const entry = { kind, provenance, text: required(input.text), refs: refs.map(reference) }
  return { operation: identifier(input.operation), actor: required(input.actor), mode, id: identifier(input.id), entry }
}

function retirement(value: unknown) {
  if (!Array.isArray(value) || !value.length || new Set(value).size !== value.length)
    throw Error('Expected distinct memory IDs to retire')
  return value.map(identifier)
}

function available(db: DatabaseSync) {
  return db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='memory_entries'").get()
}

function key(task: string, id: string) { return `${task}/memory/${id}` }

export function readMemory(db: DatabaseSync, tasks: string[]): { sections: Section[], revision: string } {
  const sections: Section[] = []
  const hash = createHash('sha256')
  if (available(db)) {
    // SQLite selects the entry from the row with the unique maximum revision.
    const latest = db.prepare(`SELECT id, max(revision) AS revision, entry FROM memory_entries
      WHERE task=? GROUP BY id ORDER BY id`)
    for (const task of tasks) for (const row of latest.all(task)) {
      hash.update(JSON.stringify([task, row]))
      if (row.entry === null) continue
      const entry: ReturnType<typeof edit>['entry'] = JSON.parse(String(row.entry))
      const title = `${entry.kind} (${entry.provenance})`
      const refs = entry.refs.map(ref => `Reference: ${ref.path} @ ${ref.revision} — ${ref.section}`)
      sections.push({ task, key: key(task, String(row.id)), title, text: [entry.text, ...refs].join('\n') })
    }
  }
  return { sections, revision: hash.digest('hex') }
}

function history(db: DatabaseSync, task: string, section?: string) {
  const prefix = key(task, '')
  if (section !== undefined && !section.startsWith(prefix)) throw Error('Invalid memory key')
  const id = section === undefined ? null : identifier(section.slice(prefix.length))
  if (!available(db)) return []
  return db.prepare(`SELECT id, revision, entry, operation, actor, time FROM memory_entries
    JOIN memory_operations USING(operation) WHERE task=? AND (? IS NULL OR id=?) ORDER BY revision`)
    .all(task, id, id).map(row => ({ ...row, entry: row.entry === null ? null : JSON.parse(String(row.entry)) }))
}

// Called inside the planning transaction. A failed size check must roll back
// both the appended versions and the receipt, including first-write DDL.
export function memoryCommand(db: DatabaseSync, request: Request, snapshot: () => Snapshot): Response {
  const { action, task, token, input } = request
  if (!token) throw Error('Memory requires an index token')
  const before = snapshot()
  if (!before.tasks.includes(task)) throw Error('Task unavailable')
  function checkToken() {
    if (token !== before.token) throw Error('Stale token. Refresh the index before continuing.')
  }
  if (action === 'history') {
    checkToken()
    return { token, history: history(db, task, request.key) }
  }
  if (action !== 'edit' && action !== 'preview' && action !== 'compact') throw Error('Invalid memory action')
  function preview(ids: string[]) {
    checkToken()
    const entries = ids.map(id => {
      const section = before.sections.find(s => s.key === key(task, id))
      if (!section) throw Error('Memory entry unavailable')
      return section
    })
    return { token, entries, confirm: digest([task, token, entries]) }
  }
  if (action === 'preview') return preview(retirement(fields(input, ['retire']).retire))

  const change = action === 'edit' ? edit(input) : compact(input)
  const { actor, operation } = change
  const fingerprint = digest([task, token, action, change])
  const prior = available(db) && db.prepare('SELECT fingerprint, receipt FROM memory_operations WHERE operation=?').get(operation)
  if (prior) {
    if (prior.fingerprint !== fingerprint) throw Error('Memory operation ID already used')
    return JSON.parse(String(prior.receipt))
  }
  checkToken()
  if ('retire' in change) {
    if (preview(change.retire).confirm !== change.confirm) throw Error('Compaction confirmation mismatch')
  } else {
    const latest = available(db) && db.prepare(`SELECT entry FROM memory_entries
      WHERE task=? AND id=? ORDER BY revision DESC LIMIT 1`).get(task, change.id)
    if (change.mode === 'add' ? latest : latest?.entry == null) throw Error('Memory ID already used or unavailable')
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_operations (
      operation TEXT PRIMARY KEY, actor TEXT NOT NULL, time TEXT NOT NULL,
      fingerprint TEXT NOT NULL, receipt TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS memory_entries (
      revision INTEGER PRIMARY KEY, task TEXT NOT NULL REFERENCES items(id), id TEXT NOT NULL,
      operation TEXT NOT NULL REFERENCES memory_operations(operation), entry TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS memory_versions ON memory_entries(task, id, revision);
  `)
  db.prepare('INSERT INTO memory_operations(operation, actor, time, fingerprint) VALUES (?,?,?,?)')
    .run(operation, actor, new Date().toISOString(), fingerprint)
  const append = db.prepare('INSERT INTO memory_entries(task, id, operation, entry) VALUES (?,?,?,?)')
  const ids = 'retire' in change ? change.retire : [change.id]
  const entry = 'entry' in change ? JSON.stringify(change.entry) : null
  let revision = 0
  for (const id of ids) revision = Number(append.run(task, id, operation, entry).lastInsertRowid)

  const after = snapshot()
  const { used, limit } = after
  if (used > limit && used >= before.used) {
    const sizes = after.sections.map(s => [s.key, Array.from(`## ${s.title}\n${s.text}\n`.replace(/\r\n?/g, '\n')).length])
    throw Error(`Memory overflow (${used}/${limit}), section sizes ${JSON.stringify(sizes)}`)
  }
  const receipt = { task, operation, token: after.token, revision, used, limit, overflow: used > limit }
  db.prepare('UPDATE memory_operations SET receipt=? WHERE operation=?').run(JSON.stringify(receipt), operation)
  return receipt
}

function compact(value: unknown) {
  const input = fields(value, ['operation', 'actor', 'retire', 'confirm'])
  return { operation: identifier(input.operation), actor: required(input.actor),
    retire: retirement(input.retire), confirm: required(input.confirm) }
}
