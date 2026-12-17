/**
 * FREEHAND v2 for Pi: working memory in SQLite instead of transcript.json.
 *
 * Same rule as v1 (shell + memory + meter, model decides the rest), reshaped for a server
 * whose bash runs in a remote sandbox and whose memory lives in the server's database:
 *
 *   - Working memory is two tables: `memory` (one header row per session: edit version, token total,
 *     sync cursor) and `memory_item` (one row per item, ordered by `pos`).
 *   - An item is a whole step: an assistant message together with its tool results, a user message,
 *     or a note the model wrote. A tool call can never be separated from its result.
 *   - Default is "remember": the harness appends every new step. Most turns only insert rows, so
 *     the rendered prefix is stable and stays prompt-cacheable.
 *   - The model edits memory with one `memory` tool (list / view / drop / replace / note). Edits bump
 *     the header's version and must pass the version they read (compare-and-swap); appends do not.
 *   - Pi's own session log is never edited and never sent: it is the audit trail.
 *
 * Usage:  pi -ne --no-builtin-tools -e ./sqlite/index.ts      (FREEHAND_DB overrides the database path)
 */

import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	type ContextEvent,
	createBashToolDefinition,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DEFAULT_TIMEOUT_S, estimateTokens, MAX_TIMEOUT_S, METER_PREFIX, messageKey, meterLine } from "../index.ts";

type AgentMessage = ContextEvent["messages"][number];
type AnyMessage = AgentMessage & { role: string; content?: unknown; timestamp?: number; toolCallId?: string };
type Block = { type: string; [k: string]: unknown };
type ItemKind = "user" | "step" | "note";

export interface MemoryItem {
	id: number;
	pos: number;
	kind: ItemKind;
	messages: AnyMessage[];
	tokens: number;
}

const PREVIEW_CHARS = 100;

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

