import { parseArgs } from 'node:util'
import type { Invoke, Request, Response } from './types.js'

export const usage = `Usage: node --import tsx v2/continuation/main.ts --db FILE --task ID COMMAND

  index
  adaptive
  section KEY --token TOKEN
  full --token TOKEN
  history --token TOKEN
  edit --token TOKEN     (JSON object on stdin)
  preview --token TOKEN  (JSON object on stdin)
  compact --token TOKEN  (JSON object on stdin)

Requires an explicit --db fixture path (no default store) and --task ID.`

function nonEmpty(value: string | undefined, label: string): string {
  if (!value || !value.trim()) throw new Error(`Expected a non-empty ${label}`)
  return value
}

function parseInput(raw: string, action: string): Record<string, unknown> {
  if (!raw.trim()) throw new Error(`Expected a JSON object on stdin for ${action}`)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`Invalid JSON on stdin for ${action}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object on stdin for ${action}`)
  }
  return parsed as Record<string, unknown>
}

export function runCli(args: string[], stdin: () => string, open: (file: string) => Invoke): Response {
  const { positionals, values, tokens } = parseArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: {
      db: { type: 'string' },
      task: { type: 'string' },
      token: { type: 'string' },
    },
  })

  const seen = new Set<string>()
  for (const token of tokens) {
    if (token.kind !== 'option') continue
    if (seen.has(token.name)) throw new Error(`Duplicate --${token.name}`)
    seen.add(token.name)
  }

  const [action, key] = positionals
  if (!action) throw new Error(usage)

  let request: Request
  switch (action) {
    case 'index':
    case 'adaptive':
      if (positionals.length !== 1) throw new Error(usage)
      if (seen.has('token')) throw new Error(`Unexpected --token for ${action}`)
      request = { action, task: '' }
      break
    case 'section':
      if (positionals.length !== 2) throw new Error(usage)
      request = { action, task: '', key: nonEmpty(key, 'KEY'), token: '' }
      break
    case 'full':
    case 'history':
    case 'edit':
    case 'preview':
    case 'compact':
      if (positionals.length !== 1) throw new Error(usage)
      request = { action, task: '', token: '' }
      break
    default:
      throw new Error(usage)
  }

  if (!seen.has('db')) throw new Error('Missing required --db FILE (no default store)')
  if (!seen.has('task')) throw new Error('Missing required --task ID')
  const file = nonEmpty(values.db, '--db')
  request.task = nonEmpty(values.task, '--task')

  if ('token' in request) {
    if (!seen.has('token')) throw new Error(`Missing required --token for ${action}`)
    request.token = nonEmpty(values.token, '--token')
  }

  if (action === 'edit' || action === 'preview' || action === 'compact') {
    request.input = parseInput(stdin(), action)
  }

  return open(file)(request)
}
