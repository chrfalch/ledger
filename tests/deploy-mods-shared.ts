import path from 'node:path';
import { REPO } from './helpers.js';

export const DEPLOY = [path.join(REPO, 'bin/deploy')] as const;

export const REPO_ARGUMENT = REPO.replace(/\/+$/, '');

export const LIST_MARKETPLACES = 'plugin marketplace list --json';

export const LIST_PLUGINS = 'plugin list --json';

export const INSTALL_LEDGER = 'plugin install ledger@ledger --scope user';

export const changesState = (call: string): boolean => / (add|install|uninstall) /.test(call);

export const registeredAt = (location: string): string =>
  JSON.stringify([{ name: 'ledger', source: 'directory', path: location, installLocation: location }]);

export const installed = (...plugins: { id: string; scope: string }[]): string => JSON.stringify(plugins);

export const LEDGER_AT_USER = { id: 'ledger@ledger', scope: 'user', installPath: path.join(REPO, 'mods/ledger') };
