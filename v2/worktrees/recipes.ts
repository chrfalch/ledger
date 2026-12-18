// These commands execute trusted project code (including wrappers and plugins).
// The caller owns the worktree lock and supplies a verified private output directory.
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function runRecipe(cwd: string, output: string, tool: string, args: string[]): void {
  const temp = join(output, 'tmp')
  const env = { ...process.env, PWD: cwd, TMPDIR: temp, TEMP: temp, TMP: temp }
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) Reflect.deleteProperty(env, key)
  function run(command: string, ...argv: string[]) {
    mkdirSync(temp, { recursive: true, mode: 0o700 })
    if (!lstatSync(temp).isDirectory()) throw Error('Unsafe temporary directory')
    const result = spawnSync(command, argv, { cwd, env, stdio: 'inherit' })
    if (result.error) throw result.error
    if (result.status !== 0) throw Error(`${command} failed (${result.signal ?? result.status})`)
  }

  function validate(...patterns: RegExp[]) {
    if (args.some((arg, i) => !patterns[i]?.test(arg))) throw Error(`invalid arguments for ${tool}`)
  }

  const [first, destination, configuration] = args
  switch (tool) {
    case 'xcode': {
      const name = /^[\w][\w .()+-]*$/
      validate(name, /^platform=[\w .,+()=-]+$/, name)
      if (!first) throw Error('xcode requires a scheme')
      return run('xcodebuild', '-scheme', first,
        ...(destination ? ['-destination', destination] : []),
        ...(configuration ? ['-configuration', configuration] : []),
        // Even with TMPDIR set, Xcode otherwise writes failure diagnostics
        // to the user's system temp folder. Each bundle needs a new path.
        '-derivedDataPath', output, '-resultBundlePath', join(output, randomUUID() + '.xcresult'), 'build')
    }
    case 'swiftpm':
      validate(/^(debug|release)$/)
      return run('swift', 'build', '--scratch-path', output, '--configuration', first ?? 'debug')
    case 'gradle': {
      validate(/^:?[\w][\w.-]*(?::[\w][\w.-]*)*$/)
      const init = join(output, 'output.gradle')
      const script = `gradle.beforeProject { p ->
  def root = new File(System.getenv('LEDGER_BUILD_OUTPUT'), 'build')
  p.layout.buildDirectory.set(new File(root, p.path.substring(1).replace(':', '/')))
}
`
      if (!existsSync(init)) writeFileSync(init, script, { flag: 'wx' })
      else if (!lstatSync(init).isFile() || readFileSync(init, 'utf8') !== script) throw Error('Changed Gradle init script')
      Object.assign(env, { LEDGER_BUILD_OUTPUT: output })
      return run('./gradlew', '--no-daemon', '--project-cache-dir', join(output, 'project-cache'),
        '--init-script', init, first ?? 'build')
    }
    case 'cmake':
      validate(/^[\w][\w.+-]*$/)
      run('cmake', '-S', '.', '-B', output)
      return run('cmake', '--build', output, ...(first ? ['--target', first] : []))
    case 'tsc': {
      validate()
      const local = join(cwd, 'node_modules', '.bin', 'tsc')
      return run(existsSync(local) ? local : 'tsc', '--project', 'tsconfig.json',
        '--outDir', join(output, 'dist'), '--incremental', '--tsBuildInfoFile', join(output, 'tsconfig.tsbuildinfo'))
    }
    default:
      throw Error(`unknown build recipe: ${tool}`)
  }
}
