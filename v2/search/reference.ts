export type SubjectRef = { repo: string; number: number; kind?: 'pr' | 'issue' }

const url = /^https:\/\/github\.com\/([^/\s]+\/[^/\s#?]+)\/(pull|issues)\/([1-9]\d*)(?:[/?#]\S*)?$/i
const short = /^(?:([^/\s#]+\/[^/\s#]+))?#([1-9]\d*)$/

// Exact references only. A bare number belongs to the registered repositories
// of this space, so two repositories give two choices instead of a guess.
export function findSubjects(query: string, repositories: readonly string[]): {
  subjects: SubjectRef[]; unregistered?: string
} {
  const text = query.trim()
  const full = url.exec(text)
  const brief = full ? null : short.exec(text)
  const number = Number(full?.[3] ?? brief?.[2])
  if (!Number.isSafeInteger(number)) return { subjects: [] }
  const registered = [...new Set(repositories.map(repo => repo.toLowerCase()))]
  const kind = full && (full[2].toLowerCase() === 'pull' ? 'pr' : 'issue')
  const repo = (full?.[1] ?? brief?.[1])?.toLowerCase()
  if (repo && !registered.includes(repo)) return { subjects: [], unregistered: repo }
  return { subjects: (repo ? [repo] : registered).map(repo => ({ repo, number, ...(kind && { kind }) })) }
}

export const subjectName = ({ repo, number }: SubjectRef) => repo + '#' + number
// GitHub redirects an issue URL to the pull request when the number is one.
export const subjectUrl = ({ repo, number, kind }: SubjectRef) =>
  'https://github.com/' + repo + (kind === 'pr' ? '/pull/' : '/issues/') + number
