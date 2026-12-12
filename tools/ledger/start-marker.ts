/** The `#start:<id>` marker of a first message, as a token of its own. */
export const startMarker = (startId: string): RegExp => new RegExp(`(?<![A-Za-z0-9_-])#start:${startId}(?![A-Za-z0-9_-])`);
