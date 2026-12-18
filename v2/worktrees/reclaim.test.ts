import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { receipt, reclaim } from './reclaim.js'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'reclaim-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const output = join(root, 'build')
  const file = join(output, '.cache', 'data')
  const sibling = join(root, 'keep')
  mkdirSync(join(output, '.cache'), { recursive: true })
  writeFileSync(file, Buffer.from([0, 255]))
  writeFileSync(sibling, 'keep')
  return { output, file, sibling }
}

test('approval covers the exact tree including hidden files and empty directories', t => {
  const { output, file, sibling } = fixture(t)
  const before = receipt(output)
  assert.equal(before.bytes, 2)
  assert.match(before.digest, /^[a-f0-9]{64}$/)
  renameSync(file, file + '2')
  assert.throws(() => reclaim(output, before.digest, () => assert.fail()), /changed/)
  renameSync(file + '2', file)
  mkdirSync(join(output, 'empty'))
  const plan = receipt(output)
  assert.notEqual(plan.digest, before.digest)
  assert.throws(() => reclaim(output, plan.digest, () => false), /approval/)
  assert.deepEqual(reclaim(output, plan.digest, digest => digest === plan.digest), plan)
  assert.ok(!existsSync(output))
  assert.equal(readFileSync(sibling, 'utf8'), 'keep')
})

test('content drift or extra ignored files during approval preserve all entries', t => {
  const { output, file } = fixture(t)
  const extra = join(output, '.local')
  for (const path of [file, extra]) {
    assert.throws(() => reclaim(output, receipt(output).digest, () => {
      writeFileSync(path, 'ab')
      return true
    }), /changed/)
    assert.equal(readFileSync(file, 'utf8'), 'ab')
    assert.equal(readFileSync(path, 'utf8'), 'ab')
  }
})

test('hash link text without following a link or removing its target', t => {
  const { output, sibling } = fixture(t)
  const link = join(output, 'link')
  symlinkSync('..', link)
  const first = receipt(output)
  rmSync(link)
  symlinkSync(sibling, link)
  assert.throws(() => reclaim(output, first.digest, () => true), /changed/)
  const second = receipt(output)
  writeFileSync(sibling, 'changed target')
  assert.deepEqual(reclaim(output, second.digest, () => true), second)
  assert.equal(readFileSync(sibling, 'utf8'), 'changed target')
})

test('reject linked roots, hard links and FIFOs', t => {
  const { output, sibling, file } = fixture(t)
  symlinkSync(output, sibling + '.link')
  assert.throws(() => receipt(sibling + '.link'), /unsafe/)
  const other = join(output, 'other')
  for (const add of [() => linkSync(sibling, other),
    () => execFileSync('mkfifo', [other])]) {
    assert.throws(() => reclaim(output, receipt(output).digest, () => {
      add()
      return true
    }), /unsafe/)
    rmSync(other)
    assert.ok(existsSync(file))
    assert.equal(readFileSync(sibling, 'utf8'), 'keep')
  }
})
