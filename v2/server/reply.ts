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
const compress = (body: Buffer, encoding: Encoding, quality: number): Promise<Buffer> => encoding === 'gzip' ? zip(body)
  : brotli(body, { params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } });

function matches(request: IncomingMessage, tag: string) {
  return !!request.headers['if-none-match']?.split(',').some(value => value.trim().replace(/^W\//, '') === tag);
}

/**
 * JSON for one request. A successful GET names its exact bytes, so a poll that
 * already holds them gets an empty 304. Only GETs are compressed.
 * @ref LLP 0009#what-an-open-canvas-downloads [implements]
 */
export function sendJson(response: ServerResponse, status: number, text: string, hash?: string): void | Promise<void> {
  const { req: request } = response;
  const body = Buffer.from(text);
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  const send = (data: Buffer, encoding?: Encoding) => {
    if (response.destroyed) return;
    response.writeHead(status, { ...headers, 'Content-Length': data.length, ...(encoding && { 'Content-Encoding': encoding }) });
    response.end(data);
  };
  if (request.method !== 'GET' || status !== 200) return send(body);
  // Weak, because the compressed and the plain body share it.
  const tag = '"' + (hash ?? digest(body)) + '"';
  response.setHeader('ETag', 'W/' + tag);
  response.setHeader('Vary', 'Accept-Encoding');
  if (matches(request, tag)) {
    response.writeHead(304).end();
    return;
  }
  const encoding = body.length >= threshold ? encodingFor(request.headers['accept-encoding']) : undefined;
  return encoding ? compress(body, encoding, 4).then(data => send(data, encoding)) : send(body);
}

/** Compresses each built file once per encoding and keeps the result while the file stays the same. */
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
      data = await (entry.packed[encoding] ??= compress(raw, encoding, 5));
      if (response.destroyed) return;
    }
    if (hashed) response.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    if (packs) response.setHeader('Vary', 'Accept-Encoding');
    response.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, ...(encoding && { 'Content-Encoding': encoding }) });
    response.end(data);
  };
}
