// @ref LLP 0004 "Sends": the receipt by which the receiving prompt hook drops a second delivery of a mailbox send.
import { closeSync, lstatSync, mkdirSync, openSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fail, firstLine } from './failure.js';
import { readFolderEntries } from './files.js';
import { isSendId } from './mailbox.js';
import { localMailboxFolder } from './mailbox-local.js';

/** Whether this host had seen a mailbox message before. */
export type Receipt = 'new' | 'seen';

/** One empty file per mailbox message this host has received, named by its id. */
export const receivedFolder = (home: string): string => path.join(localMailboxFolder(home), 'received');

/** A link here could make the receipt mark, or find, a file outside this host's mailbox folder. */
function ownFolder(folder: string): void {
  const stat = lstatSync(folder);
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`${folder} is not a folder of its own, so no receipt is kept there.`);
}

/**
 * Marks mailbox send `id` as received on this host. Only a send id is taken, so a typed `#mailbox:` line cannot mark the
 * id of a later delivery. The exclusive create is the check too, so of two receipts at once only one is new.
 */
export function receiveMailboxMessage(home: string, id: string): Receipt {
  if (!isSendId(id)) fail(`"${id}" is not the id of a mailbox send, so it names no receipt.`);
  // Each folder is checked before the next is made in it, so nothing is made through a link.
  const folder = receivedFolder(home);
  for (const step of [localMailboxFolder(home), folder]) {
    mkdirSync(step, { recursive: true });
    ownFolder(step);
  }
  try {
    closeSync(openSync(path.join(folder, id), 'wx'));
    return 'new';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'seen';
    throw error;
  }
}

/** A receipt that was removed, or one that could not be, and why. */
export type Forgotten = { id: string; error?: string };

/**
 * Removes the receipts marked before `before`, and gives each one it removed or could not remove; an error on one
 * leaves the others to go on. Fails, removing nothing, where a folder on the way is a link or cannot be listed.
 */
export function forgetReceipts(home: string, before: Date): Forgotten[] {
  const folder = receivedFolder(home);
  if (lstatSync(folder, { throwIfNoEntry: false }) === undefined) return [];
  for (const step of [localMailboxFolder(home), folder]) ownFolder(step);
  return readFolderEntries(folder).flatMap(({ name }): Forgotten[] => {
    const file = path.join(folder, name);
    try {
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!isSendId(name) || stat === undefined || !stat.isFile() || stat.mtimeMs >= before.getTime()) return [];
      rmSync(file, { force: true });
      return [{ id: name }];
    } catch (error) {
      return [{ id: name, error: firstLine(error) }];
    }
  });
}
