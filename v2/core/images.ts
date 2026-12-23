import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { inspectImage, type ImageInfo } from './image-type.js';

// Images on a task or idea. Records live beside the item and follow it into
// every space. The bytes are private files named by their SHA-256.
// @ref LLP 0022#storage [implements]

export type TaskImage = ImageInfo & { id: string; revision: number; size: number; sha256: string; caption: string | null; addedAt: number };
export type ImageReceipt = TaskImage & { taskId: string; removed: boolean };
type Scope = { spaceId: string; taskId: string; operation: string };
export type AddImage = Scope & { caption?: string | null };
export type ImageEdit = Scope & { imageId: string; revision: number } & (
  | { action: 'caption-image'; caption: string | null }
  | { action: 'remove-image' | 'restore-image' });

const validId = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);

function scope(input: Scope) {
  const { spaceId, taskId, operation } = input;
  for (const [key, value] of Object.entries({ spaceId, taskId, operation }))
    if (!validId(value)) throw Error('Invalid ID: ' + key);
  return { spaceId, taskId, operation };
}

function captionText(value: unknown) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 1000 || /[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value))
    throw Error('Invalid caption: expected one line of up to 1000 characters');
  return value.trim() || null;
}

// The rule for reading an item in a space, for tasks and ideas alike.
function authorize(db: DatabaseSync, spaceId: string, taskId: string) {
  const removed = exists(db, 'removed_spaces') && db.prepare('SELECT 1 FROM removed_spaces WHERE id=?').get(spaceId);
  if (removed || !db.prepare('SELECT 1 FROM placements WHERE spaceId=? AND itemId=? AND removed=0').get(spaceId, taskId))
    throw Error('Unknown task');
}

const exists = (db: DatabaseSync, name: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);

function prepare(db: DatabaseSync) {
  if (!db.isTransaction) throw Error('Expected a planning transaction');
  db.exec(`CREATE TABLE IF NOT EXISTS images (
    id TEXT PRIMARY KEY, itemId TEXT NOT NULL REFERENCES items(id), position INTEGER NOT NULL,
    revision INTEGER NOT NULL, sha256 TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL,
    width INTEGER, height INTEGER, caption TEXT, removed INTEGER NOT NULL CHECK (removed IN (0, 1)),
    addedAt INTEGER NOT NULL, UNIQUE (itemId, position)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS image_receipts (operation TEXT PRIMARY KEY, request TEXT NOT NULL, result TEXT NOT NULL) STRICT`);
}

// A receipt answers a retry even after later edits to the same image.
function once(db: DatabaseSync, operation: string, command: unknown, run: () => ImageReceipt): ImageReceipt {
  const request = JSON.stringify(command);
  const prior = db.prepare('SELECT request,result FROM image_receipts WHERE operation=?').get(operation);
  if (prior) {
    if (prior.request !== request) throw Error('Operation reused with different inputs');
    return JSON.parse(String(prior.result));
  }
  const result = run();
  db.prepare('INSERT INTO image_receipts VALUES(?,?,?)').run(operation, request, JSON.stringify(result));
  return result;
}

const columns = 'id, revision, type, width, height, size, sha256, caption, addedAt';

function receipt(db: DatabaseSync, id: string): ImageReceipt {
  const row = db.prepare(`SELECT ${columns}, itemId AS taskId, removed FROM images WHERE id=?`).get(id)!;
  return { ...row, removed: row.removed === 1 } as ImageReceipt;
}

/** Record a finished upload. `keep` moves the bytes into place under the write lock. */
export function addImage(db: DatabaseSync, input: AddImage, file: StoredBytes, keep: () => void): ImageReceipt {
  const { spaceId, taskId, operation } = scope(input);
  const caption = captionText(input.caption);
  authorize(db, spaceId, taskId);
  prepare(db);
  const { sha256, size, type, width, height } = file;
  return once(db, operation, { action: 'add-image', spaceId, taskId, caption, sha256 }, () => {
    keep();
    const id = 'img-' + createHash('sha256').update(operation).digest('hex').slice(0, 16);
    db.prepare(`INSERT INTO images SELECT ?, ?, coalesce(max(position), 0) + 1, 1, ?, ?, ?, ?, ?, ?, 0, ?
      FROM images WHERE itemId=?`).run(id, taskId, sha256, type, size, width, height, caption, Date.now(), taskId);
    return receipt(db, id);
  });
}

export function editImage(db: DatabaseSync, input: ImageEdit): ImageReceipt {
  const { action, imageId, revision } = input;
  if (!['caption-image', 'remove-image', 'restore-image'].includes(action)) throw Error('Invalid image action');
  if (!validId(imageId)) throw Error('Invalid ID: imageId');
  if (!Number.isSafeInteger(revision) || revision < 1) throw Error('Invalid revision: expected an integer >= 1');
  const command = { ...scope(input), action, imageId, revision, ...(action === 'caption-image' && { caption: captionText(input.caption) }) };
  if (Object.keys(input).some(key => !Object.hasOwn(command, key))) throw Error('Unexpected field');
  authorize(db, command.spaceId, command.taskId);
  prepare(db);
  return once(db, command.operation, command, () => {
    const current = db.prepare('SELECT revision, removed FROM images WHERE id=? AND itemId=?').get(imageId, command.taskId);
    if (!current) throw Error('Unknown image');
    if (current.revision !== revision) throw Error('Stale revision for image');
    if ((current.removed === 1) !== (action === 'restore-image'))
      throw Error(current.removed ? 'Image was removed. Restore it first.' : 'Image is not removed');
    if (action === 'caption-image') db.prepare('UPDATE images SET caption=? WHERE id=?').run(command.caption ?? null, imageId);
    else db.prepare('UPDATE images SET removed=? WHERE id=?').run(+(action === 'remove-image'), imageId);
    db.prepare('UPDATE images SET revision=revision+1 WHERE id=?').run(imageId);
    return receipt(db, imageId);
  });
}

