import { useEffect, useState, type ReactNode } from 'react';
import { initialChoice, nextChoice, THEME_KEY, withChoice, type ThemeChoice } from './theme.ts';

function stored() {
  try {
    return localStorage.getItem(THEME_KEY);
  } catch {
    return null;
  }
}

const loadedChoice = () => initialChoice(location.search, stored());

function storeChoice(choice: ThemeChoice) {
  try {
    localStorage.setItem(THEME_KEY, choice);
  } catch {
    // Blocked storage still keeps the choice until the page closes.
  }
}

function writeToAddress(choice: ThemeChoice) {
  try {
    const search = location.search;
    const next = withChoice(search, choice);
    if (next !== search) history.replaceState(history.state, '', `${location.pathname}${next}${location.hash}`);
  } catch {}
}

// a theme in the address wins over the one this browser keeps; System is never written and leaves `data-theme` off so the CSS follows the system itself
export function useTheme() {
  const [choice, setChoice] = useState(loadedChoice);

  useEffect(() => {
    const root = document.documentElement;
    if (choice === 'system') delete root.dataset.theme;
    else root.dataset.theme = choice;
  }, [choice]);

  useEffect(() => {
    const follow = () => setChoice(loadedChoice());
    window.addEventListener('popstate', follow);
    return () => window.removeEventListener('popstate', follow);
  }, []);

  const cycle = () => {
    const next = nextChoice(choice);
    setChoice(next);
    storeChoice(next);
    writeToAddress(next);
  };
  return { choice, cycle };
}

const NAMES: Record<ThemeChoice, string> = { system: 'System', light: 'Light', dark: 'Dark' };

const ICONS: Record<ThemeChoice, ReactNode> = {
  system: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" />
    </>
  ),
  light: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </>
  ),
  dark: <path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7.5 7.5 0 0 0 10.5 10.5z" />,
};

export function ThemeSwitch() {
  const { choice, cycle } = useTheme();
  const label = `Theme: ${NAMES[choice]} (click for ${NAMES[nextChoice(choice)]})`;
  return (
    <button className="theme-switch" aria-label={label} title={label} onClick={cycle}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {ICONS[choice]}
      </svg>
    </button>
  );
}
