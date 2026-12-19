export type SearchEntry = {
  item: { id: string; title: string }
  rows?: readonly { title: string; promoted: boolean }[]
}

type Hit = { id: string; rowTitle?: string }

function normalize(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    .trim().replace(/\s+/g, ' ')
}

export function searchEntries(entries: readonly SearchEntry[], query: string): Hit[] {
  const phrase = normalize(query)
  if (!phrase) return []
  const terms = phrase.split(' ')
  const matches = new Map<string, { rank: number; hit: Hit }>()

  for (const { item, rows } of entries) {
    const { id } = item
    const key = normalize(id)
    const title = normalize(item.title)
    function record(rank: number, hit: Hit) {
      if (rank < (matches.get(id)?.rank ?? Infinity)) matches.set(id, { rank, hit })
    }

    if (key === phrase || title === phrase) record(0, { id })
    else if (title.startsWith(phrase)) record(1, { id })
    else {
      const missing = terms.filter(term => !title.includes(term) && !key.includes(term))
      if (!missing.length) {
        record(2, { id })
        continue
      }
      for (const row of rows ?? []) {
        if (row.promoted) continue
        const label = normalize(row.title)
        if (missing.every(term => label.includes(term))) {
          const rank = label === phrase ? 3 : label.startsWith(phrase) ? 4 : 5
          record(rank, { id, rowTitle: row.title })
        }
      }
    }
  }

  // Stable sort preserves input order for equal scores.
  return [...matches.values()].sort((a, b) => a.rank - b.rank).map(match => match.hit)
}
