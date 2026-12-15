// @ref LLP 0001#4-storage — D75: the dispatch settings every machine shares live in the store, changed in root mode.
import { fail, Failure } from './failure.js';
import { holdsSecret } from './secret-scan.js';
import {
  DISPATCH_HOST_KEYS,
  DISPATCH_KEYS,
  dispatchOrigin,
  isHostLabel,
  parseDispatchSettings,
  type DispatchOrigin,
  type DispatchSettings,
  type DispatchSource,
} from './settings.js';
import type { Fleet } from './store.js';

/** The folder of git storage's clone that holds the fleet settings, and the one file it may hold. */
export const FLEET = 'fleet';
export const FLEET_FILE = `${FLEET}/settings.json`;

/** The `dispatch` settings every machine reads (D75), as `ledger fleet` wrote them: checked, but not filled in with defaults. */
export type FleetSettings = { writtenAt: string; dispatch: Record<string, unknown> };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isTime = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;

export const fleetSettingsJson = ({ writtenAt, dispatch }: FleetSettings): string => `${JSON.stringify({ writtenAt, dispatch }, null, 2)}\n`;

/** The fleet settings `text` holds; undefined for anything else. */
export function parseFleetSettings(text: string): FleetSettings | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(value) || !isTime(value.writtenAt) || !isObject(value.dispatch)) return undefined;
  return { writtenAt: value.writtenAt, dispatch: value.dispatch };
}

/** The fleet settings `text` holds when their dispatch passes the dispatch rules too; undefined for anything else. */
export function checkedFleetSettings(text: string): FleetSettings | undefined {
  const settings = parseFleetSettings(text);
  if (settings === undefined) return undefined;
  try {
    parseDispatchSettings(settings.dispatch, FLEET_FILE);
    return settings;
  } catch (error) {
    if (error instanceof Failure) return undefined;
    throw error;
  }
}

/** Whether the text a store keeps still holds `expected`; true without `expected`, as Fleet.remove then compares nothing. */
export const stillHolds = (text: () => string | undefined, expected: FleetSettings | undefined): boolean => {
  if (expected === undefined) return true;
  const kept = text();
  const settings = kept === undefined ? undefined : parseFleetSettings(kept);
  return settings !== undefined && fleetSettingsJson(settings) === fleetSettingsJson(expected);
};

/** The fleet settings a store read from `location`: undefined for none, and a failure for text that is no fleet settings, so no reader falls back past it unseen. */
export const fleetSettingsIn = (text: string | undefined, location: string): FleetSettings | undefined =>
  text === undefined
    ? undefined
    : (parseFleetSettings(text) ?? fail(`${location} holds no fleet settings: it must be one JSON object with "writtenAt", a time such as ${new Date(0).toISOString()}, and "dispatch", an object. Fix it by hand.`));

/**
 * The text a store keeps for `dispatch` written at `now`. Fails before the store changes anything for a `dispatch` that is
 * no JSON object, for one in which a push scan of git storage would find a secret, with a message that names none of it,
 * and for one that breaks the dispatch rules once read back from its JSON, which turns a Date into a string, so no store
 * holds settings that a dispatch read refuses.
 */
export function fleetSettingsToWrite(dispatch: unknown, now: Date): string {
  if (!isObject(dispatch)) fail('the fleet settings must hold one JSON object as "dispatch"');
  const text = fleetSettingsJson({ writtenAt: now.toISOString(), dispatch });
  if (holdsSecret(FLEET_FILE, text)) fail('the fleet settings look like they hold a secret, which git storage would refuse to push');
  try {
    parseDispatchSettings(parseFleetSettings(text)?.dispatch, 'the fleet settings');
  } catch (error) {
    // Without its closing period, as the failures above: a migrate message goes on after it.
    if (error instanceof Failure) fail(error.message.replace(/\.$/, ''));
    throw error;
  }
  return text;
}

/** Of two copies of the fleet settings that two machines wrote, the one written later; `remote` on a tie. */
export const later = (remote: FleetSettings, local: FleetSettings): FleetSettings => (Date.parse(local.writtenAt) > Date.parse(remote.writtenAt) ? local : remote);

export const SETTABLE = `${DISPATCH_KEYS.join(', ')}, hosts.<host> or hosts.<host>.<${DISPATCH_HOST_KEYS.join('|')}>`;

/** A `ledger fleet` key as a dotted path under "dispatch", which messages print it with, so a key copied from one works. */
export const settingKey = (key: string): string => key.replace(/^dispatch\./, '');

/** The steps of `key`, a dotted path under "dispatch" that names one setting; fails for one that names none. */
function settingPath(key: string): string[] {
  const steps = key.split('.');
  const [top, host, field, ...deeper] = steps;
  const isKey = (keys: readonly string[], step: string): boolean => keys.includes(step);
  const known = isKey(DISPATCH_KEYS, top) && (steps.length === 1 || (top === 'hosts' && isHostLabel(host) && (field === undefined || isKey(DISPATCH_HOST_KEYS, field)) && deeper.length === 0));
  return known ? steps : fail(`"${key}" names no dispatch setting. Name one of ${SETTABLE}.`);
}

