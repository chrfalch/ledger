import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { inspectHelloWorld } from './preflight.js'

test('missing metadata is reported without creating a workspace or running project scripts', t => {
  const checkout = mkdtempSync(join(tmpdir(), 'empty-checkout-'))
  t.after(() => rmSync(checkout, { recursive: true }))
  const report = inspectHelloWorld({ checkout, staging: checkout })
  for (const gaps of Object.values(report.missing)) assert.ok(gaps.includes('Matching pinned hermes-compiler'))
  assert.ok(report.missing.android.includes('Android SDK platform unknown'))
  assert.equal(report.buildVerified, false)
  assert.deepEqual(readdirSync(checkout), [])
})

test('CI input inventory separates platforms, checks both SwiftPM flavors and rejects stale indexes', t => {
  const root = mkdtempSync(join(tmpdir(), 'ci-inputs-'))
  t.after(() => rmSync(root, { recursive: true }))
  const inspect = () => inspectHelloWorld({ checkout: root, staging: root, sdk: root, developer: root })
  function put(path: string, contents = 'fixture') {
    const file = join(root, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, contents)
  }
  put('packages/react-native/package.json', '{"dependencies":{"hermes-compiler":"1.2.3"}}')
  put('node_modules/hermes-compiler/package.json', '{"version":"1.2.3"}')
  put('private/helloworld/android/gradlew')
  put('private/helloworld/android/build.gradle', 'compileSdkVersion = 37\nbuildToolsVersion = "37.0.0"\nndkVersion = "28.2"')
  put('platforms/android-37.0/android.jar')
  put('build-tools/37.0.0/aapt2')
  put('ndk/28.2/source.properties')
  put('cmake/3.22.1/bin/cmake')
  put('packages/react-native/ReactAndroid/gradle.properties', 'VERSION_NAME=1000.0.0')
  put('maven-local/com/facebook/react/react-android/1000.0.0/react-android-1000.0.0.pom')
  put('build/react-native-package-version', 'react-native-1.tgz')
  put('build/react-native-1.tgz')
  put('private/helloworld/ios/HelloWorld.xcodeproj/project.pbxproj')
  put('Platforms/iPhoneSimulator.platform/Developer/SDKs/iPhoneSimulator.sdk/SDKSettings.plist')
  put('third-party/ReactNativeDependenciesDebug.xcframework.tar.gz')
  put('ReactCore/ReactCoreDebug.xcframework.tar.gz')
  for (const flavor of ['debug', 'release']) {
    const slot = 'spm-artifacts/' + flavor
    const index: Record<string, { xcframeworkPath: string }> = {}
    for (const target of ['React', 'ReactNativeDependencies', 'hermes-engine']) {
      put(slot + '/' + target + '.xcframework/Info.plist')
      index[target] = { xcframeworkPath: join(root, slot, target + '.xcframework') }
    }
    put(slot + '/artifacts.json', JSON.stringify(index))
  }
  assert.deepEqual(inspect().missing, { android: [], iosSwiftPM: [], iosPodsDebug: [] })
  assert.equal(inspect().buildVerified, false)
  put('private/helloworld/node_modules/react-native/package.json', '{}')
  put('private/helloworld/node_modules/react-native/ReactAndroid/gradle.properties', 'VERSION_NAME=1000.0.0-94aee19ac')
  assert.deepEqual(inspect().missing.android, ['Local Maven react-android 1000.0.0-94aee19ac'])
  put('maven-local/com/facebook/react/react-android/1000.0.0-94aee19ac/react-android-1000.0.0-94aee19ac.pom')
  rmSync(join(root, 'cmake/3.22.1/bin/cmake'))
  assert.deepEqual(inspect().missing.android, ['CMake 3.22.1 in SDK or explicit CMAKE_DIR'])
  put('cmake/3.22.1/bin/cmake')
  rmSync(join(root, 'spm-artifacts/release/React.xcframework/Info.plist'))
  put('build/react-native-package-version', '../react-native-1.tgz')
  put('react-native-1.tgz')
  assert.deepEqual(inspect().missing.iosSwiftPM, ['release React XCFramework'])
  assert.equal(inspect().missing.android.length, 1)
  assert.deepEqual(inspect().missing.iosPodsDebug, [])
  put('node_modules/hermes-compiler/package.json', '{"version":"1.2.2"}')
  for (const gaps of Object.values(inspect().missing)) assert.ok(gaps.includes('Matching pinned hermes-compiler'))
})