export function buildPrompt(cwd: string): string {
	return `You are working on a computer through a shell. Do the task the user gives you.

Runtime:
- bash runs a command in a fresh shell in ${cwd}. You set each call's timeout in seconds (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}). Output longer than 2000 lines or 50KB is cut to its tail, and the full output is saved to a file whose path is given.
- Your context is your working memory: an ordered list of items. An item is a user message, one of your steps (a reply with its tool calls and their results), or a note. Every new item is kept until you change it. Nothing outside it is shown to you.
- memory edits it. list shows each item's id, kind, size and a preview, plus the memory version. view shows one item in full. drop removes items. replace swaps an item for text you write. note inserts text after an item (after 0 puts it first). drop, replace and note need the version from your latest list; if memory changed since, the edit is refused and you list again.
- The full, unedited history is kept outside your memory. Changing memory changes only what you see.
- After each turn, a line starting with ${METER_PREFIX} reports context size, memory size, tokens used, cost and elapsed time.
- Files such as AGENTS.md are not loaded for you.

Date: ${new Date().toISOString().slice(0, 10)}. OS: ${process.platform}.`;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class MemoryStore {
	readonly db: DatabaseSync;

	constructor(path: string) {
		if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
		this.db = new DatabaseSync(path);
		this.db.exec(`
			PRAGMA journal_mode = WAL;
			CREATE TABLE IF NOT EXISTS memory (
				session_id    TEXT PRIMARY KEY,
				version       INTEGER NOT NULL DEFAULT 0,  -- bumped by edits, not by appends
				tokens        INTEGER NOT NULL DEFAULT 0,
				last_seen_key TEXT,                        -- last Pi message copied into memory
				updated_at    INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS memory_item (
				id         INTEGER PRIMARY KEY AUTOINCREMENT,
				session_id TEXT    NOT NULL REFERENCES memory(session_id),
				pos        REAL    NOT NULL,
				kind       TEXT    NOT NULL CHECK (kind IN ('user', 'step', 'note')),
				body       TEXT    NOT NULL,               -- JSON array of Pi messages
				tokens     INTEGER NOT NULL,
				entry_keys TEXT    NOT NULL DEFAULT '[]'   -- links back to Pi's log
			);
			CREATE INDEX IF NOT EXISTS memory_item_order ON memory_item (session_id, pos);
		`);
	}

	private tx<T>(fn: () => T): T {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = fn();
			this.db.exec("COMMIT");
			return result;
		} catch (err) {
			this.db.exec("ROLLBACK");
			throw err;
		}
	}

	header(sessionId: string): { version: number; tokens: number; lastSeenKey?: string } {
		this.db.prepare("INSERT OR IGNORE INTO memory (session_id, updated_at) VALUES (?, ?)").run(sessionId, Date.now());
		const row = this.db
			.prepare("SELECT version, tokens, last_seen_key FROM memory WHERE session_id = ?")
			.get(sessionId) as { version: number; tokens: number; last_seen_key: string | null };
		return { version: row.version, tokens: row.tokens, lastSeenKey: row.last_seen_key ?? undefined };
	}

	items(sessionId: string): MemoryItem[] {
		const rows = this.db
			.prepare("SELECT id, pos, kind, body, tokens FROM memory_item WHERE session_id = ? ORDER BY pos, id")
			.all(sessionId) as { id: number; pos: number; kind: ItemKind; body: string; tokens: number }[];
		return rows.map((r) => ({ ...r, messages: JSON.parse(r.body) }));
	}

	private refreshTokens(sessionId: string): void {
		this.db
			.prepare(
				"UPDATE memory SET tokens = (SELECT COALESCE(SUM(tokens), 0) FROM memory_item WHERE session_id = ?), updated_at = ? WHERE session_id = ?",
			)
			.run(sessionId, Date.now(), sessionId);
	}

	private insert(sessionId: string, pos: number, kind: ItemKind, messages: AnyMessage[]): number {
		const keys = messages.map(messageKey);
		const r = this.db
			.prepare("INSERT INTO memory_item (session_id, pos, kind, body, tokens, entry_keys) VALUES (?, ?, ?, ?, ?, ?)")
			.run(sessionId, pos, kind, JSON.stringify(messages), estimateTokens(messages), JSON.stringify(keys));
		return Number(r.lastInsertRowid);
	}

	private rewrite(id: number, messages: AnyMessage[]): void {
		this.db
			.prepare("UPDATE memory_item SET body = ?, tokens = ? WHERE id = ?")
			.run(JSON.stringify(messages), estimateTokens(messages), id);
	}

	/**
	 * Harness side: append Pi messages that arrived since the last request. Assistant messages open a
	 * step; tool results join the step that made the call; user and other messages are their own items.
	 * Appends never bump the version, so a model holding a version is not refused because a turn passed.
	 */
	append(sessionId: string, fresh: AnyMessage[], lastSeenKey: string | undefined): void {
		this.tx(() => {
			this.header(sessionId);
			const existing = this.items(sessionId);
			let nextPos = (existing.at(-1)?.pos ?? 0) + 1;
			let open: { id: number; messages: AnyMessage[]; callIds: Set<string> } | undefined;
			const last = existing.at(-1);
			if (last?.kind === "step") open = { id: last.id, messages: last.messages, callIds: callIdsOf(last.messages) };

			for (const m of fresh) {
				if (m.role === "toolResult") {
					if (!open || !m.toolCallId || !open.callIds.has(m.toolCallId)) continue; // orphan: its call was dropped
					open.messages = [...open.messages, m];
					this.rewrite(open.id, open.messages);
					continue;
				}
				if (m.role === "assistant") {
					const id = this.insert(sessionId, nextPos++, "step", [m]);
					open = { id, messages: [m], callIds: callIdsOf([m]) };
					continue;
				}
				this.insert(sessionId, nextPos++, "user", [m]);
				open = undefined;
			}
			this.db
				.prepare("UPDATE memory SET last_seen_key = ? WHERE session_id = ?")
				.run(lastSeenKey ?? null, sessionId);
			this.refreshTokens(sessionId);
		});
	}

	/** Harness side: Pi rewrote its history (compaction, /tree, fork): start memory over from Pi's view. */
	reset(sessionId: string, history: AnyMessage[], lastSeenKey: string | undefined): void {
		this.tx(() => {
			this.header(sessionId);
			this.db.prepare("DELETE FROM memory_item WHERE session_id = ?").run(sessionId);
			this.db.prepare("UPDATE memory SET version = version + 1 WHERE session_id = ?").run(sessionId);
		});
		this.append(sessionId, history, lastSeenKey);
	}

	/** Harness side: append the meter to the newest message, stored so the prefix stays stable. */
	stampLast(sessionId: string, line: string): void {
		const last = this.items(sessionId).at(-1);
		if (!last) return;
		const messages = [...last.messages];
		messages[messages.length - 1] = appendText(messages[messages.length - 1], line);
		this.rewrite(last.id, messages);
		this.refreshTokens(sessionId);
	}

	// --- Model side: edits, each a compare-and-swap on the header version ---

	private edit<T>(sessionId: string, version: number, fn: () => T): { result: T; version: number } {
		return this.tx(() => {
			const current = this.header(sessionId).version;
			if (current !== version) {
				throw new Error(`memory changed (version is now ${current}, you passed ${version}). List it again.`);
			}
			const result = fn();
			this.db.prepare("UPDATE memory SET version = version + 1 WHERE session_id = ?").run(sessionId);
			this.refreshTokens(sessionId);
			return { result, version: current + 1 };
		});
	}

	private requireIds(sessionId: string, ids: number[]): void {
		const known = new Set(this.items(sessionId).map((i) => i.id));
		const missing = ids.filter((id) => !known.has(id));
		if (missing.length) throw new Error(`no such item: ${missing.map((i) => `#${i}`).join(", ")}`);
	}

	drop(sessionId: string, version: number, ids: number[]) {
		return this.edit(sessionId, version, () => {
			this.requireIds(sessionId, ids);
			const del = this.db.prepare("DELETE FROM memory_item WHERE session_id = ? AND id = ?");
			for (const id of ids) del.run(sessionId, id);
			return ids.length;
		});
	}

	replace(sessionId: string, version: number, id: number, text: string) {
		return this.edit(sessionId, version, () => {
			this.requireIds(sessionId, [id]);
			const messages = [noteMessage(text)];
			this.db
				.prepare("UPDATE memory_item SET kind = 'note', body = ?, tokens = ? WHERE id = ?")
				.run(JSON.stringify(messages), estimateTokens(messages), id);
			return id;
		});
	}

	note(sessionId: string, version: number, after: number, text: string) {
		return this.edit(sessionId, version, () => {
			const items = this.items(sessionId);
			let pos: number;
			if (after === 0) {
				pos = (items[0]?.pos ?? 1) - 1;
			} else {
				const index = items.findIndex((i) => i.id === after);
				if (index < 0) throw new Error(`no such item: #${after}`);
				const next = items[index + 1];
				pos = next ? (items[index].pos + next.pos) / 2 : items[index].pos + 1;
			}
			return this.insert(sessionId, pos, "note", [noteMessage(text)]);
		});
	}
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function blocksOf(m: AnyMessage): Block[] | undefined {
	return Array.isArray(m.content) ? (m.content as Block[]) : undefined;
}

function callIdsOf(messages: AnyMessage[]): Set<string> {
	const ids = new Set<string>();
	for (const m of messages)
		for (const b of blocksOf(m) ?? []) if (b.type === "toolCall" && typeof b.id === "string") ids.add(b.id);
	return ids;
}

function noteMessage(text: string): AnyMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() } as AnyMessage;
}

