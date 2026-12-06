import { expect, test } from 'claude-code/testing'

import { LEDGER, world, worktreeOf } from './fake-ledger.test-helper'

const CWD = worktreeOf('epic')
const CORE_HELP = '- `/ledger` — Show the task ledgers.'
const plugins = { plugins: [LEDGER] }

// /ledger:help

test('/ledger:help lists the ledger mod\'s commands first, and no /ledger-t3:fleet', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })

  const { text } = await $.command.run({ command: 'ledger:help' })

  expect(text).toStartWith(`${CORE_HELP}\n`)
  expect(text).not.toContain('/ledger-t3:fleet')
})

test('/ledger:help lists /ledger-t3:status, which only reads', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })

  const { text } = await $.command.run({ command: 'ledger:help' })

  const line = (text ?? '').split('\n').find(each => each.startsWith('- `/ledger-t3:status`'))
  expect(line).toContain('every machine')
  expect(line).toContain('changes nothing')
})

test('/ledger:help says what /ledger:deploy does in T3 Code', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })

  const { text } = await $.command.run({ command: 'ledger:help' })

  const deploy = (text ?? '').split('\n').filter(line => line.includes('/ledger:deploy'))
  expect(deploy.join('\n')).toContain('reloads the open Claude threads')
  expect(deploy.join('\n')).toContain('--machine <name>')
})

test('/ledger:help through the Skill tool answers with the same list, /ledger-t3:status included, as context of its result', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })

  const typed = await $.command.run({ command: 'ledger:help' })
  const answer = await $.tool.call({ tool: 'Skill', skill: 'ledger:help' })

  expect(answer.deny).toBeUndefined()
  expect(answer.context?.join('\n')).toContain('/ledger-t3:status')
  expect(answer.context?.join('\n')).toBe(typed.text)
})

// /ledger:deploy

const DEPLOY_BODY = 'The arguments: `--machine laptop`.\n\n1. Run `ledger deploy --latest --json` with Bash.'

test('/ledger:deploy reloads the open Claude threads in T3 itself, queued behind a running turn, never interrupting one', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })

  const { text } = await $.skill.prompt({ skill: 'ledger:deploy', text: DEPLOY_BODY })

  for (const expected of ['t3_thread_list', 't3_thread_send', '`queue`', 'claudeAgent', 'settled', 'archived', '/reload-plugins']) expect(text).toContain(expected)
  expect(text).not.toMatch(/`(steer|restart|auto)`/)
})

test('/ledger:deploy --machine <name> starts the deploy on another machine linked in T3, before any step deploys here', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })

  const { text } = await $.skill.prompt({ skill: 'ledger:deploy', text: DEPLOY_BODY })

  for (const expected of ['--machine <name>', 't3_environment_links', 't3_project_list', 't3_thread_launch', '`approval-required`']) expect(text).toContain(expected)
  expect(text).toEndWith(DEPLOY_BODY)
  expect(text.indexOf('t3_environment_links')).toBeLessThan(text.indexOf('ledger deploy --latest --json'))
})

test('the markdown of another command stays as it was', plugins, async ($, on) => {
  world(on, {}, { cwd: CWD })

  const { text } = await $.skill.prompt({ skill: 'ledger:worktrees', text: DEPLOY_BODY })

  expect(text).toBe(DEPLOY_BODY)
})
