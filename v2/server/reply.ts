import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

// Smaller bodies fit in one packet anyway.
const threshold = 1024;
type Encoding = 'br' | 'gzip';
const brotli = promisify(brotliCompress);
const zip = promisify(gzip);

export const digest = (body: string | Buffer) => createHash('sha256').update(body).digest('hex');

/** The best encoding that the client named itself. Without the header it gets plain bytes. */
export function encodingFor(header: string | string[] | undefined): Encoding | undefined {
  const accepted = new Set(String(header ?? '').toLowerCase().split(',').flatMap(part => {
    const [name, ...parameters] = part.split(';').map(text => text.trim());
    return parameters.some(text => /^q=0(\.0*)?$/.test(text)) ? [] : [name];
  }));
  return accepted.has('br') ? 'br' : accepted.has('gzip') ? 'gzip' : undefined;
}

// Both run on zlib's own threads, so other requests continue meanwhile.
const compress = (body: Buffer, encoding: Encoding): Promise<Buffer> => encoding === 'gzip' ? zip(body)
  : brotli(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 5, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } });

function matches(request: IncomingMessage, tag: string) {
  return !!request.headers['if-none-match']?.split(',').some(value => value.trim().replace(/^W\//, '') === tag);
}

/**
 * JSON for one polled address. It names its exact bytes, so a poll that already
 * holds them gets an empty 304. A request without If-None-Match always gets the
 * full body. Plan text is never compressed, so its size cannot leak its content.
 * @ref LLP 0009#what-an-open-canvas-downloads [implements]
 */
export function sendPolled(response: ServerResponse, text: string, hash = digest(text)) {
  const tag = '"' + hash + '"';
  response.setHeader('ETag', tag);
  if (matches(response.req, tag)) {
    response.writeHead(304).end();
    return;
  }
  response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(text);
}

/**
 * Built files hold no plan data, so they may be compressed. Compresses each one
 * once per encoding and keeps the result while the file stays the same.
 */
export function assetSender() {
  const kept = new Map<string, { raw: Buffer; packed: Partial<Record<Encoding, Promise<Buffer>>> }>();
  return async (response: ServerResponse, path: string, type: string, raw: Buffer) => {
    // The build puts a hash of the content in the name. Other names can change.
    const hashed = /^\/assets\/.+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/.test(path);
    const packs = /^(text\/|image\/svg)/.test(type) && raw.length >= threshold;
    const encoding = packs ? encodingFor(response.req.headers['accept-encoding']) : undefined;
    let data = raw;
    if (encoding) {
      let entry = kept.get(path);
      if (!entry?.raw.equals(raw)) kept.set(path, entry = { raw, packed: {} });
      data = await (entry.packed[encoding] ??= compress(raw, encoding));
      if (response.destroyed) return;
    }
    if (hashed) response.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    if (packs) response.setHeader('Vary', 'Accept-Encoding');
    response.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, ...(encoding && { 'Content-Encoding': encoding }) });
    response.end(data);
  };
}
