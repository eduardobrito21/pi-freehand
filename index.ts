/**
 * FREEHAND for Pi — a proof of concept of
 * "FREEHAND: The Bitter Lesson Comes to Agent Harnesses" (arXiv 2612.02442)
 * built as a Pi extension.
 *
 * One rule: give the model a shell, its own memory and a meter, and let it decide the rest.
 *
 *   1. Prompt: ~200 words describing the runtime. No workflow, no reminders, no AGENTS.md or skills.
 *   2. Shell:  one `bash` tool; the model sets each command's timeout (default 120 s, max 86 400 s).
 *   3. Memory: the model's context IS an editable transcript.json. Before every request the
 *              harness reads the file, appends new messages, writes it back and sends exactly that.
 *   4. Meter:  one status line after each turn (context size, tokens, cost, elapsed) with no advice.
 *   5. No auto-compaction: threshold compaction is cancelled; the model manages its own context.
 *
 * Usage:
 *   pi --no-builtin-tools --no-extensions -e ./freehand/index.ts
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";
import {
	type ContextEvent,
	createBashToolDefinition,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type AgentMessage = ContextEvent["messages"][number];

export const METER_PREFIX = "[freehand]";
export const DEFAULT_TIMEOUT_S = 120;
export const MAX_TIMEOUT_S = 86_400;
const IMAGE_TOKEN_ESTIMATE = 1_600;
const PRUNED_HEAD = "[Earlier messages were removed from the transcript.]";
const MISSING_RESULT = "[The result of this call was removed from the transcript.]";

const MIME_BY_EXT: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
};
const EXT_BY_MIME: Record<string, string> = Object.fromEntries(
	Object.entries(MIME_BY_EXT).map(([ext, mime]) => [mime, ext]),
);

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

export function buildPrompt(cwd: string, transcriptPath: string): string {
	return `You are working on a computer through a shell. Do the task the user gives you.

Runtime:
- You have one tool, bash. Each call runs in a fresh shell in ${cwd}. You set each call's timeout in seconds (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}). Output longer than 2000 lines or 50KB is cut to its tail, and the full output is saved to a file whose path is given.
- Your context is the file ${transcriptPath} (also in $FREEHAND_TRANSCRIPT): a JSON array of this conversation's messages (user, assistant, toolResult), in order. Before each of your turns the harness reads that file, appends the new messages, and sends you exactly the result. Nothing else is kept for you. You may change it any way you like with bash: delete, shorten or rewrite messages, add notes, or add an image as {"type":"image","path":"..."} inside a message's content. Keep each tool call together with its result, and remove thinking blocks whole rather than editing them. If the file stops being valid, the harness sets it aside and restores the last valid copy.
- The full, unedited history stays in the session log. Editing the transcript changes only what you see.
- After each turn, a line starting with ${METER_PREFIX} reports context size, tokens used, cost and elapsed time.
- Files such as AGENTS.md are not loaded for you.

Date: ${new Date().toISOString().slice(0, 10)}. OS: ${process.platform}.`;
}

// ---------------------------------------------------------------------------
// Transcript helpers (exported for tests)
// ---------------------------------------------------------------------------

type AnyMessage = AgentMessage & { role: string; content?: unknown; timestamp?: number; toolCallId?: string };
type Block = { type: string; [k: string]: unknown };

export function messageKey(m: AnyMessage): string {
	return `${m.role}:${m.timestamp ?? ""}:${m.toolCallId ?? ""}`;
}

function blocksOf(m: AnyMessage): Block[] | undefined {
	return Array.isArray(m.content) ? (m.content as Block[]) : undefined;
}

/** Replace inline base64 images with files, so the transcript stays small and editable. */
function externalizeImages(m: AnyMessage, imageDir: string): AnyMessage {
	const blocks = blocksOf(m);
	if (!blocks?.some((b) => b.type === "image" && typeof b.data === "string")) return m;
	mkdirSync(imageDir, { recursive: true });
	const content = blocks.map((b) => {
		if (b.type !== "image" || typeof b.data !== "string") return b;
		const mimeType = typeof b.mimeType === "string" ? b.mimeType : "image/png";
		const hash = createHash("sha1").update(b.data).digest("hex").slice(0, 16);
		const path = join(imageDir, `${hash}${EXT_BY_MIME[mimeType] ?? ".bin"}`);
		if (!existsSync(path)) writeFileSync(path, Buffer.from(b.data, "base64"));
		return { type: "image", path, mimeType };
	});
	return { ...m, content } as AnyMessage;
}

