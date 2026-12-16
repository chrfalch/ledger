import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';

export interface Config {
  origin: string;
  machine: 'm5-1' | 'm5-2';
  installation: string;
  token: string;
}

export function validateConfig(value: unknown): Config {
  if (!value || typeof value !== 'object') throw Error('Invalid config');
  const { origin, machine, installation, token } = value as Config;
  if (Object.keys(value).length !== 4 ||
      typeof origin !== 'string' ||
      !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2}ts\.net(?::[1-9]\d{0,4})?\/?$/.test(origin) ||
      Number(origin.match(/:(\d+)\/?$/)?.[1] ?? 443) > 65535 ||
      (machine !== 'm5-1' && machine !== 'm5-2') ||
      typeof installation !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(installation) ||
      typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
    throw Error('Invalid config');
  }
  return { origin, machine, installation, token };
}

export function readConfig(path: string): Config {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.uid !== process.geteuid?.() || (file.mode & 0o077) || file.size > 4096) {
      throw Error('Expected a private config file');
    }
    return validateConfig(JSON.parse(readFileSync(fd, 'utf8')));
  } catch {
    throw Error('Cannot read private reporter config');
  } finally {
    closeSync(fd);
  }
}