/** `dispatch` as an object a setting can be changed in; fails for anything else, as `where` must hold an object there. */
export const dispatchObject = (dispatch: unknown, where: string): Record<string, unknown> =>
  isObject(dispatch) ? dispatch : fail(`"dispatch" in ${where} must be a JSON object, so no setting can be changed in it. Fix it first.`);

const owned = (object: Record<string, unknown>, step: string): unknown => (Object.hasOwn(object, step) ? object[step] : undefined);

/** A copy of `dispatch` with `key` set to `value`, adding each object on the way that is missing. */
export function withSetting(dispatch: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> {
  const steps = settingPath(key);
  const copy = structuredClone(dispatch);
  let object = copy;
  steps.slice(0, -1).forEach((step, index) => {
    const next = owned(object, step) ?? {};
    if (!isObject(next)) fail(`dispatch.${steps.slice(0, index + 1).join('.')} is no JSON object, so it holds no ${steps[index + 1]}. Set it whole instead.`);
    object = object[step] = next;
  });
  object[steps[steps.length - 1]] = value;
  return copy;
}

/** A `ledger fleet set` value; fails for text that is no JSON. */
export function settingValue(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return fail(`${text} is no JSON value. Give one such as true, 4 or '"claude-opus-5-5"', a string with its double quotes.`);
  }
}

/** A copy of `dispatch` without `key`; fails when `key` is not set in it. */
export function withoutSetting(dispatch: Record<string, unknown>, key: string): Record<string, unknown> {
  const steps = settingPath(key);
  const copy = structuredClone(dispatch);
  const object = steps.slice(0, -1).reduce<unknown>((at, step) => (isObject(at) ? owned(at, step) : undefined), copy);
  const last = steps[steps.length - 1];
  if (!isObject(object) || !Object.hasOwn(object, last)) fail(`dispatch.${key} is not set, so there is nothing to unset.`);
  delete object[last];
  return copy;
}

/** A copy of `dispatch` without hosts.<host>.disabled, or without the whole entry when no other host key is left in it. */
export function withoutDisabled(dispatch: Record<string, unknown>, host: string): Record<string, unknown> {
  const hosts = owned(dispatch, 'hosts');
  const entry = isObject(hosts) ? owned(hosts, host) : undefined;
  const keepsEntry = isObject(entry) && DISPATCH_HOST_KEYS.some((key) => key !== 'disabled' && Object.hasOwn(entry, key));
  return withoutSetting(dispatch, keepsEntry ? `hosts.${host}.disabled` : `hosts.${host}`);
}

const isDispatchKey = (key: string): key is (typeof DISPATCH_KEYS)[number] => DISPATCH_KEYS.some((known) => known === key);

/** Of `dispatch`, the settings it names as the dispatch rules read them, not filled in with defaults; fails unless it passes them. */
function checkedDispatch(dispatch: Record<string, unknown>): Record<string, unknown> {
  let checked: DispatchSettings;
  try {
    checked = parseDispatchSettings(dispatch, 'the new fleet settings');
  } catch (error) {
    if (error instanceof Failure) fail(`${error.message} Nothing was written.`);
    throw error;
  }
  // The accounts block as written: its parse adds defaults, and a stored default would hide a later change of it.
  return Object.fromEntries(Object.keys(dispatch).filter(isDispatchKey).map((key) => [key, key === 'accounts' ? dispatch.accounts : checked[key]]));
}

/**
 * Writes to `fleet` what `change` makes of the dispatch settings in effect (dispatchOrigin), as the dispatch rules read
 * them, without defaults or fields they ignore, and gives it. Fails, writing nothing, unless the whole result passes them.
 */
export function changeFleet(home: string, fleet: Fleet, now: Date, change: (dispatch: Record<string, unknown>) => Record<string, unknown>): Record<string, unknown> {
  return fleet.update((kept) => {
    const { dispatch, where } = dispatchOrigin(home, fleet, kept);
    return checkedDispatch(change(dispatchObject(dispatch, where)));
  }, now);
}

/** The dispatch settings in effect as `ledger fleet show` gives them: filled in with defaults, with where they come from. */
export type ShownFleet = { source: DispatchSource; location?: string; writtenAt?: string; dispatch: DispatchSettings };

export function shownFleet({ source, where, writtenAt, dispatch }: DispatchOrigin): ShownFleet {
  return {
    source,
    ...(source === 'defaults' ? {} : { location: where }),
    ...(writtenAt === undefined ? {} : { writtenAt }),
    dispatch: parseDispatchSettings(dispatch, where),
  };
}

export function fleetText({ source, location, writtenAt, dispatch }: ShownFleet, settingsFile: string): string {
  const from: Record<DispatchSource, string> = {
    store: `Dispatch settings from the ledger store, ${location}, written ${writtenAt}:`,
    'local file': `Dispatch settings from "dispatch" in ${location}, as the ledger store holds none:`,
    defaults: `Default dispatch settings, as neither the ledger store nor ${settingsFile} sets any:`,
  };
  return `${from[source]}\n${JSON.stringify(dispatch, null, 2)}`;
}
