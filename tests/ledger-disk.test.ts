import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as disk from '../tools/ledger/disk.js';
import { diskSpace, diskWarnLevel, diskWarning, freeBytes } from '../tools/ledger/disk.js';

const GB = 1e9;

const COMMANDS = ['ledger worktrees shed <name>', 'ledger worktrees prune --all', 'ledger task retire <slug>'];

const SHARE = diskWarnLevel(1000 * GB, {});

test('the warning level is 10% of the disk by default', () => {
  assert.deepEqual(SHARE, { bytes: 100 * GB, ofDisk: true });
  assert.deepEqual(diskWarnLevel(494.4 * GB, {}), { bytes: 49.44 * GB, ofDisk: true });
});

test('LEDGER_DISK_WARN_GB, a number of 0 or more, sets the level in GB and wins over the 10% default', () => {
  assert.deepEqual(diskWarnLevel(1000 * GB, { LEDGER_DISK_WARN_GB: '50' }), { bytes: 50 * GB });
  assert.deepEqual(diskWarnLevel(1000 * GB, { LEDGER_DISK_WARN_GB: '2.5' }), { bytes: 2.5 * GB });
  assert.deepEqual(diskWarnLevel(1000 * GB, { LEDGER_DISK_WARN_GB: '0' }), { bytes: 0 });
});

test('an invalid LEDGER_DISK_WARN_GB falls back to 10% of the disk', () => {
  for (const value of ['', ' ', 'lots', '20GB', '-1', 'Infinity']) assert.deepEqual(diskWarnLevel(1000 * GB, { LEDGER_DISK_WARN_GB: value }), SHARE, JSON.stringify(value));
});

test('no warning while the free space is at or above the level', () => {
  assert.equal(diskWarning({ freeBytes: 100 * GB, level: SHARE }), undefined);
  assert.equal(diskWarning({ freeBytes: 500 * GB, level: SHARE }), undefined);
  assert.equal(diskWarning({ freeBytes: 20 * GB, level: { bytes: 20 * GB } }), undefined);
});

test('below 10% of the disk, one line gives the free space and the level, says it is 10% of the disk, and names the commands that free space', () => {
  const warning = diskWarning({ freeBytes: 99.94 * GB, level: SHARE }) ?? assert.fail('no warning');
  assert.doesNotMatch(warning, /\n/);
  assert.match(warning, /^Low disk space: 99\.9 GB free, under the 100\.0 GB warning level, 10% of the disk\./);
  assert.match(warning, /`ledger worktrees` lists the worktrees by size\./);
  for (const command of COMMANDS) assert.ok(warning.includes(command), `${command} in: ${warning}`);
});

test('below a level LEDGER_DISK_WARN_GB set, the line gives that level in GB, without the share of the disk', () => {
  const warning = diskWarning({ freeBytes: 12.34 * GB, level: { bytes: 20 * GB } }) ?? assert.fail('no warning');
  assert.match(warning, /^Low disk space: 12\.3 GB free, under the 20 GB warning level\./);
  assert.doesNotMatch(warning, /% of the disk/);
});

test('the disk module sizes no folder: it has no du helper', () => {
  assert.deepEqual(Object.keys(disk).sort(), ['diskSpace', 'diskWarnLevel', 'diskWarning', 'freeBytes']);
});

test('diskSpace gives the free and total space of the disk that holds a folder, and undefined for a folder that does not exist', () => {
  const space = diskSpace(tmpdir()) ?? assert.fail('no disk space');
  assert.ok(space.freeBytes > 0);
  assert.ok(space.totalBytes >= space.freeBytes);
  assert.equal(diskSpace(path.join(tmpdir(), 'no-such-folder-for-ledger-disk-test')), undefined);
});

test('freeBytes gives the free space of the disk that holds a folder, and undefined for a folder that does not exist', () => {
  const free = freeBytes(tmpdir()) ?? assert.fail('no free space');
  assert.ok(free > 0);
  assert.equal(freeBytes(path.join(tmpdir(), 'no-such-folder-for-ledger-disk-test')), undefined);
});
