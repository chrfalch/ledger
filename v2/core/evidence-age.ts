// Wording for the age of recorded evidence. Compute it only when showing a
// result. Stored reasons and anything compared must not change with time.
export function ago(at: number, now = Date.now()) {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return 'less than a minute ago';
  if (minutes < 60) return minutes + ' min ago';
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? hours + ' h ago' : Math.floor(hours / 24) + ' days ago';
}

export const notMerged = (at: number, now = Date.now()) => 'Not merged at last check, ' + ago(at, now);
