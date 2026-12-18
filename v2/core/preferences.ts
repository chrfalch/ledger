// View settings belong to one browser and space. Shared task placements stay
// in the planning log and are never accepted through this channel.
export type Preferences = {
  camera?: { x: number; y: number; zoom: number };
  states: string[];
  collapsed: boolean;
  related?: string;
  selected?: string;
  panel?: 'machines' | 'activity';
};

export function validPreferences(value: unknown): value is Preferences {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['camera', 'states', 'collapsed', 'related', 'selected', 'panel'].includes(key))) return false;
  const { camera, states, collapsed, related, selected, panel } = value as Preferences;
  const known = ['idea', 'planned', 'working', 'review', 'blocked', 'deferred', 'verified'];
  return typeof collapsed === 'boolean' && Array.isArray(states) && states.every(s => known.includes(s))
    && new Set(states).size === states.length
    && (related === undefined || (typeof related === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(related)))
    && (selected === undefined || (panel === undefined && typeof selected === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(selected)))
    && (panel === undefined || panel === 'machines' || panel === 'activity')
    && (camera === undefined || (camera !== null && typeof camera === 'object' && Object.keys(camera).length === 3
      && [camera.x, camera.y, camera.zoom].every(Number.isFinite)
      && Math.abs(camera.x) <= 1e8 && Math.abs(camera.y) <= 1e8 && camera.zoom >= .01 && camera.zoom <= 2));
}
