import { readFileSync } from 'node:fs'
import { runCli } from './cli.js'
import { openContinuation } from './service.js'

try {
  const result = runCli(process.argv.slice(2), () => readFileSync(0, 'utf8'), openContinuation)
  console.log(JSON.stringify(result))
} catch (error) {
  console.error(JSON.stringify({ error: error instanceof Error ? error.message : 'Continuation failed' }))
  process.exitCode = 1
}
