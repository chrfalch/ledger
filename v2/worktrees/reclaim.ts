import { createHash } from 'node:crypto'
import { closeSync, constants, lstatSync, openSync, readdirSync, readlinkSync, readSync, rmdirSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

// Caller binds the receipt to an owned build directory, guards its parents
// and keeps writers stopped. The digest is reproducible across rebuilds.
function inspect(output: string) {
  if (output !== resolve(output) || output === dirname(output) || !lstatSync(output).isDirectory())
    throw Error('unsafe build output directory')
  const device = lstatSync(dirname(output)).dev
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(128 * 1024)
  const entries: { path: string, directory: boolean }[] = []
  let bytes = 0

  function visit(name: string) {
    const path = join(output, name)
    const stat = lstatSync(path)
    const directory = stat.isDirectory()
    const link = stat.isSymbolicLink()
    if (stat.dev !== device || (!directory && ((!stat.isFile() && !link) || stat.nlink !== 1)))
      throw Error('unsafe build output entry')
    // Framed names and lengths distinguish arbitrary binary data and empty directories.
    if (link) {
      const target = readlinkSync(path, { encoding: 'buffer' })
      hash.update(JSON.stringify([name, 'link', target.length])).update(target)
      bytes += target.length
    } else if (directory) {
      hash.update(JSON.stringify([name, 'directory']))
      const names = readdirSync(path, { encoding: 'buffer' }).map(raw => {
        const child = raw.toString()
        if (!raw.equals(Buffer.from(child))) throw Error('unsafe build output name')
        return child
      })
      for (const child of names.sort()) visit(join(name, child))
    } else {
      hash.update(JSON.stringify([name, 'file', stat.size]))
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        let size = 0
        for (let n; (n = readSync(fd, buffer)) > 0; ) {
          hash.update(buffer.subarray(0, n))
          size += n
        }
        if (size !== stat.size) throw Error('build output changed')
        bytes += size
      } finally {
        closeSync(fd)
      }
    }
    entries.push({ path, directory })
  }

  visit('')
  return { digest: hash.digest('hex'), bytes, entries }
}

export function receipt(output: string) {
  const { digest, bytes } = inspect(output)
  return { digest, bytes }
}

export function reclaim(output: string, expectedDigest: string, approve: (digest: string) => boolean) {
  const { digest, bytes } = receipt(output)
  if (digest !== expectedDigest) throw Error('build output changed')
  if (approve(digest) !== true) throw Error('Operator approval required')
  const after = inspect(output)
  if (after.digest !== digest) throw Error('build output changed')
  // Never recursively remove a directory that could contain additional files.
  for (const { path, directory } of after.entries) {
    if (directory) rmdirSync(path)
    else unlinkSync(path)
  }
  return { digest, bytes }
}
