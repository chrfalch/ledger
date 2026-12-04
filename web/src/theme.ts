export type ThemeChoice = 'system' | 'light' | 'dark';

/** The localStorage key. web/index.html reads it too, before the first paint. */
export const THEME_KEY = 'ledger-theme';

/** The address key. web/index.html reads it too, before the stored choice. */
export const THEME_PARAM = 'theme';

const CHOICES: readonly ThemeChoice[] = ['system', 'light', 'dark'];

export function readChoice(stored: string | null): ThemeChoice {
  return CHOICES.find((choice) => choice === stored) ?? 'system';
}

/** The choice the address names; System is never written, so it names none. */
export function addressChoice(search: string): ThemeChoice | undefined {
  const named = new URLSearchParams(search).get(THEME_PARAM);
  return named === 'light' || named === 'dark' ? named : undefined;
}

export function initialChoice(search: string, stored: string | null): ThemeChoice {
  return addressChoice(search) ?? readChoice(stored);
}

/** `search` with the choice written into it; every other pair stays exactly as written. */
export function withChoice(search: string, choice: ThemeChoice): string {
  const isTheme = (pair: string) => new URLSearchParams(pair).has(THEME_PARAM);
  const pairs = search.replace(/^\?/, '').split('&').filter(Boolean);
  const value = choice === 'system' ? [] : [`${THEME_PARAM}=${choice}`];
  const at = pairs.findIndex(isTheme);
  const kept = pairs.filter((pair) => !isTheme(pair));
  const written = at < 0 ? [...kept, ...value] : [...kept.slice(0, at), ...value, ...kept.slice(at)];
  return written.length ? `?${written.join('&')}` : '';
}

export function nextChoice(choice: ThemeChoice): ThemeChoice {
  return CHOICES[(CHOICES.indexOf(choice) + 1) % CHOICES.length];
}
