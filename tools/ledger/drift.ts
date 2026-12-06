import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { agentPolicyFile, claudePolicy, hookCommands, readJsonPolicy, RETIRED_ALLOW_RULES } from '../apply-policy.js';
import { commitsAhead, originHead, upstream } from './git.js';
import { ledgerPaths } from './paths.js';
import { readMachineKind } from './settings.js';
import { plural } from './views.js';

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

const LOCAL_RULES_SHOWN = 10;

// Deploy sets these as the policy has them; allow rules merge with your own, so they are checked one by one.
const COMPARED_PERMISSIONS = ['deny', 'ask', 'defaultMode'] as const;

/** The object in the JSON file `file`; an empty one without the file. */
function readJson(home: string, file: string): Json {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const shown = ledgerPaths(home).tilde(file);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${shown} is not valid JSON`);
  }
  if (!isObject(value)) throw new Error(`${shown} holds no JSON object`);
  return value;
}

function allowRules(settings: Json): string[] {
  const allow = isObject(settings.permissions) ? settings.permissions.allow : undefined;
  return Array.isArray(allow) ? allow.filter((rule): rule is string => typeof rule === 'string') : [];
}

/** Whether `live` holds `policy`: each key of a policy object with an equal value, any other policy value equal. */
const applied = (live: unknown, policy: unknown): boolean =>
  isObject(policy) ? isObject(live) && Object.entries(policy).every(([key, value]) => isDeepStrictEqual(live[key], value)) : isDeepStrictEqual(live, policy);

function unlinkedAgentHooks(home: string, repo: string): string[] {
  const folder = path.join(repo, 'hooks/agent');
  const linked = (name: string): boolean => {
    const live = path.join(home, '.claude/hooks', name);
    try {
      return lstatSync(live).isSymbolicLink() && realpathSync(live) === realpathSync(path.join(folder, name));
    } catch {
      return false;
    }
  };
  return readdirSync(folder)
    .filter((name) => name.endsWith('.sh') && !linked(name))
    .sort()
    .map((name) => `agent hook not linked: ${name}`);
}

/** Compares with the upstream ref as last fetched: a check at every session start must not wait on the network. */
function behindOrigin(checkout: string): string[] {
  const ref = upstream(checkout) ?? originHead(checkout);
  const behind = ref === undefined ? undefined : commitsAhead(checkout, 'HEAD', ref);
  return behind ? [`ledger checkout is ${plural(behind, 'commit')} behind ${ref} (as of the last fetch)`] : [];
}

const permissionsOf = (settings: Json): Json => (isObject(settings.permissions) ? settings.permissions : {});

/** The permission modes set on this Mac, but for the one the policy sets. */
function permissionModes(policy: Json, ...files: Json[]): string[] {
  const text = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value));
  const ownMode = (permissions: Json): boolean => Object.hasOwn(permissions, 'defaultMode') && !isDeepStrictEqual(permissions.defaultMode, permissionsOf(policy).defaultMode);
  const lines = files.flatMap((settings) => [
    ...(ownMode(permissionsOf(settings)) ? [`permissions.defaultMode=${text(permissionsOf(settings).defaultMode)}`] : []),
    ...(Object.hasOwn(settings, 'skipDangerousModePermissionPrompt') ? [`skipDangerousModePermissionPrompt=${text(settings.skipDangerousModePermissionPrompt)}`] : []),
  ]);
  return [...new Set(lines)].map((setting) => `permission mode set on this Mac: ${setting}`);
}

function localAllowRules(local: Json, policyRules: readonly string[]): string[] {
  const rules = allowRules(local).filter((rule) => !policyRules.includes(rule));
  const more = rules.length - LOCAL_RULES_SHOWN;
  return [
    ...rules.slice(0, LOCAL_RULES_SHOWN).map((rule) => `local allow rule could move into the policy: ${rule}`),
    ...(more > 0 ? [`and ${plural(more, 'more local allow rule')}`] : []),
  ];
}

/**
 * Where this Mac differs from the Claude policy of `repo` for its machine kind, one line an issue. `checkout` is the
 * ledger checkout whose distance behind origin is named. Reads only; fails for a settings file that is no JSON object.
 */
export function driftIssues(home: string, repo: string, { checkout = repo, retiredAllowRules = RETIRED_ALLOW_RULES }: { checkout?: string; retiredAllowRules?: ReadonlySet<string> } = {}): string[] {
  const kind = readMachineKind(home);
  const policy = claudePolicy(repo, kind);
  const settings = readJson(home, path.join(home, '.claude/settings.json'));
  const local = readJson(home, path.join(home, '.claude/settings.local.json'));
  const policyRules = allowRules(policy);
  const liveRules = allowRules(settings);
  const liveHooks = hookCommands(settings);
  const isLive = (wanted: ReturnType<typeof hookCommands>[number]): boolean =>
    liveHooks.some((hook) => hook.event === wanted.event && hook.matcher === wanted.matcher && hook.command === wanted.command);
  const agentCommands = new Set(hookCommands(readJsonPolicy(agentPolicyFile(repo))).map(({ command }) => command));
  const agentHooks = kind === 'human' ? [...new Set(liveHooks.map(({ command }) => command).filter((command) => agentCommands.has(command)))] : [];
  const livePermissions = permissionsOf(settings);
  const policyPermissions = permissionsOf(policy);
  return [
    ...policyRules.filter((rule) => !liveRules.includes(rule)).map((rule) => `allow rule missing: ${rule}`),
    ...liveRules.filter((rule) => retiredAllowRules.has(rule)).map((rule) => `retired allow rule still present: ${rule}`),
    ...hookCommands(policy).filter((hook) => !isLive(hook)).map(({ event, command }) => `hook missing: ${event} ${command}`),
    ...agentHooks.map((command) => `agent hook present on a non-agent Mac: ${command}`),
    ...Object.entries(policy)
      .filter(([key, value]) => key !== 'hooks' && key !== 'permissions' && !applied(settings[key], value))
      .map(([key]) => `policy not applied: ${key}`),
    ...COMPARED_PERMISSIONS
      .filter((key) => Object.hasOwn(policyPermissions, key) && !isDeepStrictEqual(livePermissions[key], policyPermissions[key]))
      .map((key) => `policy not applied: permissions.${key}`),
    ...(kind === undefined ? ['machine kind not set: run bin/deploy --kind agent or --kind human'] : []),
    ...(kind === 'agent' ? unlinkedAgentHooks(home, repo) : []),
    ...behindOrigin(checkout),
    ...permissionModes(policy, settings, local),
    ...localAllowRules(local, policyRules),
  ];
}

/** driftIssues, or the one line that says why it could not check: the session start hook shows whatever this prints. */
export function driftLines(home: string, repo: string): string[] {
  try {
    return driftIssues(home, repo);
  } catch (error) {
    return [`drift check failed: ${error instanceof Error ? error.message : String(error)}`];
  }
}
