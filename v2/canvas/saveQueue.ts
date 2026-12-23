import type { Item } from '../core/planning.js';

export type Field = 'title' | 'goal' | 'acceptanceCriteria' | 'context';
export type Edit = {
  space: string; item: string; name: string; field: Field;
  text: string;
  /** The text on the server that this edit builds on. */
  base: string;
  /** The text from before the edit session. Undo restores it. */
  before: string;
  /** Texts sent without a clear answer. Finding one saved is not a conflict. */
  sent: string[];
  session: string; saves: number;
  open: boolean;
  status: 'idle' | 'waiting' | 'saving' | 'saved' | 'failed' | 'conflict';
  error?: string; theirs?: string;
};
export type FieldSave = { operation: string; item: Item; field: Field; text: string };

export const readField = (item: Item, field: Field) =>
  field === 'title' ? item.title : item.description?.[field] ?? '';

/** What is stored. The editor keeps the exact text while the operator types. */
export function storedText(field: Field, text: string) {
  if (field === 'title') return text.replace(/\s+/g, ' ').trim();
  if (field === 'acceptanceCriteria') return text.split('\n').map(line => line.trimEnd()).filter(line => line.trim()).join('\n');
  return text.trimEnd();
}

export function combine(field: Field, mine: string, theirs: string) {
  if (field === 'title') return mine + ' ' + theirs;
  const lines = field === 'acceptanceCriteria' ? mine.split('\n') : [];
  return field === 'acceptanceCriteria' ? [...lines, ...theirs.split('\n').filter(line => !lines.includes(line))].join('\n')
    : mine + '\n\n' + theirs;
}

type Options = {
  /** Resolves with the saved item. */
  save: (change: FieldSave) => Promise<Item>;
  load: (space: string, item: string) => Promise<Item | undefined>;
  /** True when the server definitely refused, so nothing was saved. */
  refused: (error: unknown) => boolean;
  changed: (edits: readonly Edit[]) => void;
  saved: (item: Item) => void;
  newId: () => string;
  pause?: number;
};

const same = (edit: Edit, item: string, field: Field) => edit.item === item && edit.field === field;
// Compare what would be stored. Opening a field must not tidy text that an agent wrote.
const equal = (field: Field, a: string, b: string) => storedText(field, a) === storedText(field, b);
const unsent = (edit: Edit) => !equal(edit.field, edit.text, edit.base);

/**
 * Saves text while it is typed. One request runs at a time and the latest text
 * wins. Each save replaces one field of the latest known item, under its
 * revision, so an edit of another field merges without a question.
 */
