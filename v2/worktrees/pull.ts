import { execFile } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { MAX_PATCH_BYTES, receivePatch } from './receive.js'
import type { Task } from './worker.js'

const execute = promisify(execFile)

// The parent chooses a trusted SSH alias. Never interpolate arbitrary remote paths
// into a shell command or pass partially received output to the Git receiver.
export async function pullPatch(task: Task, host: string, source: string, digest: string, files: string[]) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/.test(host) ||
      !/^\/Users\/Shared\/ledger-[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_-]+\.patch$/.test(source) ||
      !/^[a-f0-9]{64}$/.test(digest) || !files.length) throw Error('Invalid transfer request')

  const { stdout } = await execute('ssh', [
    '-nT', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'ConnectTimeout=10',
    host, '/bin/cat', source,
  ], { encoding: 'buffer', maxBuffer: MAX_PATCH_BYTES, timeout: 30_000, killSignal: 'SIGKILL' })
  return { host, ...await receivePatch(task, digest, files, stdout) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [repo, id, owner, sha, host, source, digest, ...files] = process.argv.slice(2)
  console.log(JSON.stringify(await pullPatch({repo, id, owner, sha}, host, source, digest, files)))
}
