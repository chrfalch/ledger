import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { linkSync, lstatSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { detachNativeOutputs, runRecipe } from './recipes.js'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'recipe test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'source')
  const output = join(root, 'output')
  mkdirSync(cwd)
  mkdirSync(output)
  return { cwd, output }
}

test('reject unknown tools and argument substitution before running anything', t => {
  const { cwd, output } = fixture(t)
  for (const [tool, ...args] of [
    ['sh'], ['xcode'], ['xcode', 'App', '-derivedDataPath', 'other'],
    ['swiftpm', '--scratch-path', 'other'], ['gradle', '--init-script'],
    ['gradle', ':app:build', '-p'], ['cmake', '--clean-first'], ['tsc', '--outDir'],
  ]) assert.throws(() => runRecipe(cwd, output, tool, args), /unknown|invalid|requires/)
  assert.deepEqual(readdirSync(output), [])
})

test('xcode and Gradle receive fixed paths and structured arguments', t => {
  const { cwd, output } = fixture(t)
  const path = process.env.PATH
  t.after(() => { process.env.PATH = path })
  process.env.PATH = cwd + ':' + path
  const capture = `#!/bin/sh
printf '%s\\n' "$PWD" "$TMPDIR" "$@" > "$TMPDIR/../args"
`
  writeFileSync(join(cwd, 'xcodebuild'), capture, { mode: 0o700 })
  const destination = 'platform=iOS Simulator,name=iPhone 17'
  runRecipe(cwd, output, 'xcode', ['My App', destination, 'Debug'])
  const argv = () => readFileSync(join(output, 'args'), 'utf8').trim().split('\n')
  const bundle = argv().at(-2)!
  assert.match(bundle.slice(output.length), /^\/[a-f0-9-]{36}\.xcresult$/)
  assert.ok(bundle.startsWith(output))
  assert.deepEqual(argv(), [cwd, join(output, 'tmp'), '-scheme', 'My App', '-destination',
    destination, '-configuration', 'Debug', '-derivedDataPath', output, '-resultBundlePath', bundle, 'build'])
  runRecipe(cwd, output, 'xcode', ['My App', destination, 'Debug'])
  assert.notEqual(argv().at(-2), bundle)
  writeFileSync(join(cwd, 'gradlew'), capture + 'exit 7\n', { mode: 0o700 })
  assert.throws(() => runRecipe(cwd, output, 'gradle', [':app:assembleDebug']), /failed.*7/)
  assert.deepEqual(argv(), [cwd, join(output, 'tmp'), '--no-daemon', '-Pandroid.builder.sdkDownload=false', '--project-cache-dir',
    join(output, 'project-cache'), '--init-script', join(output, 'output.gradle'), ':app:assembleDebug'])
})

test('TypeScript emits JavaScript and incremental state into private output', t => {
  const { cwd, output } = fixture(t)
  mkdirSync(join(cwd, 'node_modules'))
  symlinkSync(realpathSync('node_modules/.bin'), join(cwd, 'node_modules/.bin'))
  writeFileSync(join(cwd, 'tsconfig.json'), '{}')
  writeFileSync(join(cwd, 'main.ts'), 'export const answer: number = 42')
  runRecipe(cwd, output, 'tsc', [])
  assert.ok(existsSync(join(output, 'dist/main.js')))
  assert.ok(existsSync(join(output, 'tsconfig.tsbuildinfo')))
  assert.deepEqual(readdirSync(cwd).sort(), ['main.ts', 'node_modules', 'tsconfig.json'])
})

test('CMake configures and builds a named target out of tree', t => {
  if (spawnSync('cmake', ['--version']).status !== 0) return t.skip('requires CMake')
  const { cwd, output } = fixture(t)
  writeFileSync(join(cwd, 'CMakeLists.txt'), `cmake_minimum_required(VERSION 3.15)
project(Fixture NONE)
add_custom_target(marker COMMAND cmake -E touch built)
`)
  runRecipe(cwd, output, 'cmake', ['marker'])
  assert.ok(existsSync(join(output, 'built')))
  assert.deepEqual(readdirSync(cwd), ['CMakeLists.txt'])
})

