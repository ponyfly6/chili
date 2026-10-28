# Chili CLI automation

Pass a prompt for a single task, or omit it for the interactive REPL. Put options
before the first positional prompt word; subsequent words remain prompt text.

```sh
bun run chili -- --json --cwd /path/to/repo "Fix the failing test"
bun run chili -- --json --resume session_example "Continue"
```

For a task, `--json` writes JSON Lines to stdout. Each progress record has
`{"type":"event","event":...}` and reuses a subset of the existing runtime
events: turn lifecycle, retry/compaction/guard progress, and tool status changes.
Tool inputs, tool output bodies, model request audit data, provider identities,
prompts, and reasoning are omitted. Progress is not a complete session replay.

The last line is one `type: "result"` record, emitted after host cleanup:

```json
{"type":"result","sessionId":"session_example","status":"completed","exitCode":0,"text":"The test now passes.","turnCount":2,"finishReason":"stop"}
```

`text` is the last root assistant message's final-answer text, or its text blocks
when the provider does not label phases. Failed/cancelled tasks may contain partial
text. The result includes `error` when available and `signal` for CLI signal
cancellation. Final text retention is bounded to 1,000,000 JavaScript string code
units and 1,024 parts; exceeding it sets `outputTruncated: true` and a nonzero exit.
Diagnostics remain on stderr. Supported read commands keep their existing JSON
format. `--json` without a task prompt is rejected rather than opening a REPL.

| Exit | Task result |
| --- | --- |
| 0 | Completed |
| 1 | Failed, invalid arguments, or startup/cleanup failure |
| 2 | Maximum continuation turns exhausted |
| 3 | Model output limit or truncated final output |
| 130 | Cancelled / SIGINT |
| 143 | SIGTERM |

These exits apply to plain-text and JSON tasks. A failed interactive turn prints
its diagnostic and leaves the REPL available for the next input. SIGINT cancels
the current interactive turn; SIGTERM shuts down the CLI.

Consumers must check both the process exit and terminal result. Argument errors,
forced termination, or a broken output pipe can end the process before a result
is available; absence of a result never establishes success. This mode provides
a structured task envelope, not a JSON-schema constraint on the model's answer.
