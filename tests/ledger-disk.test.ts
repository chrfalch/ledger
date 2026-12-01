import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as disk from '../tools/ledger/disk.js';
import { diskWarnBytes, diskWarning, freeBytes } from '../tools/ledger/disk.js';

const GB = 1e9;

const COMMANDS = ['ledger worktrees shed <name>', 'ledger worktrees prune --all', '/ledger:retire <slug>'];

test('no warning while the free space is at or above the threshold', () => {
  assert.equal(diskWarning({ freeBytes: 20 * GB, thresholdBytes: 20 * GB }), undefined);
  assert.equal(diskWarning({ freeBytes: 500 * GB, thresholdBytes: 20 * GB }), undefined);
});

test('below the threshold, one line gives the free space, the threshold, the commands that free space, and that ledger worktrees lists the worktrees by size', () => {
  const warning = diskWarning({ freeBytes: 12.34 * GB, thresholdBytes: 20 * GB }) ?? assert.fail('no warning');
  assert.doesNotMatch(warning, /\n/);
  assert.match(warning, /^Low disk space: 12\.3 GB free, under the 20 GB warning level\./);
  assert.match(warning, /`ledger worktrees` lists the worktrees by size\./);
  for (const command of COMMANDS) assert.ok(warning.includes(command), `${command} in: ${warning}`);
});

test('the disk module sizes no folder: it has no du helper', () => {
  assert.deepEqual(Object.keys(disk).sort(), ['diskWarnBytes', 'diskWarning', 'freeBytes']);
});

test('the threshold is 20 GB, or LEDGER_DISK_WARN_GB when that is a number of 0 or more', () => {
  assert.equal(diskWarnBytes({}), 20 * GB);
  assert.equal(diskWarnBytes({ LEDGER_DISK_WARN_GB: '50' }), 50 * GB);
  assert.equal(diskWarnBytes({ LEDGER_DISK_WARN_GB: '2.5' }), 2.5 * GB);
  assert.equal(diskWarnBytes({ LEDGER_DISK_WARN_GB: '0' }), 0);
  for (const value of ['', ' ', 'lots', '20GB', '-1', 'Infinity']) assert.equal(diskWarnBytes({ LEDGER_DISK_WARN_GB: value }), 20 * GB, JSON.stringify(value));
});

test('freeBytes gives the free space of the disk that holds a folder, and undefined for a folder that does not exist', () => {
  const free = freeBytes(tmpdir()) ?? assert.fail('no free space');
  assert.ok(free > 0);
  assert.equal(freeBytes(path.join(tmpdir(), 'no-such-folder-for-ledger-disk-test')), undefined);
});
