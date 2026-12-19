function key(spaceId: string): string {
  return `ledger.v2.activity-checkpoint.${spaceId}`;
}

function validSequence(sequence: number): boolean {
  return Number.isSafeInteger(sequence) && sequence > 0;
}

function storedSequence(spaceId: string): number | null {
  const raw = localStorage.getItem(key(spaceId));
  const sequence = Number(raw);
  return validSequence(sequence) && String(sequence) === raw ? sequence : null;
}

export function readCheckpoint(spaceId: string): number | null {
  try {
    return storedSequence(spaceId);
  } catch {
    return null;
  }
}

export function writeCheckpoint(spaceId: string, sequence: number): number | null {
  if (!validSequence(sequence)) return null;
  try {
    // Another tab may have marked a newer page since this drawer opened.
    const saved = storedSequence(spaceId);
    if (saved !== null && saved >= sequence) return saved;
    localStorage.setItem(key(spaceId), String(sequence));
    return sequence;
  } catch {
    return null;
  }
}

export function resetCheckpoint(spaceId: string): boolean {
  try {
    localStorage.removeItem(key(spaceId));
    return true;
  } catch {
    return false;
  }
}

export function isNewActivity(sequence: number, checkpoint: number | null): boolean {
  return checkpoint !== null && validSequence(checkpoint)
    && validSequence(sequence) && sequence > checkpoint;
}
