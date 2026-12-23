import { createReadStream } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { DiskFullError, type AddImage, type ImageEdit } from '../core/images.js';
import type { PlanningStore } from '../core/planning.js';
import { signedImage } from './planning-grant.js';
import { RequestError } from './request-error.js';

// `/images` lists and receives. `/images/ID` serves the bytes and takes edits.
type Route = { space: string; task: string; id?: string };
const silence = 60_000;

export function imageRoute(path: string): Route | undefined {
  const match = /^\/api\/spaces\/([a-zA-Z0-9_-]{1,128})\/items\/([a-zA-Z0-9_-]{1,128})\/images(?:\/([a-zA-Z0-9_-]{1,128}))?$/.exec(path);
  return match ? { space: match[1], task: match[2], id: match[3] } : undefined;
}

function refused<T>(run: () => T): T {
  try { return run(); } catch (error) {
    if (error instanceof RequestError || !(error instanceof Error) || 'code' in error) throw error;
    const { message } = error;
    throw new RequestError(error instanceof DiskFullError ? 507 : message.startsWith('Unknown ') ? 404 :
      /^(Stale|Operation reused|Image (was|is))/.test(message) ? 409 : 400, message);
  }
}

export const readTaskImages = (store: PlanningStore, { space, task }: Route) => refused(() => store.readImages(space, task));

export const editTaskImage = (store: PlanningStore, { space, task, id }: Route, command: object) =>
  refused(() => store.editImage({ ...command, spaceId: space, taskId: task, imageId: id! } as ImageEdit));

// Always revalidated, so a removed image or placement stops working at once.
// @ref LLP 0022#serving [implements]
export async function serveImage(store: PlanningStore, route: Route, request: IncomingMessage, response: ServerResponse) {
  const image = readTaskImages(store, route).images.find(i => i.id === route.id);
  if (!image) throw new RequestError(404, 'Unknown image');
  const tag = '"' + image.sha256 + '"';
  response.setHeader('Cache-Control', 'private, no-cache');
  response.setHeader('ETag', tag);
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'");
  if (request.headers['if-none-match'] === tag) {
    response.writeHead(304).end();
    return;
  }
  const file = store.imageFiles.open(image.sha256);
  if (!file) {
    response.setHeader('Cache-Control', 'no-store');
    throw new RequestError(404, 'Image file missing on the canvas host');
  }
  const extension = { 'image/svg+xml': 'svg', 'image/jpeg': 'jpg' }[image.type as string] ?? image.type.slice(6);
  response.writeHead(200, { 'Content-Type': image.type, 'Content-Length': file.size,
    'Content-Disposition': (image.type === 'image/svg+xml' ? 'attachment' : 'inline') + `; filename="${image.id}.${extension}"` });
  // The reader can leave at any time. There is no one left to tell.
  await pipeline(createReadStream('', { fd: file.fd }), response).catch(() => response.destroy());
}

function metadata(request: IncomingMessage): Record<string, unknown> {
  const values = request.headersDistinct['x-ledger-image'];
  if (values?.length !== 1) throw new RequestError(400, 'Expected image details');
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(values[0], 'base64url')));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error();
    return value;
  } catch { throw new RequestError(400, 'Invalid image details'); }
}

export async function receiveImage(store: PlanningStore, { space, task }: Route, request: IncomingMessage, origin: string, grantFile?: string) {
  if (request.headersDistinct['content-type']?.join() !== 'application/octet-stream')
    throw new RequestError(415, 'Expected application/octet-stream');
  const details = metadata(request);
  const at = Date.now();
  // Either header means an agent. It never falls back to the canvas login.
  const agent = !!(request.headersDistinct['x-ledger-key'] || request.headersDistinct['x-ledger-signature']);
  const permit = () => {
    const command = agent ? signedImage(grantFile, request, origin, space, task, details, at) : undefined;
    if (agent && !command) throw new RequestError(403, 'Invalid planning grant or signature');
    return command;
  };
  const signed = permit();
  if (!agent && Object.keys(details).some(key => key !== 'operation' && key !== 'caption')) throw new RequestError(400, 'Invalid image details');
  readTaskImages(store, { space, task });
  const upload = refused(() => store.imageFiles.receive());
  request.setTimeout(silence, () => request.destroy());
  let failure: unknown;
  let size = 0;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += (chunk as Buffer).length;
      if (signed && size > signed.size) throw new RequestError(400, 'Image differs from its signature');
      // Read the rest of a failed upload. Closing early hides the reason from a browser.
      if (failure) continue;
      try { upload.append(chunk as Buffer); } catch (error) { failure = error; }
    }
    if (failure) throw failure;
    if (!size) throw Error('Empty image');
    const input = { spaceId: space, taskId: task, operation: details.operation, caption: details.caption } as AddImage;
    return refused(() => store.addImage(input, upload, file => {
      if (signed && (file.sha256 !== signed.sha256 || file.size !== signed.size)) throw new RequestError(400, 'Image differs from its signature');
      permit();
    }));
  } catch (error) {
    upload.discard();
    return refused(() => { throw error; });
  }
}
