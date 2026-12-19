import { runReporter, type ReporterOptions } from '../reporter/index.js';
import { HeartbeatHub, Rejected } from './hub.js';

// Serve does not loop back to its own machine. Keep the local reporter
// inside the trusted hub and use the same validation and durable counters.
export function runLocalReporter(hub: HeartbeatHub, options: Omit<ReporterOptions, 'fetch'>) {
  if (options.config.machine !== 'm5-1') throw Error('Expected the hub machine');
  return runReporter({
    ...options,
    fetch: async (_, init) => {
      try {
        const receipt = hub.accept('local-m5-1', options.config.token, JSON.parse(String(init?.body)));
        return Response.json(receipt);
      } catch (error) {
        if (error instanceof Rejected) return new Response(null, { status: error.status });
        throw error;
      }
    },
  });
}
