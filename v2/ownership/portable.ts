// Signed file exchange for isolated rehearsals. There is deliberately no
// command to enrol a production identity or attest operator presence.
import { createHash, createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { nextWork } from './tree.js';
import { apply, initialise, inspect, publicKey, request } from './signed.js';

function read(file: string, secret = false) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.size > 4 * 1024 * 1024 ||
        (secret && (s.mode & 0o077 || s.uid !== process.getuid?.()))) throw Error('Invalid file');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}
const json = (file: string) => JSON.parse(read(file));
const key = (file: string) => createPrivateKey(read(file, true));

function run([verb, ...args]: string[]) {
  if (verb === 'key' && args.length === 1) {
    const { privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(args[0], privateKey.export({ format: 'pem', type: 'pkcs8' }), { flag: 'wx', mode: 0o600 });
    return { publicKey: publicKey(privateKey) };
  }
  if (verb === 'init' && args.length === 3)
    return initialise(args[0], json(args[2]), key(args[1]));
  if ((verb === 'preview-transfer' && args.length === 3) || (verb === 'confirm-transfer' && args.length === 5)) {
    const [pin, readPath, replyPath, session, confirmation] = args;
    const address = json(pin);
    const packet = json(readPath);
    const { view } = inspect(packet, json(replyPath), address);
    const [, input] = JSON.parse(packet.body);
    if (input.edit !== null || input.expires <= Date.now() || input.actor === view.owner || input.actor === 'operator')
      throw Error('Fresh read from incoming agent required');
    const proposal = { root: view.root, repositories: view.repositories, from: view.owner, to: input.actor,
      revision: view.revision, generation: view.generation, expires: input.expires, operation: input.operation };
    const digest = createHash('sha256').update(JSON.stringify([input.incarnation, input.hub, proposal])).digest('hex');
    if (verb === 'preview-transfer') return { ...proposal, digest };
    if (confirmation !== digest) throw Error('Changed transfer');
    return request(address, input.actor, key(session), { revision: view.revision, generation: view.generation,
      action: 'transfer', args: [view.owner, input.actor, 'confirmed-in-conversation'] }, input.expires - 120_000, digest);
  }
  if (verb === 'request' && (args.length === 3 || args.length === 4)) {
    const [address, actor, file, edit] = args;
    if (actor === 'operator') throw Error('Unsupported role');
    const change = edit ? json(edit) : null;
    if (change?.action === 'transfer') throw Error('Preview and confirm the transfer');
    return request(json(address), actor, key(file), change);
  }
  if (verb === 'receive' && args.length === 4) {
    const [file, secret, roster, packet] = args;
    return apply(file, key(secret), json(packet), {
      conversationalSuccessor(_address, actor, enrolled) {
        const { conversationalSuccessors, members } = json(roster);
        return Array.isArray(conversationalSuccessors) && conversationalSuccessors.includes(actor) && members[actor] === enrolled;
      },
      active(actor, enrolled) {
        const { members } = json(roster);
        return Object.hasOwn(members, actor) && members[actor] === enrolled;
      },
    });
  }
  if (verb === 'check-in' && args.length === 3) {
    const packet = json(args[1]);
    const { view } = inspect(packet, json(args[2]), json(args[0]));
    const [, sent] = JSON.parse(packet.body);
    const now = Date.now();
    if (sent.edit !== null || sent.expires <= now) throw Error('Fresh read required');
    const budget = view.deadline;
    return {
      root: view.root, owner: view.owner, generation: view.generation, revision: view.revision,
      work: nextWork(view, now),
      lost: view.lost, paused: view.paused, checkpoint: view.checkpoint?.args ?? null,
      resumedAtRevision: view.resumed?.revision ?? null,
      budget: budget ? { ...budget, remainingMs: Math.max(0, budget.deadline - now),
        overrunMs: Math.max(0, now - budget.deadline) } : null,
      needsAck: view.pending.filter(i => i.needsAck).map(i => i.instruction),
      unanswered: view.unanswered, unconsumed: view.unconsumed,
      held: view.handoffs.filter(h => !h.resolution).map(h => h.intent.operation),
    };
  }
  if (verb === 'inspect' && args.length === 3)
    return inspect(json(args[1]), json(args[2]), json(args[0]));
  throw Error('Invalid arguments');
}

try {
  console.log(JSON.stringify(run(process.argv.slice(2))));
} catch {
  console.error('Ownership request refused. Check the pinned address, roster, keys, revision, generation and scope. Re-read before changing a request.');
  process.exitCode = 1;
}
