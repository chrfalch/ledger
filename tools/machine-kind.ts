/** What a Mac is for: an agent Mac also gets the agent hooks and the agent policy overlay. Set by bin/deploy --kind. */
export const MACHINE_KINDS = ['agent', 'human'] as const;
export type MachineKind = (typeof MACHINE_KINDS)[number];

export const isMachineKind = (value: unknown): value is MachineKind => MACHINE_KINDS.some((kind) => kind === value);
