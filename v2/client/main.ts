import { run, usage } from './cli.js';
import { Rejected, UnknownOutcome } from './fixture.js';

const args = process.argv.slice(2);
if (!args.length || (args.length === 1 && args[0] === '--help')) {
  console.log(usage);
} else {
  try {
    console.log(JSON.stringify(await run(args), null, 2));
  } catch (error) {
    console.error(JSON.stringify({
      error: error instanceof Error ? error.message : String(error),
      ...(error instanceof Rejected && { status: error.status }),
      ...(error instanceof UnknownOutcome && {
        cause: String(error.cause), spaceId: error.spaceId, command: error.command,
      }),
    }));
    process.exitCode = 1;
  }
}
