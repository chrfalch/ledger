import { parseArgs } from 'node:util';
import { Fixture } from './fixture.js';

export const usage = `Usage: node --import tsx v2/client/main.ts --url http://127.0.0.1:PORT COMMAND

  spaces
  show SPACE
  add-row SPACE PARENT --row ID --title TEXT --operation ID
  promote SPACE PARENT --row ID --revision N --child ID --operation ID --placement-operation ID
  verify SPACE PARENT --row ID --child ID

Use only a trusted disposable planning fixture. Supply the observed row revision.
After a lost reply, check the fixture and reuse all original arguments.`;

function id(value: string | undefined, label: string) {
  if (!value || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw Error('Invalid ' + label + ' ID');
  return value;
}

export async function run(args: string[]) {
  const { positionals, values, tokens } = parseArgs({
    args, allowPositionals: true, tokens: true,
    options: {
      url: { type: 'string' }, title: { type: 'string' }, row: { type: 'string' },
      revision: { type: 'string' }, child: { type: 'string' }, operation: { type: 'string' },
      'placement-operation': { type: 'string' },
    },
  });
  const [action, space, parent] = positionals;
  const fixture = new Fixture(values.url ?? '');

  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) throw Error('Duplicate --' + token.name);
    seen.add(token.name);
  }
  function expect(count: number, ...options: (keyof typeof values)[]) {
    if (positionals.length !== count || seen.size !== options.length + 1 ||
        options.some(key => !seen.has(key))) throw Error(usage);
  }
  switch (action) {
    case 'spaces': expect(1); return fixture.spaces();
    case 'show': expect(2); return fixture.show(id(space, 'space'));
    case 'verify': expect(3, 'row', 'child'); break;
    case 'add-row': expect(3, 'row', 'title', 'operation'); break;
    case 'promote': expect(3, 'row', 'revision', 'child', 'operation', 'placement-operation'); break;
    default: throw Error(usage);
  }
  const spaceId = id(space, 'space');
  const parentId = id(parent, 'parent');
  const rowId = id(values.row, 'row');
  if (action === 'verify') {
    return fixture.verify(spaceId, parentId, rowId, id(values.child, 'child'));
  }
  const operation = id(values.operation, 'operation');
  if (action === 'add-row') {
    const title = values.title;
    if (!title?.trim()) throw Error('Expected a non-empty --title');
    return fixture.write(spaceId, { action: 'create-row', operation, parentId, rowId, title, revision: 0 });
  }
  const revision = Number(values.revision);
  if (!/^[1-9][0-9]*$/.test(values.revision ?? '') || !Number.isSafeInteger(revision)) {
    throw Error('Expected a positive integer --revision');
  }
  const placementOperation = id(values['placement-operation'], 'placement operation');
  if (placementOperation === operation) throw Error('Use two distinct operation IDs');
  return fixture.write(spaceId, {
    action: 'promote-and-place', spaceId, parentId, rowId, revision,
    childId: id(values.child, 'child'), operation, placementOperation,
  });
}