/** Active and removed images on one visible item, oldest first. */
export function readImages(db: DatabaseSync, spaceId: string, taskId: string) {
  authorize(db, spaceId, taskId);
  const rows = exists(db, 'images') ? db.prepare(`SELECT ${columns}, removed FROM images WHERE itemId=? ORDER BY position`).all(taskId) : [];
  const list = (removed: number) => rows.filter(row => row.removed === removed).map(({ removed: _, ...image }) => image as TaskImage);
  return { taskId, images: list(0), removed: list(1) };
}

/** Active images by item for a whole space. */
export function spaceImages(db: DatabaseSync, spaceId: string) {
  const found = new Map<string, TaskImage[]>();
  if (!exists(db, 'images')) return found;
  for (const { itemId, ...image } of db.prepare(`SELECT itemId, ${columns.replace(/\b(id|revision)\b/g, 'i.$1')} FROM images i
    JOIN placements p USING (itemId) WHERE p.spaceId=? AND p.removed=0 AND i.removed=0 ORDER BY itemId, position`).all(spaceId)) {
    const list = found.get(String(itemId)) ?? [];
    list.push(image as TaskImage);
    found.set(String(itemId), list);
  }
  return found;
}

export const imageReferenced = (db: DatabaseSync, sha256: string) =>
  exists(db, 'images') && !!db.prepare('SELECT 1 FROM images WHERE sha256=?').get(sha256);

export type StoredBytes = ImageInfo & { sha256: string; size: number };

export class DiskFullError extends Error {
  constructor() { super('Not enough disk space on the canvas host. Nothing was saved.'); }
}
/** Name a full disk plainly, whether a file or the database hit it. */
export function storageError(error: unknown) {
  const { code, errcode } = error as { code?: string; errcode?: number };
  return code === 'ENOSPC' || code === 'EDQUOT' || errcode === 13 ? new DiskFullError() : error;
}
const partial = '.upload-';
const day = 24 * 60 * 60 * 1000;

/** The private directory beside planning.sqlite. A release never touches it. */
export class ImageFiles {
  constructor(readonly directory: string, private readonly write: typeof writeSync = writeSync) {}

  path(sha256: string) {
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw Error('Invalid image hash');
    return join(this.directory, sha256);
  }

  /** Open stored bytes for reading. Undefined when the file is missing. */
  open(sha256: string) {
    try {
      const fd = openSync(this.path(sha256), constants.O_RDONLY | constants.O_NOFOLLOW);
      return { fd, size: fstatSync(fd).size };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }

  // Memory use stays at one chunk. Nothing is visible to a task until `keep`.
  receive() {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(this.directory);
    if (!stat.isDirectory()) throw Error('Expected a private image directory');
    if (stat.mode & 0o077) chmodSync(this.directory, 0o700);
    // A killed process can leave a partial file. A live upload keeps its own fresh.
    for (const name of readdirSync(this.directory)) {
      if (!name.startsWith(partial)) continue;
      const file = join(this.directory, name);
      if ((lstatSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) < Date.now() - day) rmSync(file, { force: true });
    }
    const temporary = join(this.directory, partial + crypto.randomUUID());
    let fd: number | undefined = openSync(temporary, 'wx+', 0o600);
    const hash = createHash('sha256');
    let size = 0;
    const discard = () => {
      if (fd !== undefined) closeSync(fd);
      fd = undefined;
      rmSync(temporary, { force: true });
    };
    const guarded = <T>(run: () => T): T => {
      try { return run(); } catch (error) {
        discard();
        throw storageError(error);
      }
    };
    return {
      discard,
      append: (chunk: Buffer) => guarded(() => {
        for (let done = 0; done < chunk.length;) done += this.write(fd!, chunk, done, chunk.length - done);
        hash.update(chunk);
        size += chunk.length;
      }),
      finish: () => guarded((): StoredBytes => {
        const info = inspectImage((offset, length) => {
          const bytes = Buffer.alloc(Math.min(length, Math.max(size - offset, 0)));
          return bytes.subarray(0, bytes.length && readSync(fd!, bytes, 0, bytes.length, offset));
        });
        fsyncSync(fd!);
        return { ...info, sha256: hash.digest('hex'), size };
      }),
      /** Returns whether these bytes are new. Call while holding the write lock. */
      keep: (sha256: string) => guarded(() => {
        const file = this.path(sha256);
        const known = lstatSync(file, { throwIfNoEntry: false });
        if (known?.isFile()) return false;
        renameSync(temporary, file);
        const directory = openSync(this.directory, 'r');
        try { fsyncSync(directory); } finally { closeSync(directory); }
        return true;
      }),
    };
  }
}
export type Upload = ReturnType<ImageFiles['receive']>;