export function createSaveQueue({ save, load, refused, changed, saved, newId, pause = 3000 }: Options) {
  let edits: readonly Edit[] = [];
  const known = new Map<string, Item>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const due = new Set<string>();
  let running = false;
  const key = (edit: Pick<Edit, 'item' | 'field'>) => edit.item + ' ' + edit.field;
  const find = (item: string, field: Field) => edits.find(edit => same(edit, item, field));

  function patch(edit: Pick<Edit, 'item' | 'field'>, change: Partial<Edit>) {
    edits = edits.map(other => same(other, edit.item, edit.field) ? { ...other, ...change } : other);
    changed(edits);
  }
  function remove(edit: Edit) {
    edits = edits.filter(other => !same(other, edit.item, edit.field));
    changed(edits);
  }
  /** Returns whichever item is newer. */
  function learn(item: Item) {
    const current = known.get(item.id);
    if (current && current.revision >= item.revision) return current;
    known.set(item.id, item);
    return item;
  }

  function schedule(edit: Edit, now = false) {
    const id = key(edit);
    clearTimeout(timers.get(id));
    if (now) {
      due.add(id);
      void pump();
    } else timers.set(id, setTimeout(() => { due.add(id); void pump(); }, pause));
  }

  // Compare the server's text with what this edit was based on.
  function settle(edit: Edit, item: Item) {
    const current = readField(item, edit.field);
    if (current === edit.base) {
      if (edit.status === 'conflict') { patch(edit, { status: 'waiting', theirs: undefined }); schedule(edit); }
      return;
    }
    if (edit.sent.includes(current) || equal(edit.field, current, edit.text)) {
      const next = { ...edit, base: current };
      patch(edit, { base: current, sent: [], theirs: undefined, error: undefined, status: unsent(next) ? 'waiting' : 'saved' });
      if (unsent(next)) schedule(next);
    } else if (edit.open || unsent(edit)) patch(edit, { status: 'conflict', theirs: current, error: undefined });
    // Nothing is at stake any more, and Undo would discard their text.
    else remove(edit);
  }

  async function send(item: string, field: Field) {
    // A stale revision usually means another field changed. Try again with the latest.
    for (let attempt = 0; ; attempt++) {
      let edit = find(item, field);
      if (!edit || edit.status === 'conflict') return;
      if (!known.has(item) || edit.sent.length || attempt) {
        patch(edit, { status: 'saving', error: undefined });
        const latest = await load(edit.space, item);
        if (!latest) throw Error('This task is no longer in this space.');
        settle(find(item, field)!, learn(latest));
        edit = find(item, field);
        if (!edit || edit.status === 'conflict') return;
      }
      const text = storedText(field, edit.text);
      if (!unsent(edit)) {
        patch(edit, { status: edit.saves ? 'saved' : 'idle', error: undefined });
        return;
      }
      if (field === 'title' && !text) {
        patch(edit, { status: 'failed', error: 'A title is needed.' });
        return;
      }
      const saves = edit.saves + 1;
      patch(edit, { status: 'saving', error: undefined, saves, sent: [...edit.sent, text] });
      try {
        const result = await save({ operation: 'typing-' + edit.session + '-' + saves, item: known.get(item)!, field, text });
        // A rename returns no description.
        const next = learn({ ...known.get(item)!, ...result });
        const now = find(item, field)!;
        patch(now, { base: text, sent: [], status: equal(field, now.text, text) ? 'saved' : 'waiting' });
        // The canvas may already have shown a later change of the same field.
        if (next.revision > result.revision) settle(find(item, field)!, next);
        saved(next);
        return;
      } catch (error) {
        if (!refused(error)) throw error;
        const now = find(item, field)!;
        patch(now, { sent: now.sent.filter(other => other !== text) });
        if (attempt === 3 || (error as Error).message !== 'Stale revision') throw error;
      }
    }
  }

  async function pump() {
    if (running) return;
    const edit = edits.find(other => due.has(key(other)));
    if (!edit) return;
    due.delete(key(edit));
    clearTimeout(timers.get(key(edit)));
    running = true;
    try {
      // The request starts in this same task, so leaving the page can still send it.
      await send(edit.item, edit.field);
    } catch (error) {
      const now = find(edit.item, edit.field);
      if (now) patch(now, { status: 'failed', error: error instanceof Error ? error.message : 'Request failed' });
    } finally {
      running = false;
      void pump();
    }
  }

  const queue = {
    edits: () => edits,
    /** Sends what is pending and returns the newest known item. */
    async settled(item: Item) {
      queue.flush();
      while (running) await new Promise(resolve => setTimeout(resolve, 50));
      return learn(item);
    },
    start(space: string, given: Item, field: Field) {
      const item = learn(given);
      const old = find(item.id, field);
      if (old && (unsent(old) || old.status === 'conflict' || old.status === 'saving')) return patch(old, { open: true });
      const text = readField(item, field);
      edits = [...edits.filter(edit => edit !== old), { space, item: item.id, name: item.title, field, text, base: text,
        before: text, sent: [], session: newId(), saves: 0, open: true, status: 'idle' }];
      changed(edits);
    },
    type(item: string, field: Field, text: string) {
      const edit = find(item, field);
      if (!edit) return;
      const next = { ...edit, text };
      const quiet = edit.status === 'conflict' || edit.status === 'saving';
      patch(edit, { text, ...(!quiet && { status: unsent(next) ? 'waiting' : edit.saves ? 'saved' : 'idle', error: undefined }) });
      if (edit.status !== 'conflict') schedule(next);
    },
    /** Leave the field. Its text is saved, never discarded. */
    finish(item: string, field: Field) {
      const edit = find(item, field);
      if (!edit) return;
      if (field === 'title' && !storedText(field, edit.text)) patch(edit, { open: false, text: edit.base, status: edit.saves ? 'saved' : 'idle', error: undefined });
      else patch(edit, { open: false });
      schedule(edit, true);
    },
    flush() {
      for (const edit of edits) if (unsent(edit) && edit.status !== 'conflict') due.add(key(edit));
      void pump();
    },
    retry(item: string, field: Field) {
      const edit = find(item, field);
      if (edit) schedule(edit, true);
    },
    /** The last edit session of this item that can still be undone. */
    undoable: (item: string) => edits.filter(edit => edit.item === item && edit.status !== 'conflict' &&
      !equal(edit.field, edit.text, edit.before)).at(-1),
    undo(item: string) {
      const edit = queue.undoable(item);
      if (!edit) return;
      // A session of its own, so that history shows the change and its undo.
      patch(edit, { text: edit.before, session: newId(), saves: 0, status: 'waiting', error: undefined });
      schedule(edit, true);
    },
    resolve(item: string, field: Field, choice: 'theirs' | 'mine' | 'both') {
      const edit = find(item, field);
      if (edit?.theirs === undefined) return;
      const { theirs } = edit;
      const text = choice === 'theirs' ? theirs : choice === 'mine' ? edit.text : combine(field, edit.text, theirs);
      const next: Edit = { ...edit, text, base: theirs, before: theirs, theirs: undefined, sent: [], session: newId(), saves: 0,
        open: choice === 'both' || edit.open, status: choice === 'theirs' ? 'saved' : 'waiting' };
      patch(edit, next);
      if (choice !== 'theirs') schedule(next, choice === 'mine');
    },
    /** A fresh read of the canvas. Never touches the text being typed. */
    observe(items: Item[]) {
      for (const item of items) {
        const current = known.get(item.id);
        if (!current || item.revision <= current.revision) continue;
        known.set(item.id, item);
        // A running request finds out from its own answer.
        for (const edit of edits) if (edit.item === item.id && edit.status !== 'saving') settle(edit, item);
      }
    },
    /** Take over text that an earlier page did not get to save. False when a field is already in use. */
    restore(found: Edit[]) {
      if (found.some(edit => find(edit.item, edit.field))) return false;
      edits = [...edits, ...found.map((edit): Edit => ({ ...edit, open: false, ...(edit.status !== 'conflict' && { status: 'waiting' }) }))];
      changed(edits);
      queue.flush();
      return true;
    },
    unsaved: () => edits.filter(unsent),
  };
  return queue;
}
