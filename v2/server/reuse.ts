import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PlanningStore } from '../core/planning.js';
import { missed } from './pr-inbox.js';

// Every open tab polls the same few addresses, and each answer reads the whole
// store. Send the last answer again while every input is provably the same.
// Anything uncertain does the work again.
// @ref LLP 0009#when-the-host-repeats-an-answer [implements]

/**
 * No answer is sent again after this time. It limits how late a change can show
 * that only the clock makes, such as PR evidence that gets too old. A recorded
 * change never waits for it.
 */
export const maxAge = 30_000;
const maxEntries = 32;
const maxBytes = 32 * 1024 * 1024;

type Kept = { mark: string; at: number; tick: number; headers: OutgoingHttpHeaders; text: string };
type Inputs = { store: PlanningStore; inboxFile?: string; workFile?: string; grantFile?: string; timelines?: string };

const polled = /^\/api\/(?:changes|inbox|activity(?:\/[A-Za-z0-9_-]{1,128})?|(diagnostics)|spaces\/([a-zA-Z0-9_-]{1,128})(\/diagnostics)?)$/;

// Never open a database file here: closing it would drop SQLite's own locks on
// it in this process. A status read is safe.
function fileMark(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('.') : 'none';
}

// Other connections write these databases, also those of this server. One open
// connection sees each commit in data_version. It holds no lock between reads.
function database(path: string | undefined) {
  let db: DatabaseSync | undefined;
  let opened: string | undefined;
  let times = 0;
  const close = () => { db?.close(); db = undefined; };
  return { close, mark() {
    if (!path) return 'none';
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) { close(); return 'none'; }
    if (!stat.isFile()) throw Error('Expected a database file');
    const file = stat.dev + '.' + stat.ino;
    if (!db || opened !== file) {
      close();
      db = new DatabaseSync(path, { readOnly: true });
      // A busy database is an uncertain one. Do not wait here as well.
      db.exec('PRAGMA busy_timeout=0');
      opened = file;
      times++;
    }
    const version = Object.values(db.prepare('PRAGMA data_version').get()!)[0];
    return [times, version, fileMark(path), fileMark(path + '-wal')].join('/');
  } };
}

export function replyReuse({ store, inboxFile, workFile, grantFile, timelines }: Inputs) {
  const kept = new Map<string, Kept>();
  const inbox = database(inboxFile), work = database(workFile);
  let bytes = 0;
  // Changes to canvas_sessions only. No kept answer reads that table.
  let elsewhere = 0;

  function drop(path: string) {
    bytes -= kept.get(path)?.text.length ?? 0;
    kept.delete(path);
  }

  // Everything that an answer is made from, except the clock.
  function read(route: RegExpExecArray) {
    const [, all, space, one] = route;
    const plan = store.changeMark();
    if (!plan) return undefined;
    const marks = [plan.own - elsewhere, plan.others, inbox.mark(), work.mark(),
      // Machine names come from the grants. The reports next to them add nothing here.
      grantFile ? fileMark(grantFile) : '', missed.reads];
    if ((all || one) && inboxFile) marks.push(fileMark(inboxFile + '.observer.json'));
    if (space && !one && timelines) {
      const folder = join(timelines, space);
      marks.push(fileMark(folder));
      if (marks.at(-1) !== 'none') for (const name of readdirSync(folder)) if (name.endsWith('.json')) marks.push(name, fileMark(join(folder, name)));
    }
    return marks.join('|');
  }
  function mark(route: RegExpExecArray) {
    try { return read(route); } catch { return undefined; }
  }

  function send(response: ServerResponse, held: string | undefined, { headers, text }: Pick<Kept, 'headers' | 'text'>) {
    // An answer that names its bytes can be a 304, as it would be without reuse.
    const same = !!headers.etag && held?.split(',').some(tag => tag.trim().replace(/^W\//, '') === headers.etag);
    for (const [name, value] of Object.entries(headers)) if (value !== undefined && !(same && name === 'content-type')) response.setHeader(name, value);
    response.writeHead(same ? 304 : 200);
    response.end(same ? undefined : text);
  }

  return {
    /** Sends a kept answer, or notes the one that the route is about to send. */
    answer(path: string, request: IncomingMessage, response: ServerResponse) {
      const route = polled.exec(path);
      // Routes decide themselves about signed requests.
      if (!route || request.headersDistinct['x-ledger-key'] || request.headersDistinct['x-ledger-signature']) return false;
      const at = Date.now(), tick = performance.now();
      const before = mark(route);
      const last = kept.get(path);
      const held = request.headers['if-none-match'];
      if (last) {
        const age = at - last.at;
        // The clock can be set back, and the other one can stop while the machine sleeps.
        if (before !== undefined && before === last.mark && age >= 0 && age < maxAge && tick - last.tick < maxAge) {
          send(response, held, last);
          return true;
        }
        drop(path);
      }
      if (before === undefined) return false;

      // Ask the route for the full body, to have one to keep.
      delete request.headers['if-none-match'];
      const { writeHead, end } = response;
      const shared = new Set(response.getHeaderNames());
      response.writeHead = ((status: number, fields?: OutgoingHttpHeaders) => {
        Object.assign(response, { writeHead, end });
        if (status !== 200) return response.writeHead(status, fields);
        response.end = ((text: string) => {
          response.end = end;
          const headers: OutgoingHttpHeaders = Object.fromEntries(Object.entries(response.getHeaders()).filter(([name]) => !shared.has(name)));
          for (const [name, value] of Object.entries(fields ?? {})) headers[name.toLowerCase()] = value;
          // A source that could not be read can come back without a change.
          if (typeof text === 'string' && !/"unavailable":\["/.test(text) && mark(route) === before) {
            drop(path);
            kept.set(path, { mark: before, at, tick, headers, text });
            bytes += text.length;
            while (kept.size > maxEntries || bytes > maxBytes) drop(kept.keys().next().value!);
          }
          send(response, held, { headers, text });
          return response;
        }) as typeof end;
        return response;
      }) as typeof writeHead;
      return false;
    },
    /** Runs a write that touches only canvas_sessions. Each open tab makes one every 2 seconds. */
    apart<T>(write: () => T) {
      const { result, changes } = store.countChanges(write);
      elsewhere += changes;
      return result;
    },
    forget() { kept.clear(); bytes = 0; },
    close() { inbox.close(); work.close(); },
  };
}
