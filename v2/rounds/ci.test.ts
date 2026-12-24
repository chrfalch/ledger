import assert from 'node:assert/strict';
import test from 'node:test';
import { ciSafety, type ChangedFile } from './ci.js';

const file = (path: string, extra: Partial<ChangedFile> = {}): ChangedFile => ({ path, change: 'MODIFIED', lines: 3, ...extra });
const safe = (...files: ChangedFile[]) => ciSafety(files, files.length).safe;

test('source, tests and documentation may run CI on one yes', () => {
  for (const path of ['src/water/can.ts', 'packages/tap/ios/Tap.swift', 'packages/tap/android/src/main/java/garden/Tap.kt', 'packages/tap/src/__tests__/Tap.test.tsx',
    'packages/tap/build/Tap.js', 'packages/tap/build/Tap.js.map', 'packages/tap/build/Tap.d.ts', 'docs/pages/tap.mdx', 'README.md', 'CHANGELOG.md', '.changeset/warm-tap.md',
    'src/profile.ts', 'src/installation.ts', 'src/config.ts', 'src/hooks/useWater.ts', 'cpp/Tap.cpp'])
    assert.equal(safe(file(path)), true, path);
  assert.equal(safe(file('src/a.ts', { change: 'ADDED' }), file('src/b.ts', { change: 'DELETED' })), true);
});

test('anything that can change CI, a build or dependencies needs its own yes', () => {
  for (const path of [
    '.github/workflows/test.yml', '.github/actions/setup/index.js', '.circleci/config.yml', '.husky/pre-commit', '.npmrc', '.yarn/releases/yarn.js', '.changeset/config.json', '.changeset/x/a.md',
    'scripts/test.ts', 'packages/tap/scripts/build.js', 'bin/run.js', 'tools/src/check.ts', 'Scripts/Test.ts', 'patches/tap.md',
    'package.json', 'packages/tap/package.json', 'yarn.lock', 'pnpm-lock.yaml', 'package-lock.json', 'bun.lockb', 'Gemfile', 'Gemfile.lock', 'Podfile', 'Podfile.lock', 'requirements.txt',
    'packages/tap/ios/Tap.podspec', 'Package.swift', 'Package.resolved', 'android/build.gradle', 'android/build.gradle.kts', 'android/gradle.properties', 'android/gradle/wrapper/gradle-wrapper.properties',
    'CMakeLists.txt', 'cmake/tap.cmake', 'Makefile', 'Dockerfile', 'tsconfig.json', 'metro.config.js', 'babel.config.js', 'jest.config.ts', 'app.config.ts', 'jest-preset.js', 'babel.js', 'gulpfile.js',
    'packages/tap/expo-module.config.json', 'postinstall.js', 'install.js', 'jest.setup.ts', 'setup-jest.ts', 'setupTests.ts',
    'a.sh', 'a.py', 'a.rb', 'a.mjs', 'a.cjs', 'a.kts', 'a.png', 'a.jar', 'a.so', 'a.wasm', 'libs/tap.aar', 'LICENSE', 'src/water', 'project.pbxproj', 'AndroidManifest.xml',
    'src/../.github/a.ts', 'src\\a.ts', 'src/a\u202e.ts', 'src//a.ts'])
    assert.equal(safe(file('src/ok.ts'), file(path)), false, path);
});

test('it fails closed when the list or a file cannot be judged', () => {
  assert.equal(ciSafety(undefined, 3).safe, false);
  assert.equal(ciSafety([], 0).safe, false);
  const short = ciSafety([file('src/a.ts')], 101);
  assert.deepEqual(short, { safe: false, why: 'Ledger could only read 1 of 101 changed files', files: [] });
  assert.equal(safe(file('src/a.ts', { change: 'RENAMED' })), false, 'the old path is unknown');
  assert.equal(safe(file('src/a.ts', { change: undefined })), false);
  assert.equal(safe(file('src/a.ts', { lines: 0 })), false, 'a binary, a link or a mode');
  const many = ciSafety(Array.from({ length: 12 }, (_, i) => file('scripts/' + i + '.ts')), 12);
  assert.ok(!many.safe && many.files.length === 10 && many.more === 2);
});
