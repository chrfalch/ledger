import { createHash, createPublicKey, verify } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import type { Proposal, TreeProposal } from '../core/proposal.js';

type WorkspaceRequest = {
  action: 'workspace';
  spaceId: string;
  verb: 'apply' | 'create-tree' | 'update-tree' | 'report' | 'list' | 'tree' | 'inbox' | 'reviews' | 'pr-links' | 'npm-links' | 'reconcile' | 'link' | 'check' | 'stage-v1' | 'import-v1' | 'v1-history' | 'github' | 'workflow' | 'prefs' | 'round' | 'images' | 'saved';
  argument?: string;
  dryRun?: true;
  expiresAt: number;
};

type Grant = { access?: string; spaceId?: string; tree?: boolean; name?: unknown; installation?: unknown; expiresAt: number; publicKey: string };

// The machine a dispatch grant, and that machine's report grant, belong to.
// @ref LLP 0023#the-dispatcher
export const installationPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const grantInstallation = (grant: Grant | undefined) =>
  typeof grant?.installation === 'string' && installationPattern.test(grant.installation) ? grant.installation : undefined;
// Keys that only report or dispatch never plan, whatever their space.
const planning = (grant: Grant | undefined) => grant?.access !== 'machine-report' && grant?.access !== 'dispatch';

export function readGrants(file: string): Record<string, Grant> {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('Invalid grant file');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}

