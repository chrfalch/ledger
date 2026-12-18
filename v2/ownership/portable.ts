// Signed file exchange for isolated rehearsals. There is deliberately no
// command to enrol a production identity or attest operator presence.
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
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
  if (verb === 'request' && (args.length === 3 || args.length === 4)) {
    const [address, actor, file, edit] = args;
    if (actor === 'operator') throw Error('Unsupported role');
    return request(json(address), actor, key(file), edit ? json(edit) : null);
  }
  if (verb === 'receive' && args.length === 4) {
    const [file, secret, roster, packet] = args;
    return apply(file, key(secret), json(packet), {
      active(actor, enrolled) {
        const { members } = json(roster);
        return Object.hasOwn(members, actor) && members[actor] === enrolled;
      },
    });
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
