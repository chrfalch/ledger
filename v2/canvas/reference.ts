import type { Item } from '../core/planning.js';

// The reference grants nothing by itself.
export const taskReference = (spaceId: string, item: Pick<Item, 'id' | 'title' | 'revision'>) => [
  `Space ID: ${spaceId}`, `Item ID: ${item.id}`,
  `Title: ${JSON.stringify(item.title)}`, `Item revision: ${item.revision}`,
].join('\n');
