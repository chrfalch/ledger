import { useEffect } from 'react';
import { serializeAddress, type Address, type AddressRepo } from './urlstate.ts';

/** Keeps the page address in step with what the page shows, replacing the history entry rather than adding one. */
export function useAddress(address: Address, repos: AddressRepo[]) {
  // No dependencies: the address is a new object every render, and an unchanged one replaces nothing.
  useEffect(() => {
    const search = location.search;
    const next = serializeAddress(address, search, repos);
    if (next === search) return;
    // Safari throws once the address is replaced too often in a short time; the page works on without it.
    try {
      history.replaceState(history.state, '', `${location.pathname}${next}${location.hash}`);
    } catch {}
  });
}
