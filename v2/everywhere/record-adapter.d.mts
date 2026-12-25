import type { Adapter } from './dispatcher.mjs';
export type RecordedCall = { key: string; repository: string; base: string; branch: string; provider: string; model: string; mode: string;
  digest: string; at: number };
export function recordingAdapter(file: string): Adapter & { calls(): RecordedCall[] };
