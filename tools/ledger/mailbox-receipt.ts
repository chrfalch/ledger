// @ref LLP 0004 "Sends": the receipt by which the receiving prompt hook drops a second delivery of a mailbox send.
import { closeSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { fail } from './failure.js';
import { isMailboxId } from './mailbox.js';
import { localMailboxFolder } from './mailbox-local.js';

/** Whether this host had seen a mailbox message before. */
export type Receipt = 'new' | 'seen';

/** One empty file per mailbox message this host has received, named by its id. */
export const receivedFolder = (home: string): string => path.join(localMailboxFolder(home), 'received');

/** Marks mailbox message `id` as received on this host. The exclusive create is the check too, so of two receipts at once only one is new. */
export function receiveMailboxMessage(home: string, id: string): Receipt {
  if (!isMailboxId(id)) fail(`"${id}" is not a mailbox id, so it names no receipt.`);
  const folder = receivedFolder(home);
  mkdirSync(folder, { recursive: true });
  try {
    closeSync(openSync(path.join(folder, id), 'wx'));
    return 'new';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'seen';
    throw error;
  }
}
