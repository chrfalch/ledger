// Stands in for tools/ledger/cli.ts in a ledger worker, so that a test can stop the worker during a command: `exit`
// ends its thread, and `throw` throws outside the command's promise. Any other command answers at once.
export function runLedger(args) {
  if (args[0] === 'exit') process.exit(3);
  if (args[0] === 'throw') {
    return new Promise(() => {
      setTimeout(() => {
        throw new Error('the stub ledger threw');
      });
    });
  }
  return { code: 0, stdout: `ran ${args.join(' ')}\n`, stderr: '' };
}