test('SwiftPM builds a local executable in the supplied scratch path', t => {
  if (spawnSync('swift', ['--version']).status !== 0) return t.skip('requires Swift')
  const { cwd, output } = fixture(t)
  writeFileSync(join(cwd, 'Package.swift'), `// swift-tools-version: 5.7
import PackageDescription
let package = Package(name: "Fixture", targets: [.executableTarget(name: "Fixture")])
`)
  mkdirSync(join(cwd, 'Sources/Fixture'), { recursive: true })
  writeFileSync(join(cwd, 'Sources/Fixture/main.swift'), 'print(42)')
  runRecipe(cwd, output, 'swiftpm', [])
  assert.ok(existsSync(join(output, 'debug/Fixture')))
  assert.equal(existsSync(join(cwd, '.build')), false)
})

test('Gradle preserves the RN settings manifest and isolates included projects', t => {
  const gradle = process.env.LEDGER_TEST_GRADLE
  if (!gradle) return t.skip('Set LEDGER_TEST_GRADLE to a local Gradle executable')
  const { cwd, output } = fixture(t)
  const home = process.env.GRADLE_USER_HOME
  t.after(() => {
    if (home === undefined) delete process.env.GRADLE_USER_HOME
    else process.env.GRADLE_USER_HOME = home
  })
  process.env.GRADLE_USER_HOME = join(cwd, 'private-gradle')
  symlinkSync(realpathSync(gradle), join(cwd, 'gradlew'))
  mkdirSync(join(cwd, 'app'))
  mkdirSync(join(cwd, 'plugin'))
  writeFileSync(join(cwd, 'settings.gradle'), `
rootProject.name = 'example'
include ':app'
includeBuild 'plugin'
def manifest = file('build/generated/autolinking/autolinking.json')
manifest.parentFile.mkdirs()
manifest.text = '{}'
`)
  writeFileSync(join(cwd, 'plugin/settings.gradle'), "rootProject.name = 'plugin'")
  writeFileSync(join(cwd, 'plugin/build.gradle'), `
tasks.register('marker') {
  def folder = layout.buildDirectory.get().asFile
  doLast { folder.mkdirs(); new File(folder, 'included').text = 'plugin' }
}
`)
  writeFileSync(join(cwd, 'app/build.gradle'), `
assert rootProject.layout.buildDirectory.file('generated/autolinking/autolinking.json').get().asFile.text == '{}'
tasks.register('marker') {
  dependsOn gradle.includedBuild('plugin').task(':marker')
  def folder = layout.buildDirectory.get().asFile
  doLast { folder.mkdirs(); new File(folder, 'built').text = 'app' }
}
`)
  runRecipe(cwd, output, 'gradle', [':app:marker'])
  const root = join(output, 'android/build')
  assert.equal(readFileSync(join(root, 'app/built'), 'utf8'), 'app')
  const included = readdirSync(root).find(name => name.startsWith('included-'))
  assert.ok(included)
  assert.equal(readFileSync(join(root, included, 'included'), 'utf8'), 'plugin')
})

test('privatize only Android native outputs without changing their cache or following links', t => {
  const { cwd, output } = fixture(t)
  const path = join(output, 'android/build/app/intermediates/cxx/Debug/key/obj/arm64-v8a')
  mkdirSync(path, { recursive: true })
  const cache = join(cwd, 'lib.so')
  const generated = join(path, 'lib.so')
  writeFileSync(cache, 'shared')
  linkSync(cache, generated)
  linkSync(cache, join(output, 'unknown'))
  symlinkSync(cwd, join(path, 'external'))
  detachNativeOutputs(output)
  assert.equal(lstatSync(generated).nlink, 1)
  assert.equal(lstatSync(cache).nlink, 2)
  assert.equal(readFileSync(generated, 'utf8'), 'shared')
  writeFileSync(generated, 'private')
  assert.equal(readFileSync(cache, 'utf8'), 'shared')
})