/**
 * Drop fields that Pi keeps for its UI but never sends to the model (tool `details` such as truncation
 * metadata), so the file the model edits matches what it actually sees.
 */
function stripHarnessOnly(m: AnyMessage): AnyMessage {
	if (m.role !== "toolResult" || !("details" in m)) return m;
	const { details: _details, ...rest } = m as AnyMessage & { details?: unknown };
	return rest as AnyMessage;
}

/** Turn {type:"image", path} blocks back into base64 for the provider. */
function resolveImages(m: AnyMessage, baseDir: string): AnyMessage {
	const blocks = blocksOf(m);
	if (!blocks?.some((b) => b.type === "image" && typeof b.path === "string")) return m;
	const content = blocks.map((b) => {
		if (b.type !== "image" || typeof b.path !== "string") return b;
		const path = isAbsolute(b.path) ? b.path : resolve(baseDir, b.path);
		try {
			const mimeType =
				(typeof b.mimeType === "string" && b.mimeType) || MIME_BY_EXT[extname(path).toLowerCase()] || "image/png";
			return { type: "image", data: readFileSync(path).toString("base64"), mimeType };
		} catch {
			return { type: "text", text: `[image not found: ${b.path}]` };
		}
	});
	return { ...m, content } as AnyMessage;
}

/** Throw if the parsed file is not a plausible message array. */
export function validateTranscript(value: unknown): AnyMessage[] {
	if (!Array.isArray(value)) throw new Error("top level must be a JSON array");
	value.forEach((m, i) => {
		if (!m || typeof m !== "object") throw new Error(`message ${i} is not an object`);
		const msg = m as AnyMessage;
		if (typeof msg.role !== "string") throw new Error(`message ${i} has no role`);
		if (msg.role === "toolResult" && typeof msg.toolCallId !== "string")
			throw new Error(`message ${i} (toolResult) has no toolCallId`);
		if (msg.role === "assistant" && !Array.isArray(msg.content))
			throw new Error(`message ${i} (assistant) content must be an array`);
	});
	return value as AnyMessage[];
}

/**
 * Make an edited transcript acceptable to providers without changing what the model chose to keep:
 * drop system messages and orphan tool results, add stubs for tool calls whose results were removed,
 * and make sure the conversation starts with a user message.
 */
export function repairTranscript(messages: AnyMessage[]): AnyMessage[] {
	const out: AnyMessage[] = [];
	const known = new Set<string>();
	let open: { ids: string[]; seen: Set<string>; timestamp: number } | undefined;

	const closeOpen = () => {
		if (!open) return;
		for (const id of open.ids) {
			if (!open.seen.has(id)) {
				out.push({
					role: "toolResult",
					toolCallId: id,
					toolName: "bash",
					content: [{ type: "text", text: MISSING_RESULT }],
					isError: false,
					timestamp: open.timestamp,
				} as unknown as AnyMessage);
			}
		}
		open = undefined;
	};

	for (const m of messages) {
		if (m.role === "system") continue;
		if (m.role === "toolResult") {
			if (!m.toolCallId || !known.has(m.toolCallId) || !open || open.seen.has(m.toolCallId)) continue;
			open.seen.add(m.toolCallId);
			out.push(m);
			continue;
		}
		closeOpen();
		out.push(m);
		if (m.role === "assistant") {
			const ids = (blocksOf(m) ?? []).filter((b) => b.type === "toolCall").map((b) => String(b.id));
			if (ids.length > 0) {
				for (const id of ids) known.add(id);
				open = { ids, seen: new Set(), timestamp: m.timestamp ?? Date.now() };
			}
		}
	}
	closeOpen();

	if (out.length > 0 && out[0].role !== "user") {
		out.unshift({ role: "user", content: PRUNED_HEAD, timestamp: out[0].timestamp ?? Date.now() } as AnyMessage);
	}
	return out;
}

export function estimateTokens(messages: AnyMessage[]): number {
	let chars = 0;
	let images = 0;
	for (const m of messages) {
		const blocks = blocksOf(m);
		if (!blocks) {
			chars += String(m.content ?? "").length;
			continue;
		}
		for (const b of blocks) {
			if (b.type === "image") images++;
			else if (b.type === "text") chars += String(b.text ?? "").length;
			else if (b.type === "thinking") chars += String(b.thinking ?? "").length;
			else if (b.type === "toolCall") chars += JSON.stringify(b.arguments ?? {}).length + 20;
			else chars += JSON.stringify(b).length;
		}
	}
	return Math.round(chars / 4) + images * IMAGE_TOKEN_ESTIMATE;
}

function fmtTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(n);
}

function fmtElapsed(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	const h = Math.floor(s / 3600);
	const m = Math.floor((s % 3600) / 60);
	const sec = s % 60;
	return h > 0 ? `${h}h${String(m).padStart(2, "0")}m` : `${m}m${String(sec).padStart(2, "0")}s`;
}

export interface MeterInput {
	contextTokens: number;
	contextWindow?: number;
	history: AnyMessage[];
	now: number;
	note?: string;
}

/** The status line. Facts only, no advice. */
export function meterLine({ contextTokens, contextWindow, history, now, note }: MeterInput): string {
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let cost = 0;
	let start: number | undefined;
	for (const m of history) {
		if (typeof m.timestamp === "number") start = start === undefined ? m.timestamp : Math.min(start, m.timestamp);
		const usage = (m as { usage?: any }).usage;
		if (m.role !== "assistant" || !usage) continue;
		input += usage.input ?? 0;
		output += usage.output ?? 0;
		cacheRead += usage.cacheRead ?? 0;
		cacheWrite += usage.cacheWrite ?? 0;
		cost += usage.cost?.total ?? 0;
	}
	const window = contextWindow
		? `/${fmtTokens(contextWindow)} (${Math.round((contextTokens / contextWindow) * 100)}%)`
		: "";
	const parts = [
		`context ~${fmtTokens(contextTokens)}${window}`,
		`tokens in ${fmtTokens(input)} / cache read ${fmtTokens(cacheRead)} / cache write ${fmtTokens(cacheWrite)} / out ${fmtTokens(output)}`,
		`cost $${cost.toFixed(3)}`,
		`elapsed ${fmtElapsed(now - (start ?? now))}`,
	];
	return `${METER_PREFIX} ${parts.join(" · ")}${note ? `\n${METER_PREFIX} ${note}` : ""}`;
}

function appendText(m: AnyMessage, text: string): AnyMessage {
	if (typeof m.content === "string") return { ...m, content: `${m.content}\n\n${text}` } as AnyMessage;
	const blocks = blocksOf(m) ?? [];
	return { ...m, content: [...blocks, { type: "text", text }] } as AnyMessage;
}

// ---------------------------------------------------------------------------
// Per-session state
// ---------------------------------------------------------------------------

interface SessionState {
	dir: string;
	transcriptPath: string;
	lastValidPath: string;
	invalidPath: string;
	statePath: string;
	imageDir: string;
	lastSeenKey?: string;
}

function openSession(cwd: string, sessionId: string): SessionState {
	const dir = join(cwd, ".freehand", sessionId);
	mkdirSync(dir, { recursive: true });
	const state: SessionState = {
		dir,
		transcriptPath: join(dir, "transcript.json"),
		lastValidPath: join(dir, ".transcript.last-valid.json"),
		invalidPath: join(dir, "transcript.invalid.json"),
		statePath: join(dir, ".state.json"),
		imageDir: join(dir, "images"),
	};
	try {
		state.lastSeenKey = JSON.parse(readFileSync(state.statePath, "utf8")).lastSeenKey;
	} catch {
		// new session
	}
	return state;
}

/** Read transcript.json; on failure set it aside and fall back to the last valid copy. */
function loadTranscript(s: SessionState): { messages?: AnyMessage[]; note?: string } {
	if (!existsSync(s.transcriptPath)) return {};
	try {
		return { messages: validateTranscript(JSON.parse(readFileSync(s.transcriptPath, "utf8"))) };
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		renameSync(s.transcriptPath, s.invalidPath);
		let restored: AnyMessage[] | undefined;
		try {
			restored = validateTranscript(JSON.parse(readFileSync(s.lastValidPath, "utf8")));
		} catch {
			restored = undefined;
		}
		return {
			messages: restored,
			note: `transcript.json was not valid (${reason}). It was moved to ${s.invalidPath} and the last valid copy was restored.`,
		};
	}
}

