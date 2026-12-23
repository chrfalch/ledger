import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { readContext } from '../continuation/context.js';
import { heif, png } from './image-fixtures.js';
import { inspectImage } from './image-type.js';
import { ImageFiles } from './images.js';
import { PlanningStore } from './planning.js';

const inspect = (bytes: Buffer) => inspectImage((offset, length) => bytes.subarray(offset, offset + length));
const bytes = (text: string, length = text.length) => Buffer.concat([Buffer.from(text, 'latin1'), Buffer.alloc(length - text.length)]);

test('the type and size come from the bytes', () => {
  assert.deepEqual(inspect(png(30, 20)), { type: 'image/png', width: 30, height: 20 });
  assert.deepEqual(inspect(bytes('GIF89a\x05\x00\x07\x00')), { type: 'image/gif', width: 5, height: 7 });
  assert.deepEqual(inspect(bytes('RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0\x1f\x03\0\x57\x02\0', 40)), { type: 'image/webp', width: 800, height: 600 });
  assert.deepEqual(inspect(bytes('RIFF\0\0\0\0WEBPVP8 \0\0\0\0\0\0\0\x9d\x01\x2a\x20\x03\x58\x02', 40)), { type: 'image/webp', width: 800, height: 600 });
  assert.deepEqual(inspect(heif('avif')), { type: 'image/avif', width: 4032, height: 3024 });
  assert.deepEqual(inspect(heif('heic')), { type: 'image/heic', width: 4032, height: 3024 });
  assert.deepEqual(inspect(heif('heic', true)), { type: 'image/heic', width: 3024, height: 4032 });

  const frame = '\xff\xc0\x00\x11\x08\x00\x64\x00\xc8\x03' + '\0'.repeat(9);
  const profile = '\xff\xe2\xff\xfe' + 'p'.repeat(65532);
  assert.deepEqual(inspect(bytes('\xff\xd8' + profile.repeat(3) + frame)), { type: 'image/jpeg', width: 200, height: 100 });
  const exif = 'Exif\0\0MM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0';
  assert.deepEqual(inspect(bytes('\xff\xd8\xff\xe1\0' + String.fromCharCode(exif.length + 2) + exif + frame)), { type: 'image/jpeg', width: 100, height: 200 });
  // A damaged file is still an image. Its size is unknown.
  assert.deepEqual(inspect(bytes('\xff\xd8\xff\xe0')), { type: 'image/jpeg', width: null, height: null });

  assert.deepEqual(inspect(bytes('<?xml version="1.0"?>\n<!-- <html> -->\n<!DOCTYPE svg [<!ENTITY a "b">]>\n<svg width="40" height="30px">')),
    { type: 'image/svg+xml', width: 40, height: 30 });
  assert.deepEqual(inspect(bytes('<svg viewBox="0 0 24 12" width="100%">')), { type: 'image/svg+xml', width: 24, height: 12 });
  for (const text of ['', 'plain', '<html><svg></svg></html>', '<svgx>', '%PDF-1.7', '\0\0\0\x18ftypmp42', '<!---->'.repeat(9000)])
    assert.throws(() => inspect(bytes(text)), /Unsupported image/);
});

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-images-'));
  const store = PlanningStore.create(join(dir, 'planning.sqlite'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const spaceId of ['a', 'b']) store.apply({ action: 'create-space', operation: spaceId, spaceId, title: spaceId });
  for (const id of ['t', 'other']) store.createAndPlace({ action: 'create', operation: id, id, kind: 'task', title: id }, 'a', 'place-' + id);
  function add(operation: string, data: Buffer, caption?: string, spaceId = 'a', taskId = 't') {
    const upload = store.imageFiles.receive();
    for (let i = 0; i < data.length; i += 1000) upload.append(data.subarray(i, i + 1000));
    return store.addImage({ spaceId, taskId, operation, caption }, upload);
  }
  const files = () => readdirSync(join(dir, 'images'));
  const shown = (space = 'a', id = 't') => store.view(space)?.entries.find(e => e.item.id === id)?.images;
  return { dir, store, add, files, shown };
}

