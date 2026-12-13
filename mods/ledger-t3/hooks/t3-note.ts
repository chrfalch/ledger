// Each mod keeps a copy of this file, as a mod may import only its own files; tests/ledger-mod-receipt.test.ts holds the
// copies the same.

/** The note T3 Code puts before a message an agent or a CLI sent: one `[T3 Code: …]` line and one blank line (LLP 0004, "T3's note"). */
const T3_NOTE = /^\[T3 Code: [^\r\n]*\]\r?\n[ \t]*\r?\n/

/** `text` without the T3 note it starts with, if any; nothing else is removed. */
export const withoutT3Note = (text: string): string => text.replace(T3_NOTE, '')
