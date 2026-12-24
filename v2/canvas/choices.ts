import type { PrNode } from '../core/pr-graph.js';

// What a word, a chip or a setting opens. `C` is the change it makes.
export type IconName = 'task' | 'clock' | 'package' | 'branch' | 'check' | 'machines' | 'repository' | 'space' | 'agent' | 'edit';
export type Option<C> = {
  key: string; label: string; hint?: string; icon?: IconName; pull?: PrNode;
  selected?: boolean; danger?: boolean;
  /** Why this cannot be chosen now. */
  blocked?: string;
  change?: C; open?: Menu<C> | Write<C>;
};
export type Menu<C> = { title: string; options: (capabilities: string[]) => Option<C>[]; empty?: string;
  /** The options come from what the machines report. */
  fleet?: boolean;
  /** Offers the text in the search box, when it is not one of the options. */
  typed?: { placeholder: string; option: (text: string) => Option<C> | undefined } };
export type Write<C> = { title: string; label: string; value: string; placeholder: string; max: number;
  /** The change, or what is wrong with the text. */
  change: (text: string) => C | string };
