---
needs: codex
---

# Waiting for Codex

Read when a Codex wrapper agent starts Codex.

A Codex run often takes longer than Bash's 10-minute foreground limit.
`codex-run` runs Codex apart from your shell, so Codex keeps going if your
shell is stopped, and you wait for it in steps that fit in one Bash call.

1. Write the prompt to a file. Never run `codex` directly.
2. Start Codex with the `codex-run start <prompt-file> -- <codex args>` line your
   agent file gives. It passes the prompt on stdin, prints the run directory
   `<dir>`, and returns at once.
3. Run `codex-run wait --wait 540 <dir>` as a normal foreground Bash call with
   `timeout: 600000`. It waits up to 9 minutes, then prints `state:`, the exit
   status and the last 40 lines of output.
4. While it prints `state: running`, run it again. Never end your turn while
   the state is running.
5. On `state: done`, read `tail -n 200 <dir>/output`. The file holds the whole
   Codex transcript, and the answer is at its end. Read further back only if
   the answer starts earlier; never read the whole file.
6. On `failed` or `killed`, Codex did not finish. Report blocked, with the
   output tail that `codex-run wait` printed.
