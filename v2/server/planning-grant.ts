import { createHash, createPublicKey, verify } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { Proposal, TreeProposal } from '../core/proposal.js';

// Load inside the planning transaction, including on retries. The host can
// replace the file atomically to revoke an installation without a restart.
export function signedProposal(file: string | undefined, request: IncomingMessage, origin: string,
  spaceId: string, envelope: unknown): Proposal | TreeProposal | undefined {
  const keys = request.headersDistinct['x-ledger-key'];
  const signatures = request.headersDistinct['x-ledger-signature'];
  if (!file || keys?.length !== 1 || !/^[a-f0-9]{64}$/.test(keys[0]) ||
      signatures?.length !== 1 || !/^[A-Za-z0-9+/]{86}==$/.test(signatures[0])) return;
  const signature = Buffer.from(signatures[0], 'base64');
  if (signature.toString('base64') !== signatures[0]) return;
  const command = (envelope as { command?: Proposal | TreeProposal })?.command;
  const tree = command?.action === 'create-tree' || command?.action === 'update-tree';
  if (!command || (!tree && command.action !== 'apply-proposal') || command.spaceId !== spaceId ||
      Object.keys(envelope as object).length !== 1) return;
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let grant;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 1024 * 1024) return;
      grant = JSON.parse(readFileSync(fd, 'utf8'))[keys[0]];
    } finally {
      closeSync(fd);
    }
    if (grant?.spaceId !== spaceId || (tree && grant.tree !== true) || !Number.isSafeInteger(grant.expiresAt) ||
        grant.expiresAt <= Date.now() || typeof grant.publicKey !== 'string' ||
        !grant.publicKey.startsWith('-----BEGIN PUBLIC KEY-----')) return;
    const key = createPublicKey(grant.publicKey);
    if (key.asymmetricKeyType !== 'ed25519' ||
        createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex') !== keys[0]) return;
    const payload = Buffer.from(JSON.stringify(['ledger-planning-v1', origin, command]));
    if (verify(null, payload, key, signature)) return command;
  } catch {
    // Missing or unreadable grant files and malformed keys all deny the edit.
    return;
  }
}
