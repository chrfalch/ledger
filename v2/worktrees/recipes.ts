// These commands execute trusted project code (including wrappers and plugins).
// The caller owns the worktree lock and supplies a verified private output directory.
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { constants, copyFileSync, readdirSync, renameSync, existsSync, lstatSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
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
  // React Native settings write the manifest before project evaluation.
  // Its reader follows rootProject.layout.buildDirectory. Keep them aligned.
  if (p == p.rootProject && new File(p.projectDir, 'build/generated/autolinking/autolinking.json').isFile()) return
  // Expo validates that generated inline Kotlin sources live under android/.
  def root = new File(System.getenv('LEDGER_BUILD_OUTPUT'), 'android/build')
  if (p.gradle.parent != null) {
    def key = UUID.nameUUIDFromBytes(p.rootDir.canonicalPath.getBytes('UTF-8'))
    root = new File(root, 'included-' + key)
  }
  p.layout.buildDirectory.set(new File(root, p.path.substring(1).replace(':', '/')))
}
`
      if (!existsSync(init)) writeFileSync(init, script, { flag: 'wx' })
      else if (!lstatSync(init).isFile() || readFileSync(init, 'utf8') !== script) throw Error('Changed Gradle init script')
      Object.assign(env, { LEDGER_BUILD_OUTPUT: output })
      // A forced common project cache mixes task histories across composite
      // builds. Let each included build use its own checkout-local .gradle.
      const settings = ['settings.gradle', 'settings.gradle.kts'].map(file => join(cwd, file))
      const composite = settings.some(file => existsSync(file) && /includeBuild|expo-autolinking/.test(readFileSync(file, 'utf8')))
      try {
        run('./gradlew', '--no-daemon', '-Pandroid.builder.sdkDownload=false',
          ...(composite ? [] : ['--project-cache-dir', join(output, 'project-cache')]),
          '--init-script', init, first ?? 'build')
      } finally {
        detachNativeOutputs(output)
      }
      return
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

// Android Gradle Plugin hard-links native intermediates to cached libraries.
// Give only these generated entries private inodes before receipt inspection.
// Never follow symlinks or relax reclaim's hard-link rejection.
export function detachNativeOutputs(output: string) {
  function visit(path: string, relative: string) {
    const info = lstatSync(path)
    if (info.isDirectory()) {
      for (const name of readdirSync(path)) visit(join(path, name), relative + '/' + name)
    } else if (info.isFile() && info.nlink > 1 &&
        /^\/android\/build\/.+\/intermediates\/cxx\/.+\/obj\/[^/]+\/[^/]+\.so$/.test(relative)) {
      const temp = path + '.' + randomUUID()
      copyFileSync(path, temp, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
      renameSync(temp, path)
    }
  }
  visit(output, '')
}
