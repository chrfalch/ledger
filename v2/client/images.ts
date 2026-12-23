import { randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import type { PlanningStore } from '../core/planning.js';
import { findImage, type ImageCommand } from '../everywhere/client.mjs';

// The host reads and writes the image directory itself. No HTTP or signature.
export function runImages(store: PlanningStore, spaceId: string, input: ImageCommand) {
  const { taskId } = input;
  const scope = () => ({ spaceId, taskId, operation: randomUUID() });
  const list = store.readImages(spaceId, taskId);
  if (input.action === 'list-images') return list;
  if (input.action === 'add-image') {
    const added: unknown[] = [];
    for (const file of input.files) {
      try { added.push({ file, ...store.addImage({ ...scope(), caption: input.caption }, copy(store, file)) }); }
      catch (error) {
        throw Error(file + ': ' + (error as Error).message + (input.files.length > 1 ? ` Added ${added.length} of ${input.files.length}.` : ''), { cause: error });
      }
    }
    return { added };
  }
  const image = findImage(list, input);
  if (input.action === 'get-image') {
    try { copyFileSync(store.imageFiles.path(image.sha256), input.out, constants.COPYFILE_EXCL); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw Error('File exists. Choose another --out path.');
      throw error;
    }
    return { file: input.out, image };
  }
  const guard = { ...scope(), imageId: image.id, revision: image.revision };
  return store.editImage(input.action === 'caption-image' ? { ...guard, action: input.action, caption: input.caption }
    : { ...guard, action: input.action });
}

function copy(store: PlanningStore, file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw Error('Expected a file');
    if (!stat.size) throw Error('Empty image');
    const upload = store.imageFiles.receive();
    try {
      const chunk = Buffer.alloc(256 * 1024);
      for (let read; (read = readSync(fd, chunk)) > 0;) upload.append(chunk.subarray(0, read));
      return upload;
    } catch (error) {
      upload.discard();
      throw error;
    }
  } finally { closeSync(fd); }
}
