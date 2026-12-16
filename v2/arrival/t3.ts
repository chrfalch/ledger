import { verify, type KeyObject } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ArrivalAdapter, LaunchRequest } from './index.js';

type Signed = Readonly<{ body: string; signature: Buffer }>;

// Synthetic authorities for the W1a experiment. Neither signature is available
// from the installed T3 read tools. Do not sign a reconstructed thread search.
export interface FixtureAuthorities {
  creationKey: KeyObject;
  runtimeKey: KeyObject;
  lookup(environmentId: string, clientRequestId: string): Signed | undefined;
  runtime(environmentId: string, threadId: string, runId: string): Signed | undefined;
}

function authenticated(key: KeyObject, evidence?: Signed) {
  if (!evidence) return;
  const { body, signature } = evidence;
  if (typeof body !== 'string' || !Buffer.isBuffer(signature)) return;
  const bytes = Buffer.from(body);
  if (bytes.toString() !== body || !verify(null, bytes, key, signature)) return;
  return JSON.parse(body);
}

export class T3ArrivalVerifier implements ArrivalAdapter {
  readonly #source?: FixtureAuthorities;

  constructor(fixture?: FixtureAuthorities) {
    if (fixture) {
      const { creationKey, runtimeKey } = fixture;
      if ([creationKey, runtimeKey].some(key => key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') ||
          creationKey.equals(runtimeKey)) throw new Error('Expected independent Ed25519 public keys');
      this.#source = {
        creationKey, runtimeKey,
        lookup: (...args) => fixture.lookup(...args),
        runtime: (...args) => fixture.runtime(...args),
      };
    }
  }

  supports({ binding, runtimeMode }: LaunchRequest) {
    return !!this.#source && !!binding && isAbsolute(binding.projectRoot) && runtimeMode === 'approval-required';
  }

  resolve(request: LaunchRequest) {
    const { binding } = request;
    const source = this.#source;
    if (!source || !binding || !this.supports(request)) return;
    const { environmentId, clientRequestId } = binding;
    try {
      const mapping = authenticated(source.creationKey, source.lookup(environmentId, clientRequestId));
      const { threadId, firstRunId: runId } = mapping?.launches?.[0] ?? {};
      if (typeof threadId !== 'string' || !threadId.trim() || typeof runId !== 'string' || !runId.trim()) return;
      if (!isDeepStrictEqual(mapping, {
        kind: 'w1a.creation', complete: true,
        launches: [{ request, threadId, firstRunId: runId, firstMessageDigest: request.firstMessageDigest }],
      })) return;

      // The fixture's restricted profile is deliberately explicit. A mode on
      // the thread or a worker's self-report cannot prove effective settings.
      const runtime = authenticated(source.runtimeKey, source.runtime(environmentId, threadId, runId));
      if (!isDeepStrictEqual(runtime, {
        kind: 'w1a.effective', environmentId, clientRequestId, threadId, runId,
        target: request.target, projectId: request.projectId, projectRoot: binding.projectRoot,
        provider: request.provider, providerInstanceId: request.providerInstance,
        subscriptionId: request.subscriptionId, executedModel: request.model,
        reasoningEffort: request.reasoningEffort, runtimeMode: request.runtimeMode,
        sandbox: 'read-only', network: 'restricted',
      })) return;
      return { threadId, runId };
    } catch {
      // A failed read or malformed response leaves the pickup uncertain.
      return;
    }
  }
}
