// View settings belong to one browser and space. Shared task placements stay
// in the planning log and are never accepted through this channel.
export type FilterLayout = [id: string, x: number, y: number][];
export const cardStates = ['idea', 'template', 'planned', 'working', 'review', 'waiting', 'blocked', 'deferred', 'verified', 'skipped', 'archived', 'abandoned'] as const;
export const defaultStates = cardStates.filter(state => state !== 'archived' && state !== 'abandoned');
export type Preferences = {
  stateVersion?: 2 | 3 | 4;
  flow?: boolean;
  flowCamera?: Preferences['camera'];
  filterLayout?: FilterLayout;
  camera?: { x: number; y: number; zoom: number };
  states: string[];
  collapsed: boolean;
  related?: string;
  selected?: string;
  panel?: 'machines' | 'activity';
};

export function validPreferences(value: unknown): value is Preferences {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['stateVersion', 'flow', 'flowCamera', 'filterLayout', 'camera', 'states', 'collapsed', 'related', 'selected', 'panel'].includes(key))) return false;
  const { filterLayout, camera, flow, flowCamera, states, collapsed, related, selected, panel } = value as Preferences;
  const known: readonly string[] = cardStates;
  if ('stateVersion' in value && ![2, 3, 4].some(version => version === value.stateVersion)) return false;
  return typeof collapsed === 'boolean' && Array.isArray(states) && states.every(s => known.includes(s))
    && (filterLayout === undefined || (Array.isArray(filterLayout)
      && states.length < known.length && filterLayout.every(point => Array.isArray(point) && point.length === 3
        && typeof point[0] === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(point[0])
        && [point[1], point[2]].every(n => Number.isFinite(n) && Math.abs(n) <= 1e8))
      && new Set(filterLayout.map(point => point[0])).size === filterLayout.length))
    && new Set(states).size === states.length
    && (related === undefined || (typeof related === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(related)))
    && (selected === undefined || (panel === undefined && typeof selected === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(selected)))
    && (panel === undefined || panel === 'machines' || panel === 'activity')
    && (flow === undefined || typeof flow === 'boolean')
    && [camera, flowCamera].every(camera => camera === undefined || (camera !== null && typeof camera === 'object' && Object.keys(camera).length === 3
      && [camera.x, camera.y, camera.zoom].every(Number.isFinite)
      && Math.abs(camera.x) <= 1e8 && Math.abs(camera.y) <= 1e8 && camera.zoom >= .01 && camera.zoom <= 2));
}
