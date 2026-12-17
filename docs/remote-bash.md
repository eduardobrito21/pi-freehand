# Remote bash for a server-side harness

Design notes, not implemented. The goal is to run FREEHAND on a server whose `bash` executes in a remote sandbox (microVM or EC2) while the model's context lives in the server's database. This covers the bash side; the context budget rule it uses is described in the README under "Future work: context budget and output cap".

## What Pi gives you, and where it stops

Pi's bash tool is two layers.

**1. Execution: `BashOperations`.** This is Pi's plug point for other shells (`src/core/tools/bash.ts`):

```ts
interface BashOperations {
  exec(
    command: string,
    cwd: string,
    options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv },
  ): Promise<{ exitCode: number | null }>; // report signal kills as 128 + signal
}
```

Stream output through `onData`, honor `signal` and `timeout`, return the exit code. Pass it as `createBashToolDefinition(cwd, { operations })` and the remote shell works.

**2. The tool around it: truncation.** `execute()` buffers output with Pi's fixed limits (`DEFAULT_MAX_BYTES = 50 KB`, `DEFAULT_MAX_LINES = 2000`, in `truncate.ts`). These aren't configurable: they're in neither the settings nor `BashToolOptions`, and the bash tool builds its `OutputAccumulator` with defaults.

When output is truncated, Pi writes the full output to a temp file **on the machine running the harness** and tells the model the path. With remote execution that machine is the server, but the model's `bash` runs in the sandbox, so the path it's given is one it can't open.

So layer 1 alone isn't enough: the remote version needs its own tool.

## The tool to build

One `bash` tool that owns remote execution and output capping:

- **Execution:** a `BashOperations` implementation against the sandbox (SSH, or the sandbox's own exec API), passing `timeout` and `signal` through. The model sets the timeout per call: default 120 s, max 86,400 s.
- **Output cap from headroom, not a fixed size:** `max_result = window - used - reserve`, where `reserve` is the model's max output tokens plus a small margin, so the model can still reply or call `context` after a big result. Count tokens conservatively (chars / 3). Early in a session the cap is effectively off.
- **Spill on the sandbox side:** wrap the command so the sandbox writes the full output itself, e.g. `{ <cmd>; } > /tmp/out/<call-id> 2>&1` while also streaming it back. When the cap fires, return head + tail + that path. The path is valid where the model can `grep` / `sed` it. Storing a copy in the server DB too is fine for audit, but the model can only read it back through a tool.
- **Report when the cap fires,** in the result and the meter: `result spilled: ~182k tokens > ~41k free, full output at /tmp/out/<id>`.
- **Long commands survive server restarts:** start the command detached in the sandbox under a job ID (the call ID), and stream from it. If the server restarts mid-command, reattach by job ID and keep reading, instead of re-running it (a retried non-idempotent command does damage) or reporting it as failed while it keeps running. With pi-durable, this maps to parking the tool call and waking it when the job finishes.

Pi exports what this needs: `BashOperations`, `createLocalBashOperations` (a reference implementation), and `truncateHead` / `truncateTail`, which accept `maxBytes` / `maxLines`. `OutputAccumulator` isn't exported, so the tool buffers output itself.

## How the concerns split

| Concern | Owner | Where it lives |
|---|---|---|
| Running commands remotely, timeouts, reattach | harness | `bash` tool (`BashOperations` + job IDs) |
| Context budget: window, reserve, per-result cap, spill | harness, mechanical | `bash` tool + meter |
| What stays in context | model, judgment | `context` tool (v2's `memory`, renamed) |
| Full history for audit and replay | harness | session log (pi-durable), never sent to the model |

## Evidence behind the cap

From the benchmark runs (grok-4.7, 500k window):

- The thing that swung cost most was whether the model dumped a large file into context early: $0.14 vs $0.33 per run for the same task and the same score. A per-result cap decides this, in either harness.
- Peak usage was ~50k of 500k tokens. Pi never auto-compacted, and the FREEHAND model never pruned. Neither context mechanism was exercised.
- The paper's harness doesn't cap output and relies on the model to trim it. A cap based on headroom keeps that behaviour while the context has room, and prevents the next request from failing when it doesn't.
