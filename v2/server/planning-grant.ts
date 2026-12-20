import { createHash, createPublicKey, verify } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { Proposal, TreeProposal } from '../core/proposal.js';

type WorkspaceRequest = {
  action: 'workspace';
  spaceId: string;
  verb: 'apply' | 'create-tree' | 'update-tree' | 'report' | 'list' | 'tree' | 'reviews' | 'pr-links' | 'npm-links' | 'reconcile' | 'link' | 'check' | 'stage-v1' | 'import-v1' | 'v1-history' | 'github' | 'workflow' | 'prefs' | 'round';
  argument?: string;
  dryRun?: true;
  expiresAt: number;
};

// Load inside the planning transaction, including on retries. The host can
// replace the file atomically to revoke an installation without a restart.
export function signedProposal(file: string | undefined, request: IncomingMessage, origin: string,
  spaceId: string, envelope: unknown): Proposal | TreeProposal | WorkspaceRequest | undefined {
  const keys = request.headersDistinct['x-ledger-key'];
  const signatures = request.headersDistinct['x-ledger-signature'];
  if (!file || keys?.length !== 1 || !/^[a-f0-9]{64}$/.test(keys[0]) ||
      signatures?.length !== 1 || !/^[A-Za-z0-9+/]{86}==$/.test(signatures[0])) return;
  const signature = Buffer.from(signatures[0], 'base64');
  if (signature.toString('base64') !== signatures[0]) return;
  const command = (envelope as { command?: Proposal | TreeProposal | WorkspaceRequest })?.command;
  const tree = command?.action === 'create-tree' || command?.action === 'update-tree';
  if (!command || (!tree && command.action !== 'apply-proposal' && command.action !== 'workspace') || command.spaceId !== spaceId ||
      (command.action !== 'workspace' && 'dryRun' in command) || Object.keys(envelope as object).length !== 1) return;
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
    const full = grant?.access === 'all-spaces' && grant.spaceId === undefined;
    if (!full && (command.action === 'workspace' || grant?.spaceId !== spaceId || (tree && grant.tree !== true))) return;
    if (command.action === 'workspace') {
      const now = Date.now();
      if (!['apply', 'create-tree', 'update-tree', 'report', 'list', 'tree', 'reviews', 'pr-links', 'npm-links', 'reconcile', 'link', 'check', 'stage-v1', 'import-v1', 'v1-history', 'github', 'workflow', 'prefs', 'round'].includes(command.verb) ||
          (command.argument !== undefined && typeof command.argument !== 'string') ||
          (command.dryRun !== undefined && (command.dryRun !== true ||
            !['apply', 'report', 'create-tree', 'update-tree', 'import-v1', 'github'].includes(command.verb))) ||
          Object.keys(command).some(key => !['action', 'spaceId', 'verb', 'argument', 'expiresAt', 'dryRun'].includes(key)) ||
          !Number.isSafeInteger(command.expiresAt) || command.expiresAt <= now || command.expiresAt > now + 120_000) return;
    }
    if (!Number.isSafeInteger(grant.expiresAt) ||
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
