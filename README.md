# FREEHAND for Pi

A proof of concept of *FREEHAND: The Bitter Lesson Comes to Agent Harnesses* (arXiv 2612.02442), built as a single [Pi](https://github.com/earendil-works/pi) extension.

The paper's rule: **give the model a shell, its own memory and a meter, and let it decide the rest.**

## Run it

```bash
npm install -g --ignore-scripts @earendil-works/pi-coding-agent   # Pi 1.10+
cd your-project
pi -ne --no-builtin-tools -e /path/to/freehand/index.ts
```

`-ne` stops other extensions from adding prompt text or tools. `--no-builtin-tools` leaves FREEHAND's `bash` as the only tool (the extension also enforces this). Use `/transcript` to print the path of the model's context file.

## How the paper maps onto Pi

| FREEHAND piece | Paper | Here | Pi hook |
|---|---|---|---|
| Prompt | ~200 words describing the runtime, no workflow or reminders | `buildPrompt()`, ~230 words. AGENTS.md, skills and tool guidelines are dropped | `before_agent_start` → `systemPrompt` |
| Shell | One bash tool, model sets each timeout (default 120 s, max 86 400 s) | Pi's own bash (streaming, process-tree kill, renderer), wrapped with that timeout policy | `registerTool("bash")` + `setActiveTools(["bash"])` |
| Memory | History is an editable `transcript.json`; the model can prune, condense, insert images | `.freehand/<session>/transcript.json`. Before every request the harness reads it, appends new messages, saves it, and sends exactly that | `context` |
| Meter | One line per turn: context size, tokens, cost, elapsed, no advice | `[freehand] context ~X/Y (Z%) · tokens in … · cost $… · elapsed …`, appended to the newest message | `context` |
| No presets | No auto-compaction | Threshold compaction is cancelled. `/compact` still works for the user | `session_before_compact` |

## How the memory loop works

1. Pi keeps its normal, append-only session log. That is the audit trail, and the model never edits it.
2. On each request, the extension finds the last Pi message it has already copied (`lastSeenKey`), appends everything after it to `transcript.json`, adds the meter to the newest message, and saves.
3. The model edits the file with ordinary shell tools (`jq`, `python`, `node`, `sed`). Its next request sees exactly the edited file plus whatever happened since.
4. If Pi rewrites history underneath (overflow compaction, `/tree`, fork), the key is no longer found, so the transcript is rebuilt from Pi's view and the model is told.

Safety rails that keep a model-edited file sendable:

- **Validation + last-valid copy.** If the JSON is broken or isn't a message array, it moves to `transcript.invalid.json`, the last valid copy is restored, and the meter says so.
- **Repair on send** (the file itself is not rewritten). System messages and orphan tool results are dropped. Tool calls whose results were deleted get a stub result. A leading non-user message gets a one-line user stub. Providers reject transcripts that break these rules.
- **Images are files.** Inline base64 images are written to `images/<hash>.png` and referenced as `{"type":"image","path":…}`. The model can add its own the same way (screenshots, plots), and the harness inlines them at send time.

## Where this differs from the paper

- **Message format.** The paper stores the provider's native format. This build stores Pi's unified format (`user` / `assistant` with `toolCall` blocks / `toolResult`), because Pi is multi-provider and some transports send only deltas at the payload level. The model gets the same freedom, and one file format works across providers.
- **Output truncation is kept.** Pi's 50 KB / 2 000-line tail cap stays, with the full output saved to a file. The paper doesn't say how it bounds output. Without a cap, one `cat` can overflow the context before the model gets a chance to manage it.
- **Overflow compaction is a safety net.** It only fires on a real provider overflow, and the transcript is rebuilt afterward.
- **Context size is an estimate** (chars/4, plus ~1 600 tokens per image), taken from what is actually sent. The tokens and cost figures are exact provider usage.
- **The prompt is my wording.** The paper's analysis is from the PDF text, and I didn't reproduce its prompt verbatim.
- **No sandbox.** The paper pairs this with OS-level sandboxing and permissions. Run it in a container or devbox.

## Tests

`test/freehand.test.ts` drives a real Pi `AgentSession` with a scripted model (11 tests). It covers the prompt and the single tool, the meter, self-pruning and what the next turn sees, the full log staying intact, broken-file recovery, Pi-only tool details kept out of the file, image externalization, a second prompt building on the edited transcript, timeouts (default, model-set, >24 h rejected), and compaction cancellation.

To run them inside a Pi checkout:

```bash
cp index.ts  <pi>/packages/coding-agent/examples/extensions/freehand/index.ts
cp test/freehand.test.ts         <pi>/packages/coding-agent/test/
cp test/freehand.vitest.config.ts <pi>/packages/coding-agent/
cd <pi>/packages/coding-agent && npx vitest run -c freehand.vitest.config.ts
```

`smoke/scripted-model.ts` runs the same flow through the published `pi` CLI without an API key (see the comment at the top of the file, and pass `</dev/null` in print mode).

## Notes for building this into your own harness

- **The trick is one function.** `projection = repair(file + new messages since lastSeenKey)`, recomputed before every request. Everything else is plumbing.
- **Keep two histories.** One is the model's editable working memory. The other is an immutable log for audit, replay and evals. In a bank, the second one is non-negotiable, and FREEHAND doesn't need to touch it.
- **Prompt cache.** Edits invalidate the cache from the edit point onward. The meter is persisted into the file rather than injected fresh, so unedited prefixes stay cacheable. The paper's ablation (self-managed context: 5–18% cheaper) suggests the model's pruning pays for the misses.
- **Gate by model tier.** The paper's lower-tier results go the other way (first-party harnesses win by 5–7 points). Keep FREEHAND as a mode for frontier models, not the default for every model.
- **Evaluate before deciding.** Run the same task set through your current harness and through this one, and compare pass rate, cost per task and wall time. The meter and Pi's session log give you all three.
