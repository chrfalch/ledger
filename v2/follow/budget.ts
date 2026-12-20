import { gh } from './github.js';

export const minute = 60_000;
export const hour = minute * 60;
export const budgetHour = 150;
const pointsHour = 200;
const reserve = 1000;
export type Budget = {
  calls: { at: number; points: number; detail?: boolean }[];
  pause: number;
  failures: number;
};

// Reserve before launching gh so a crash cannot reset the rolling budget.
// One serial runner covers scheduled reads, detail queries and manual refresh.
export function limitedRunner(state: Budget, persist: () => void, execute = gh, now = Date.now) {
  const trim = () => {
    state.calls = state.calls.filter((c) => c.at > now() - hour);
  };
  function available() {
    trim();
    return (
      state.pause <= now() &&
      state.calls.length < budgetHour &&
      state.calls.reduce((n, c) => n + c.points, 0) + 5 <= pointsHour
    );
  }
  async function run(args: string[]) {
    if (!available()) throw Error('PR observer paused');
    const detail = !args.some((arg) => arg.startsWith('query=query LedgerBatch('));
    if (detail && state.calls.filter((c) => c.detail).length >= 30) throw Error('Detail budget exhausted');
    const call = { at: now(), points: 5, detail };
    state.calls.push(call);
    persist();
    const query = args.map((a) =>
      a.startsWith('query=')
        ? a.replace(/^(query=query [^{]+\{)/, '$1 ledgerCost: rateLimit { cost remaining resetAt } ')
        : a,
    );
    let raw = '';
    try {
      try {
        raw = await execute([...query, '--include']);
      } catch (e) {
        if (e instanceof Error && 'stdout' in e && typeof e.stdout === 'string') raw = e.stdout;
      }
      const split = raw.search(/\r?\n\r?\n/);
      if (split < 0) throw Error();
      const headers = raw.slice(0, split);
      const header = (name: string) => headers.match(new RegExp('^' + name + ':\\s*([^\\r\\n]+)', 'im'))?.[1];
      const retry = header('retry-after');
      if (retry)
        state.pause = Math.max(
          state.pause,
          Number.isFinite(Number(retry)) ? now() + Number(retry) * 1000 : Date.parse(retry) || now() + minute,
        );
      if (Number(header('x-ratelimit-remaining')) <= reserve)
        state.pause = Math.max(state.pause, Number(header('x-ratelimit-reset')) * 1000 || now() + hour);
      const body = raw.slice(split).trim();
      const parsed = JSON.parse(body);
      const cost = parsed.data?.ledgerCost;
      if (
        !/^HTTP\/\S+ 200\b/.test(headers) ||
        !Number.isSafeInteger(cost?.cost) ||
        cost.cost < 0 ||
        !Number.isSafeInteger(cost.remaining) ||
        !Number.isFinite(Date.parse(cost.resetAt)) ||
        parsed.errors?.some((e: { type?: string }) => e.type === 'RATE_LIMITED')
      )
        throw Error();
      call.points = Math.max(1, cost.cost);
      if (cost.remaining <= reserve) state.pause = Math.max(state.pause, Date.parse(cost.resetAt), now() + minute);
      state.failures = 0;
      return body;
    } catch {
      state.failures = Math.min(7, state.failures + 1);
      state.pause = Math.max(state.pause, now() + Math.min(60, 2 ** (state.failures - 1)) * minute);
      throw Error('PR observer read unavailable');
    } finally {
      persist();
    }
  }
  return { run, available };
}
