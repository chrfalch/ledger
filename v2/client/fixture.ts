import { createHash } from 'node:crypto';
import { request } from 'node:http';
import type { ActivityPage, InlineRow, RowPromotion, Space, SpaceView } from '../core/planning.js';
import type { FixtureCommand } from '../server/commands.js';

type Write = Extract<FixtureCommand, { action: 'create-row' | 'promote-and-place' }>;

export class Rejected extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export class UnknownOutcome extends Error {
  constructor(readonly spaceId: string, readonly command: Write, cause: unknown) {
    super('Write outcome unknown. Check the same fixture and replay only the identical command.', { cause });
  }
}

function validRecord(record: Space) {
  return typeof record?.id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(record.id) &&
    typeof record.title === 'string' && Number.isSafeInteger(record.revision) && record.revision > 0;
}

function matchesReceipt(command: Write, receipt: InlineRow | RowPromotion) {
  const row = 'row' in receipt ? receipt.row : receipt;
  if (row.parentId !== command.parentId || row.rowId !== command.rowId || row.revision !== command.revision + 1) {
    return false;
  }
  if (command.action === 'create-row') {
    return !('row' in receipt) && row.promoted === false && row.title === command.title;
  }
  if (!('child' in receipt)) return false;
  const { child } = receipt;
  return row.promoted === true && row.childId === command.childId && child.id === command.childId &&
    child.parentId === command.parentId && child.sourceRowId === command.rowId && child.kind === 'task' &&
    child.revision === 1 && child.title === row.title;
}

export class Fixture {
  private readonly port: number;

  constructor(url: string) {
    const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/.exec(url);
    if (!match || Number(match[1]) > 65535) throw Error('Expected --url http://127.0.0.1:PORT from the fixture');
    this.port = Number(match[1]);
  }

  // Direct loopback connection. No proxy, redirect handling or automatic replay.
  private call<T>(path: string, { command, viewTag }: { command?: Write; viewTag?: string } = {}) {
    const body = command && JSON.stringify(command);
    return new Promise<{ data: T; tag?: string }>((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port: this.port, path, agent: false, signal: AbortSignal.timeout(10_000),
        method: body ? 'POST' : 'GET',
        headers: {
          ...(viewTag && { 'X-Ledger-View': viewTag }),
          ...(body && {
            'X-Ledger-Fixture': '1', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
          }),
        },
      }, async response => {
        try {
          const status = response.statusCode!;
          if (status >= 300 && status < 400) throw Error('Refusing fixture redirect');
          if (response.headers['content-type']?.split(';')[0] !== 'application/json') {
            throw Error('Expected fixture JSON');
          }
          const chunks: Buffer[] = [];
          for await (const chunk of response) chunks.push(chunk);
          const raw = Buffer.concat(chunks);
          const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
          if (status >= 400 && status < 500 && typeof data?.error === 'string') {
            throw new Rejected(status, data.error);
          }
          if (status !== 200) throw Error(`Unexpected fixture response (HTTP ${status})`);
          const tag = response.headers['x-ledger-view'];
          if (tag !== undefined && tag !== createHash('sha256').update(raw).digest('hex')) {
            throw Error('Invalid fixture view digest');
          }
          resolve({ data, tag });
        } catch (error) {
          response.destroy();
          reject(error);
        }
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  async spaces() {
    const { data } = await this.call<Space[]>('/api/spaces');
    if (!Array.isArray(data) || !data.every(validRecord)) throw Error('Invalid fixture spaces');
    return data;
  }

  async show(spaceId: string) {
    const { data, tag } = await this.call<SpaceView>(`/api/spaces/${spaceId}`);
    if (!tag || !validRecord(data?.space) || data.space.id !== spaceId || !Array.isArray(data.entries) ||
        !data.entries.every(({ item, placement }) => validRecord(item) && placement?.spaceId === spaceId &&
          placement.itemId === item.id && Number.isSafeInteger(placement.revision) && placement.revision > 0)) {
      throw Error('Expected a matching fixture space and X-Ledger-View');
    }
    return { ...data, viewTag: tag };
  }

  private async task(spaceId: string, parentId: string) {
    const view = await this.show(spaceId);
    const parent = view.entries.find(entry => entry.item.id === parentId);
    if (parent?.item.kind !== 'task') throw Error('Expected a parent task placed in the requested space');
    return { view, parent };
  }

  async write(spaceId: string, command: Write) {
    const { parent } = await this.task(spaceId, command.parentId);
    if (command.action === 'promote-and-place' &&
        (command.spaceId !== spaceId || !parent.rows?.some(row => row.rowId === command.rowId))) {
      throw Error('Expected the source row on the selected task in the destination space');
    }
    // Leave revision checks to the store. A successful replay can have a newer current row.
    try {
      const { data } = await this.call<InlineRow | RowPromotion>('/api/commands', { command });
      if (!matchesReceipt(command, data)) throw Error('Unexpected write receipt');
      return { spaceId, command, receipt: data };
    } catch (error) {
      if (error instanceof Rejected) throw error;
      throw new UnknownOutcome(spaceId, command, error);
    }
  }

  async verify(spaceId: string, parentId: string, rowId: string, childId: string) {
    const { view, parent } = await this.task(spaceId, parentId);
    const row = parent.rows?.find(row => row.rowId === rowId);
    const child = view.entries.find(entry => entry.item.id === childId);
    if (!row?.promoted || row.childId !== childId || row.parentId !== parentId || child?.item.kind !== 'task' ||
        child.item.parentId !== parentId || child.item.sourceRowId !== rowId) {
      throw Error('Cannot verify the promoted row and placed child in this space');
    }
    let before: number | undefined;
    for (;;) {
      const query = before === undefined ? '' : '?before=' + before;
      const { data } = await this.call<ActivityPage>(
        `/api/spaces/${spaceId}/activity${query}`, { viewTag: view.viewTag },
      );
      const activity = data.entries.find(event => event.action === 'promote-row' && event.itemId === parentId &&
        event.rowId === rowId && event.childId === childId && event.revision === row.revision);
      if (activity) return { spaceId, row, child, activity };
      const next: number | undefined = data.nextBefore;
      if (next === undefined) throw Error('Promotion absent from visible activity. Check for folded ancestors.');
      if (!Number.isSafeInteger(next) || next < 1 || (before !== undefined && next >= before)) {
        throw Error('Invalid fixture activity cursor');
      }
      before = next;
    }
  }
}