function appendText(m: AnyMessage, text: string): AnyMessage {
	if (typeof m.content === "string")
		return {
			...m,
			content: [
				{ type: "text", text: m.content },
				{ type: "text", text },
			],
		} as AnyMessage;
	return { ...m, content: [...(blocksOf(m) ?? []), { type: "text", text }] } as AnyMessage;
}

function plainText(m: AnyMessage): string {
	if (typeof m.content === "string") return m.content;
	return (blocksOf(m) ?? [])
		.map((b) => {
			if (b.type === "text") return String(b.text);
			if (b.type === "toolCall") return `${String(b.name)}(${JSON.stringify(b.arguments)})`;
			if (b.type === "image") return "[image]";
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

/**
 * Turn items into provider-ready messages. Items keep calls with their results, so only two things
 * need care: an unanswered tool call (stub its result), and a note or user item that lands right after
 * a user-role message (fold it in, so no provider sees two user turns in a row).
 */
export function render(items: MemoryItem[]): AnyMessage[] {
	const out: AnyMessage[] = [];
	for (const item of items) {
		const messages = [...item.messages];
		if (item.kind === "step") {
			const answered = new Set(messages.filter((m) => m.role === "toolResult").map((m) => m.toolCallId));
			for (const id of callIdsOf(messages)) {
				if (!answered.has(id)) {
					messages.push({
						role: "toolResult",
						toolCallId: id,
						toolName: "bash",
						content: [{ type: "text", text: "[no result was recorded]" }],
						isError: true,
						timestamp: messages[0].timestamp,
					} as unknown as AnyMessage);
				}
			}
		}
		for (const m of messages) {
			const prev = out.at(-1);
			if (m.role === "user" && prev && (prev.role === "user" || prev.role === "toolResult")) {
				out[out.length - 1] = appendText(prev, plainText(m));
				continue;
			}
			out.push(m);
		}
	}
	if (out.length > 0 && out[0].role !== "user") {
		out.unshift(noteMessage("[Earlier items were removed from memory.]"));
	}
	return out;
}

export function listing(items: MemoryItem[], version: number): string {
	const total = items.reduce((sum, i) => sum + i.tokens, 0);
	const lines = items.map((i) => {
		const text = i.messages
			.map(plainText)
			.join(" | ")
			.split("\n")
			.filter((line) => !line.startsWith(METER_PREFIX))
			.join(" ")
			.replace(/\s+/g, " ")
			.trim();
		const preview = text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
		return `#${i.id} ${i.kind} ~${i.tokens}t: ${preview}`;
	});
	return [`memory version ${version} · ${items.length} items · ~${total} tokens`, ...lines].join("\n");
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function freehandSqlite(pi: ExtensionAPI) {
	let store: MemoryStore | undefined;
	let pendingNote: string | undefined;

	const open = (ctx: ExtensionContext): { store: MemoryStore; sessionId: string } => {
		store ??= new MemoryStore(process.env.FREEHAND_DB ?? join(ctx.cwd, ".freehand", "memory.db"));
		return { store, sessionId: ctx.sessionManager.getSessionId() };
	};

	pi.on("session_start", async () => {
		pi.setActiveTools(["bash", "memory"]);
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		pi.setActiveTools(["bash", "memory"]);
		return { systemPrompt: buildPrompt(ctx.cwd) };
	});

	// Shell. In production this wraps the sandbox's remote execution; here it is Pi's local bash.
	const base = createBashToolDefinition(process.cwd());
	pi.registerTool({
		...base,
		name: "bash",
		label: "bash",
		description:
			"Run a bash command. Each call is a fresh shell. Returns stdout and stderr; output over 2000 lines or 50KB is cut to its tail with the full output saved to a file.",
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
			if (!(timeout > 0) || timeout > MAX_TIMEOUT_S)
				throw new Error(`timeout must be between 0 and ${MAX_TIMEOUT_S} seconds`);
			return base.execute(toolCallId, { command: params.command, timeout }, signal, onUpdate, ctx);
		},
	} as typeof base);

	// Memory.
	pi.registerTool({
		name: "memory",
		label: "memory",
		description:
			"Read and edit your working memory. op=list shows items and the version. op=view shows one item in full. op=drop removes items, op=replace swaps an item for your text, op=note inserts text after an item (after=0 for first); these three need the version from your latest list.",
		parameters: Type.Object({
			op: Type.Union([
				Type.Literal("list"),
				Type.Literal("view"),
				Type.Literal("drop"),
				Type.Literal("replace"),
				Type.Literal("note"),
			]),
			version: Type.Optional(
				Type.Number({ description: "Version from your latest list. Needed by drop, replace, note." }),
			),
			ids: Type.Optional(Type.Array(Type.Number(), { description: "Items to drop" })),
			id: Type.Optional(Type.Number({ description: "Item to view or replace" })),
			after: Type.Optional(Type.Number({ description: "Insert the note after this item; 0 puts it first" })),
			text: Type.Optional(Type.String({ description: "Text for replace or note" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const { store: s, sessionId } = open(ctx);
			const reply = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
			// Edits report the new totals, so the model can check an edit without listing again.
			const tokensBefore = s.header(sessionId).tokens;
			const totals = (version: number) => {
				const after = s.header(sessionId).tokens;
				return `memory version ${version} · ${s.items(sessionId).length} items · ~${after} tokens (was ~${tokensBefore})`;
			};
			const need = <T>(value: T | undefined, name: string): T => {
				if (value === undefined) throw new Error(`${params.op} needs ${name}`);
				return value;
			};
			switch (params.op) {
				case "list":
					return reply(listing(s.items(sessionId), s.header(sessionId).version));
				case "view": {
					const id = need(params.id, "id");
					const item = s.items(sessionId).find((i) => i.id === id);
					if (!item) throw new Error(`no such item: #${id}`);
					return reply(
						JSON.stringify(
							item.messages.map((m) => ({ role: m.role, content: m.content })),
							null,
							2,
						),
					);
				}
				case "drop": {
					const ids = need(params.ids, "ids");
					const { version } = s.drop(sessionId, need(params.version, "version"), ids);
					return reply(`dropped ${ids.map((i) => `#${i}`).join(", ")} · ${totals(version)}`);
				}
				case "replace": {
					const id = need(params.id, "id");
					const { version } = s.replace(sessionId, need(params.version, "version"), id, need(params.text, "text"));
					return reply(`replaced #${id} with a note · ${totals(version)}`);
				}
				case "note": {
					const { result, version } = s.note(
						sessionId,
						need(params.version, "version"),
						need(params.after, "after"),
						need(params.text, "text"),
					);
					return reply(`added note #${result} · ${totals(version)}`);
				}
			}
		},
	});

	// The model's context: memory items, plus the meter after each turn.
	pi.on("context", async (event, ctx) => {
		const { store: s, sessionId } = open(ctx);
		const history = event.messages as AnyMessage[];
		const { lastSeenKey } = s.header(sessionId);
		const seenAt = lastSeenKey ? history.findIndex((m) => messageKey(m) === lastSeenKey) : -1;
		const newest = history.at(-1) ? messageKey(history.at(-1) as AnyMessage) : undefined;

		let fresh: AnyMessage[];
		if (seenAt >= 0 || !lastSeenKey) {
			// Normal case, or this session's first request: append what is new.
			fresh = history.slice(seenAt + 1);
			s.append(sessionId, fresh, newest);
		} else {
			// Pi rewrote its history (compaction, /tree, fork): rebuild, which invalidates the model's version.
			pendingNote = "Pi's history was rewritten, so memory was rebuilt from it.";
			fresh = history;
			s.reset(sessionId, history, newest);
		}

		const note = pendingNote;
		pendingNote = undefined;
		if (fresh.length > 0 || note) {
			const header = s.header(sessionId);
			const line = meterLine({
				contextTokens: estimateTokens(render(s.items(sessionId))),
				contextWindow: ctx.model?.contextWindow,
				history,
				now: Date.now(),
				note,
			}).replace(" · tokens in", ` · memory ${s.items(sessionId).length} items v${header.version} · tokens in`);
			s.stampLast(sessionId, line);
		}
		return { messages: render(s.items(sessionId)) as AgentMessage[] };
	});

	pi.on("session_before_compact", async (event) => {
		if (event.reason === "threshold") return { cancel: true };
		return undefined;
	});

	pi.on("session_shutdown", async () => {
		store?.db.close();
		store = undefined;
	});
}
