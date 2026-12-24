// The one set of words for the age of something recorded. Compute it only when
// showing a result. Stored reasons and anything compared must not change with time.
export function ago(at: number, now = Date.now()) {
  const minutes = Math.floor((now - at) / 60_000);
  // Clocks can differ a little. Anything later is not an age.
  if (minutes < -5) return exactTime(at);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return minutes + ' min ago';
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? hours + ' h ago' : Math.floor(hours / 24) + ' days ago';
}

/** "Wed 23 Dec 2026, 21:36:25" in local time. */
export function exactTime(at: number) {
  const date = new Date(at);
  const day = date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  return day.replace(',', '') + ', ' + date.toLocaleTimeString('en-GB');
}

export const notMerged = (at: number, now = Date.now()) => 'Not merged at last check, ' + ago(at, now);