// The grant for a correctly signed command, if `permits` accepts it.
function verified(file: string | undefined, request: IncomingMessage, origin: string, command: unknown,
  permits: (grant: Grant | undefined) => boolean, signed: unknown[] = ['ledger-planning-v1', origin, command]): { keyId: string; grant: Grant } | undefined {
  const keys = request.headersDistinct['x-ledger-key'];
  const signatures = request.headersDistinct['x-ledger-signature'];
  if (!file || keys?.length !== 1 || !/^[a-f0-9]{64}$/.test(keys[0]) ||
      signatures?.length !== 1 || !/^[A-Za-z0-9+/]{86}==$/.test(signatures[0])) return;
  const signature = Buffer.from(signatures[0], 'base64');
  if (signature.toString('base64') !== signatures[0]) return;
  try {
    const grant = readGrants(file)[keys[0]];
    if (!permits(grant) || !Number.isSafeInteger(grant.expiresAt) ||
        grant.expiresAt <= Date.now() || typeof grant.publicKey !== 'string' ||
        !grant.publicKey.startsWith('-----BEGIN PUBLIC KEY-----')) return;
    const key = createPublicKey(grant.publicKey);
    if (key.asymmetricKeyType !== 'ed25519' ||
        createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex') !== keys[0]) return;
    const payload = Buffer.from(JSON.stringify(signed));
    if (verify(null, payload, key, signature)) return { keyId: keys[0], grant };
  } catch {
    // Missing or unreadable grant files and malformed keys all deny the edit.
    return;
  }
}

// A machine key can only report. Its access value matches no planning rule below.
export function signedReport(file: string | undefined, request: IncomingMessage, origin: string,
  spaceId: string, envelope: unknown): { keyId: string; sentAt: number; report: unknown } | undefined {
  const command = (envelope as { command?: Record<string, unknown> })?.command;
  if (!command || Object.keys(envelope as object).length !== 1 || command.action !== 'machine-report' ||
      command.spaceId !== spaceId || typeof command.sentAt !== 'number' || !Number.isSafeInteger(command.sentAt) ||
      Object.keys(command).some(key => !['action', 'spaceId', 'sentAt', 'report'].includes(key))) return;
  const found = verified(file, request, origin, command, grant => grant?.access === 'machine-report');
  return found && { keyId: found.keyId, sentAt: command.sentAt, report: command.report };
}

export type DispatchCommand = { action: 'dispatch'; verb: 'poll' | 'result'; sentAt: number; lookups?: unknown[]; offer?: unknown; result?: unknown };

// A dispatcher's signed poll or result. The grant names its installation and
// its scope: one space, or every space when it has no spaceId. The tag keeps a
// dispatch signature from ever counting as a planning one. The clock check on
// `sentAt` runs in the planning transaction.
// @ref LLP 0023#delivery [implements]
export function signedDispatch(file: string | undefined, request: IncomingMessage, origin: string, envelope: unknown):
  { keyId: string; installation: string; spaceId?: string; command: DispatchCommand } | undefined {
  const command = (envelope as { command?: DispatchCommand })?.command;
  if (!command || typeof command !== 'object' || Object.keys(envelope as object).length !== 1 || command.action !== 'dispatch' ||
      !['poll', 'result'].includes(command.verb) || !('sentAt' in command) ||
      Object.keys(command).some(key => !['action', 'verb', 'sentAt', ...(command.verb === 'poll' ? ['lookups', 'offer'] : ['result'])].includes(key))) return;
  const found = verified(file, request, origin, command, grant => grant?.access === 'dispatch' && !!grantInstallation(grant) &&
    (grant.spaceId === undefined || typeof grant.spaceId === 'string'), ['ledger-dispatch-v1', origin, command]);
  return found && { keyId: found.keyId, installation: grantInstallation(found.grant)!,
    ...(found.grant.spaceId !== undefined && { spaceId: found.grant.spaceId }), command };
}

export type SignedImage = { action: 'add-image'; spaceId: string; taskId: string; operation: string;
  caption?: string; sha256: string; size: number; expiresAt: number };

// The body is streamed, so the signature covers its hash and length along with
// the method and path. `at` is when the headers arrived: a long upload may
// outlast its request, while a revoked grant still stops it.
// @ref LLP 0022#agents [implements]
export function signedImage(file: string | undefined, request: IncomingMessage, origin: string,
  spaceId: string, taskId: string, command: unknown, at: number): SignedImage | undefined {
  const c = command as SignedImage;
  if (!c || c.action !== 'add-image' || c.spaceId !== spaceId || c.taskId !== taskId ||
      Object.keys(c).some(key => !['action', 'spaceId', 'taskId', 'operation', 'caption', 'sha256', 'size', 'expiresAt'].includes(key)) ||
      typeof c.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(c.sha256) || !Number.isSafeInteger(c.size) || c.size < 1 ||
      !Number.isSafeInteger(c.expiresAt) || c.expiresAt <= at || c.expiresAt > at + 120_000) return;
  return verified(file, request, origin, command, grant => grant?.access === 'all-spaces' && grant.spaceId === undefined,
    ['ledger-image-v1', origin, request.method, request.url, command]) && c;
}

// Load inside the planning transaction, including on retries. The host can
// replace the file atomically to revoke an installation without a restart.
export function signedProposal(file: string | undefined, request: IncomingMessage, origin: string,
  spaceId: string, envelope: unknown): Proposal | TreeProposal | WorkspaceRequest | undefined {
  const command = (envelope as { command?: Proposal | TreeProposal | WorkspaceRequest })?.command;
  const tree = command?.action === 'create-tree' || command?.action === 'update-tree';
  if (!command || (!tree && command.action !== 'apply-proposal' && command.action !== 'workspace') || command.spaceId !== spaceId ||
      (command.action !== 'workspace' && 'dryRun' in command) || Object.keys(envelope as object).length !== 1) return;
  return verified(file, request, origin, command, grant => {
    if (!planning(grant)) return false;
    const full = grant?.access === 'all-spaces' && grant.spaceId === undefined;
    if (!full && (command.action === 'workspace' || grant?.spaceId !== spaceId || (tree && grant.tree !== true))) return false;
    if (command.action === 'workspace') {
      const now = Date.now();
      if (!['apply', 'create-tree', 'update-tree', 'report', 'list', 'tree', 'inbox', 'reviews', 'pr-links', 'npm-links', 'reconcile', 'link', 'check', 'stage-v1', 'import-v1', 'v1-history', 'github', 'workflow', 'prefs', 'round', 'images', 'saved'].includes(command.verb) ||
          (command.argument !== undefined && typeof command.argument !== 'string') ||
          (command.dryRun !== undefined && (command.dryRun !== true ||
            !['apply', 'report', 'create-tree', 'update-tree', 'import-v1', 'github', 'saved'].includes(command.verb))) ||
          Object.keys(command).some(key => !['action', 'spaceId', 'verb', 'argument', 'expiresAt', 'dryRun'].includes(key)) ||
          !Number.isSafeInteger(command.expiresAt) || command.expiresAt <= now || command.expiresAt > now + 120_000) return false;
    }
    return true;
  }) && command;
}
