import { readFileSync } from 'node:fs'
import { runCli } from './cli.js'
import { openContinuation } from './service.js'
import { recap } from './recap.js'

function readRecap(args: string[]) {
  if (args.length !== 6 || args[1] !== '--db' || !args[2] || args[3] !== '--space')
    throw Error('Usage: recap --db FILE --space SPACE_ID TASK_ID_OR_TEXT')
  return recap(args[2], args[4], args[5])
}

try {
  const args = process.argv.slice(2)
  const result = args[0] === 'recap' ? readRecap(args) : runCli(args, () => readFileSync(0, 'utf8'), openContinuation)
  console.log(JSON.stringify(result))
} catch (error) {
  console.error(JSON.stringify({ error: error instanceof Error ? error.message : 'Continuation failed' }))
  process.exitCode = 1
}
