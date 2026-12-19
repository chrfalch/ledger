// E11 inventory for stock React Native HelloWorld at 94aee19ac970.
// Presence alone cannot verify artifact provenance, signatures or build success.
// node --import tsx v2/worktrees/preflight.ts CHECKOUT [CI_STAGING_ROOT]
import { readFileSync, realpathSync, statfsSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

type Inputs = { checkout: string; staging: string; sdk?: string; developer?: string; cmakeDir?: string }

function present(path: string) {
  try {
    const stat = statSync(path)
    return stat.isFile() && stat.size > 0
  } catch { return false }
}

function read(path: string) {
  try {
    if (present(path) && statSync(path).size <= 1024 * 1024) return readFileSync(path, 'utf8').trim()
  } catch { /* Unreadable metadata counts as a gap. */ }
  return ''
}

function metadata(path: string) {
  try { return JSON.parse(read(path)) } catch { return undefined }
}

function stagedFramework(slot: string, path: unknown) {
  if (typeof path !== 'string' || !path.endsWith('.xcframework')) return false
  try {
    const info = realpathSync(resolve(slot, path, 'Info.plist'))
    return info.startsWith(realpathSync(slot) + sep) && present(info)
  } catch { return false }
}

export function inspectHelloWorld({ checkout, staging, sdk, developer, cmakeDir }: Inputs) {
  const common: string[] = [], android: string[] = [], ios: string[] = [], swiftpm: string[] = [], pods: string[] = []
  const app = join(checkout, 'private/helloworld')
  const rn = join(checkout, 'packages/react-native')
  const expected = metadata(join(rn, 'package.json'))?.dependencies?.['hermes-compiler']
  const installed = metadata(join(checkout, 'node_modules/hermes-compiler/package.json'))?.version
  if (typeof expected !== 'string' || !expected || expected === '0.0.0' || installed !== expected)
    common.push('Matching pinned hermes-compiler')
  const gradle = read(join(app, 'android/build.gradle'))
  if (!present(join(app, 'android/gradlew'))) android.push('HelloWorld Gradle wrapper')
  const api = /\bcompileSdkVersion\s*=\s*(\d+)/.exec(gradle)?.[1]
  const tools = /\bbuildToolsVersion\s*=\s*"(\d+(?:\.\d+)*)"/.exec(gradle)?.[1]
  const ndk = /\bndkVersion\s*=\s*"(\d+(?:\.\d+)*)"/.exec(gradle)?.[1]
  if (!sdk || !api || ![api, api + '.0'].some(n => present(join(sdk, 'platforms/android-' + n, 'android.jar'))))
    android.push('Android SDK platform ' + (api ?? 'unknown'))
  if (!sdk || !tools || !present(join(sdk, 'build-tools', tools, 'aapt2')))
    android.push('Android build tools ' + (tools ?? 'unknown'))
  if (!sdk || !ndk || !present(join(sdk, 'ndk', ndk, 'source.properties')))
    android.push('Android NDK ' + (ndk ?? 'unknown'))
  // Android Gradle Plugin selected this version for the pinned stock HelloWorld app.
  if (!(sdk && present(join(sdk, 'cmake/3.22.1/bin/cmake'))) &&
      !(cmakeDir && present(join(cmakeDir, 'bin/cmake'))))
    android.push('CMake 3.22.1 in SDK or explicit CMAKE_DIR')
  const pack = read(join(checkout, 'build/react-native-package-version'))
  if (!/^react-native-[\w.+-]+\.tgz$/.test(pack) || !present(join(checkout, 'build', pack)))
    android.push('Packaged React Native tarball and build/react-native-package-version')
  // CI stamps the packaged ReactAndroid version separately from the source tree.
  const installedRn = join(app, 'node_modules/react-native')
  const androidRn = present(join(installedRn, 'package.json')) ? installedRn : rn
  const version = /^VERSION_NAME=([\w.+-]+)$/m.exec(read(join(androidRn, 'ReactAndroid/gradle.properties')))?.[1]
  if (!version || !/^\d/.test(version) || !present(join(staging, 'maven-local/com/facebook/react/react-android',
    version, 'react-android-' + version + '.pom'))) android.push('Local Maven react-android ' + (version ?? 'unknown'))

  if (!present(join(app, 'ios/HelloWorld.xcodeproj/project.pbxproj'))) ios.push('HelloWorld Xcode project')
  if (!developer || !present(join(developer, 'Platforms/iPhoneSimulator.platform/Developer/SDKs/iPhoneSimulator.sdk/SDKSettings.plist')))
    ios.push('Xcode simulator SDK under DEVELOPER_DIR')
  for (const flavor of ['debug', 'release']) {
    const slot = resolve(staging, 'spm-artifacts', flavor)
    const index = metadata(join(slot, 'artifacts.json'))
    for (const target of ['React', 'ReactNativeDependencies', 'hermes-engine']) {
      const path = index?.[target]?.xcframeworkPath
      if (!stagedFramework(slot, path)) swiftpm.push(flavor + ' ' + target + ' XCFramework')
    }
  }
  for (const archive of ['third-party/ReactNativeDependenciesDebug', 'ReactCore/ReactCoreDebug']) {
    if (!present(join(staging, archive + '.xcframework.tar.gz'))) pods.push(archive + '.xcframework.tar.gz')
  }
  const { bavail, bsize } = statfsSync(checkout)
  return {
    availableBytes: bavail * bsize,
    missing: {
      android: [...common, ...android],
      iosSwiftPM: [...common, ...ios, ...swiftpm],
      iosPodsDebug: [...common, ...ios, ...pods],
    },
    buildVerified: false,
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [checkout, staging = '/tmp', ...extra] = process.argv.slice(2)
  if (!checkout || extra.length) throw Error('Expected CHECKOUT [CI_STAGING_ROOT]')
  const report = inspectHelloWorld({ checkout, staging, sdk: process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT,
    cmakeDir: process.env.CMAKE_DIR, developer: process.env.DEVELOPER_DIR })
  console.log(JSON.stringify(report, null, 2))
}
