import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { checkLabel, type Address, type Grant, type Note, type Receipt, type Status } from './note.js';
import type { InboxTransport, Page } from './transport.js';

const messages = '/board/messages';

export class InboxHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class InboxHttpClient implements InboxTransport {
  private readonly origin: URL;

  constructor(url: string, private readonly installation: string, private readonly credential: string) {
    if (!/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net:[0-9]+\/?$/.test(url) && !/^http:\/\/127\.0\.0\.1:[0-9]+\/?$/.test(url)) {
      throw new Error('Expected a loopback inbox fixture URL or a Tailscale HTTPS origin');
    }
    this.origin = new URL(url);
    checkLabel(installation);
    if (!/^[A-Za-z0-9_-]{43}$/.test(credential)) throw new Error('Invalid fixture credential');
  }

  private call<T>(actor: string, path: string, value?: unknown): Promise<T> {
    if (actor !== this.installation) throw new Error('Wrong client installation');
    const body = value === undefined ? undefined : JSON.stringify(value);
    return new Promise((resolve, reject) => {
      const request = this.origin.protocol === 'https:' ? httpsRequest : httpRequest;
      const req = request(this.origin, {
        path,
        method: body === undefined ? 'GET' : 'POST',
        agent: false,
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${this.credential}`,
          ...(body === undefined ? {} : {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          }),
        },
      }, async response => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of response as AsyncIterable<Buffer>) chunks.push(chunk);
          const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
          if (response.statusCode !== 200) {
            throw new InboxHttpError(response.statusCode ?? 0, json?.error ?? 'Fixture request failed');
          }
          resolve(json as T);
        } catch (error) {
          reject(error);
        }
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  resolve(actor: string, host: string) {
    checkLabel(host);
    return this.call<Address>(actor, `/board/hosts/${host}`);
  }

  post(actor: string, note: Note) {
    return this.call<Status>(actor, messages, note);
  }

  status(actor: string, id: string) {
    checkLabel(id);
    return this.call<Status>(actor, `${messages}/${id}`);
  }

  private async page<T>(actor: string, view: 'pending' | 'unresolved', after: number, limit: number) {
    const page = await this.call<Page<T>>(actor, `${messages}?view=${view}&after=${after}&limit=${limit}`);
    if (!Array.isArray(page.items) ||
        (page.next !== null && (!Number.isSafeInteger(page.next) || page.next <= after))) {
      throw new Error('Invalid fixture page');
    }
    return page;
  }

  pendingPage(actor: string, after: number, limit: number) {
    return this.page<Note>(actor, 'pending', after, limit);
  }

  unresolvedPage(actor: string, after: number, limit: number) {
    return this.page<string>(actor, 'unresolved', after, limit);
  }

  async attempt(actor: string, id: string, digest: string) {
    checkLabel(id);
    return (await this.call<Grant | null>(actor, `${messages}/${id}/ack`, { action: 'attempt', digest })) ?? undefined;
  }

  async lookup(actor: string, id: string) {
    checkLabel(id);
    return (await this.call<Grant | null>(actor, `${messages}/${id}?view=grant`)) ?? undefined;
  }

  acknowledge(actor: string, { id, ...receipt }: Receipt) {
    checkLabel(id);
    return this.call<Status>(actor, `${messages}/${id}/ack`, { action: 'receipt', ...receipt });
  }
}
