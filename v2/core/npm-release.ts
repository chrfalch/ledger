// Public npm registry only. No URLs, aliases, ranges, tags or npmrc resolution.
// Restrict identifiers to modern, URL-safe names. Never silently retarget a link.
export function normalizePackage(name: string) {
  if (typeof name !== 'string' || name.length > 214 ||
      !/^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/.test(name) ||
      name === 'node_modules' || name === 'favicon.ico') throw Error('Expected a public npm package name');
  return name;
}

export function exactVersion(version: string) {
  if (typeof version !== 'string' || version.length > 256) throw Error('Expected an exact npm version');
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?$/.exec(version);
  if (!match || match.slice(1, 4).some(n => !Number.isSafeInteger(Number(n))) ||
      match[4]?.split('.').some(id => /^0\d+$/.test(id))) throw Error('Expected an exact npm version');
  return version;
}