test('images are private, deduplicated and follow the item across spaces', t => {
  const { dir, store, add, files, shown } = fixture(t);
  const first = add('one', png(8, 4), ' Before ');
  assert.equal(first.caption, 'Before');
  assert.deepEqual([first.revision, first.type, first.width, first.height, first.size], [1, 'image/png', 8, 4, png(8, 4).length]);
  const second = add('two', png(8, 4));
  assert.notEqual(second.id, first.id);
  assert.deepEqual(files(), [first.sha256]);
  assert.deepEqual(readFileSync(join(dir, 'images', first.sha256)), png(8, 4));
  assert.equal(statSync(join(dir, 'images')).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, 'images', first.sha256)).mode & 0o777, 0o600);
  assert.deepEqual(shown()?.map(i => i.id), [first.id, second.id]);
  assert.equal(shown('a', 'other'), undefined);
  // The item revision guards open text edits. An image must not move it.
  assert.equal(store.get('t')?.revision, 1);

  assert.throws(() => add('x', png(1, 1), undefined, 'b'), /Unknown task/);
  assert.throws(() => store.readImages('b', 't'), /Unknown task/);
  const placed = store.apply({ action: 'add-placement', operation: 'share', spaceId: 'b', itemId: 't', revision: 0 });
  assert.equal(shown('b')?.length, 2);
  assert.equal(add('three', png(2, 2), undefined, 'b').taskId, 't');
  assert.equal(shown('a')?.length, 3);
  store.apply({ action: 'remove-placement', operation: 'unshare', spaceId: 'b', itemId: 't', revision: placed.revision });
  assert.throws(() => store.readImages('b', 't'), /Unknown task/);
  assert.equal(files().length, 2);
  assert.equal(store.handoffSnapshot('a', 't').images?.length, 3);
  PlanningStore.withSnapshot(join(dir, 'planning.sqlite'), false, db => {
    const section = readContext(db, 't').sections.find(s => s.key === 't/images');
    assert.match(section!.text, new RegExp(first.id + ': Before \\(image/png, 8×4\\)'));
  });
});

test('a retry answers once, edits are guarded and removal can be undone', t => {
  const { store, add, files, shown } = fixture(t);
  const image = add('one', png(3, 3));
  assert.deepEqual(add('one', png(3, 3)), image);
  assert.throws(() => add('one', png(4, 4)), /Operation reused/);
  assert.equal(shown()?.length, 1);
  assert.deepEqual(files(), [image.sha256]);
  const edit = { spaceId: 'a', taskId: 't', imageId: image.id };
  const caption = { ...edit, action: 'caption-image' as const, operation: 'cap', revision: 1, caption: 'New' };
  assert.equal(store.editImage(caption).caption, 'New');
  assert.throws(() => store.editImage({ ...caption, operation: 'late' }), /Stale revision/);
  assert.throws(() => store.editImage({ ...caption, operation: 'bad', caption: 'two\nlines' }), /Invalid caption/);
  assert.throws(() => store.editImage({ ...caption, operation: 'bad', taskId: 'other' }), /Unknown image/);
  assert.throws(() => store.editImage({ ...edit, action: 'restore-image', operation: 'r0', revision: 2 }), /not removed/);
  const removed = store.editImage({ ...edit, action: 'remove-image', operation: 'rm', revision: 2 });
  assert.equal(removed.removed, true);
  assert.equal(shown(), undefined);
  assert.deepEqual(store.readImages('a', 't').removed.map(i => i.id), [image.id]);
  assert.deepEqual(files(), [image.sha256]);
  assert.throws(() => store.editImage({ ...caption, operation: 'gone', revision: 3 }), /Image was removed/);
  assert.equal(store.editImage(caption).caption, 'New');
  store.editImage({ ...edit, action: 'restore-image', operation: 'undo', revision: 3 });
  assert.equal(shown()?.[0].caption, 'New');
});

test('a failed save leaves no file and no record', t => {
  const { dir, store, add, files, shown } = fixture(t);
  assert.throws(() => add('text', Buffer.from('not an image')), /Unsupported image/);
  assert.deepEqual(files(), []);
  const upload = store.imageFiles.receive();
  upload.append(png(5, 5));
  assert.throws(() => store.addImage({ spaceId: 'a', taskId: 't', operation: 'no' }, upload, () => { throw Error('Revoked'); }), /Revoked/);
  assert.deepEqual(files(), []);
  // Fail after the bytes are in place. Bytes another image uses must stay.
  const kept = add('kept', png(6, 6));
  PlanningStore.withSnapshot(join(dir, 'planning.sqlite'), true, db =>
    db.exec("CREATE TRIGGER full BEFORE INSERT ON image_receipts BEGIN SELECT RAISE(ABORT, 'full'); END"));
  assert.throws(() => add('new', png(7, 7)), /full/);
  assert.throws(() => add('same', png(6, 6)), /full/);
  assert.deepEqual(files(), [kept.sha256]);
  assert.equal(shown()?.length, 1);

  const full = new ImageFiles(join(dir, 'images'), (() => { throw Object.assign(Error('write'), { code: 'ENOSPC' }); }) as never);
  assert.throws(() => full.receive().append(png(1, 1)), /Not enough disk space/);
  assert.deepEqual(files(), [kept.sha256]);
});

test('an abandoned partial file is swept and a loose directory is closed', t => {
  const { dir, store, add, files } = fixture(t);
  add('one', png(3, 3));
  const old = join(dir, 'images', '.upload-old');
  writeFileSync(old, 'x');
  utimesSync(old, 0, 0);
  writeFileSync(join(dir, 'images', '.upload-new'), 'x');
  chmodSync(join(dir, 'images'), 0o755);
  store.imageFiles.receive().discard();
  assert.equal(files().filter(f => f.startsWith('.upload-')).join(), '.upload-new');
  assert.equal(statSync(join(dir, 'images')).mode & 0o777, 0o700);
  assert.throws(() => store.imageFiles.path('../planning.sqlite'), /Invalid image hash/);
  assert.throws(() => PlanningStore.memory().imageFiles, /unavailable/);
});