function saveTranscript(s: SessionState, messages: AnyMessage[]): void {
	const json = JSON.stringify(messages, null, 2);
	writeFileSync(s.transcriptPath, json);
	writeFileSync(s.lastValidPath, json);
	writeFileSync(s.statePath, JSON.stringify({ lastSeenKey: s.lastSeenKey }));
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function freehand(pi: ExtensionAPI) {
	let session: SessionState | undefined;
	let pendingNote: string | undefined;

	const ensureSession = (ctx: ExtensionContext): SessionState => {
		session ??= openSession(ctx.cwd, ctx.sessionManager.getSessionId());
		return session;
	};

	pi.on("session_start", async (_event, ctx) => {
		session = openSession(ctx.cwd, ctx.sessionManager.getSessionId());
		pi.setActiveTools(["bash"]);
	});

	// 1. The prompt: describe the runtime, nothing else.
	pi.on("before_agent_start", async (_event, ctx) => {
		const s = ensureSession(ctx);
		pi.setActiveTools(["bash"]);
		return { systemPrompt: buildPrompt(ctx.cwd, s.transcriptPath) };
	});

	// 2. The shell: Pi's bash with a model-chosen timeout (default 120 s, max 24 h).
	const base = createBashToolDefinition(process.cwd(), {
		spawnHook: (spawn) => ({
			...spawn,
			env: { ...spawn.env, ...(session ? { FREEHAND_TRANSCRIPT: session.transcriptPath } : {}) },
		}),
	});
	pi.registerTool({
		...base,
		name: "bash",
		label: "bash",
		description: `Run a bash command. Each call is a fresh shell. Returns stdout and stderr; output over 2000 lines or 50KB is cut to its tail with the full output saved to a file.`,
		promptSnippet: undefined,
		promptGuidelines: undefined,
		parameters: Type.Object({
			command: Type.String({ description: "The bash command to run" }),
			timeout: Type.Optional(
				Type.Number({
					description: `Seconds before the command is killed. Default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}.`,
				}),
			),
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const timeout = params.timeout ?? DEFAULT_TIMEOUT_S;
			if (!(timeout > 0) || timeout > MAX_TIMEOUT_S) {
				throw new Error(`timeout must be between 0 and ${MAX_TIMEOUT_S} seconds`);
			}
			return base.execute(toolCallId, { command: params.command, timeout }, signal, onUpdate, ctx);
		},
	} as typeof base);

	// 3 + 4. Memory and meter: the context the model sees is transcript.json, plus new messages, plus the meter.
	pi.on("context", async (event, ctx) => {
		const s = ensureSession(ctx);
		const history = event.messages as AnyMessage[];
		const loaded = loadTranscript(s);
		const note = [pendingNote, loaded.note].filter(Boolean).join(" ") || undefined;
		pendingNote = undefined;

		const seenAt = s.lastSeenKey ? history.findIndex((m) => messageKey(m) === s.lastSeenKey) : -1;
		let managed: AnyMessage[];
		let fresh: AnyMessage[];
		if (loaded.messages && seenAt >= 0) {
			managed = loaded.messages;
			fresh = history.slice(seenAt + 1);
		} else {
			// First request, or Pi rewrote history (compaction, /tree, fork): start from Pi's view.
			managed = [];
			fresh = history;
		}
		managed = [...managed, ...fresh.map((m) => externalizeImages(stripHarnessOnly(m), s.imageDir))];
		const last = history.at(-1);
		if (last) s.lastSeenKey = messageKey(last);

		const projected = () => repairTranscript(managed).map((m) => resolveImages(m, s.dir));
		if ((fresh.length > 0 || note) && managed.length > 0) {
			const line = meterLine({
				contextTokens: estimateTokens(projected()),
				contextWindow: ctx.model?.contextWindow,
				history,
				now: Date.now(),
				note,
			});
			managed[managed.length - 1] = appendText(managed[managed.length - 1], line);
		}
		saveTranscript(s, managed);
		return { messages: projected() as AgentMessage[] };
	});

	// 5. No auto-compaction. Overflow compaction stays as a last-resort safety net.
	pi.on("session_before_compact", async (event) => {
		if (event.reason === "threshold") return { cancel: true };
		if (event.reason === "overflow") {
			pendingNote =
				"The context overflowed the model's window, so Pi compacted the history and the transcript was rebuilt from it.";
		}
		return undefined;
	});

	pi.registerCommand("transcript", {
		description: "Show the path of the FREEHAND transcript for this session",
		handler: async (_args, ctx) => {
			ctx.ui.notify(ensureSession(ctx).transcriptPath, "info");
		},
	});
}
