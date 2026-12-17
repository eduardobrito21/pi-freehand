import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import freehandSqlite, { MemoryStore, render } from "../examples/extensions/freehand/sqlite/index.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length) harnesses.pop()?.cleanup();
});

function text(m: Message): string {
	if (typeof m.content === "string") return m.content;
	return m.content
		.map((b) => (b.type === "text" ? b.text : b.type === "toolCall" ? JSON.stringify(b.arguments) : ""))
		.join("\n");
}

const convo = (messages: Message[]) => messages.filter((m) => m.role !== "system");
const toolResults = (h: Harness) =>
	h.session.messages.filter((m) => m.role === "toolResult") as unknown as (Message & { isError: boolean })[];

async function setup(): Promise<Harness> {
	const h = await createHarness({ extensionFactories: [freehandSqlite] });
	harnesses.push(h);
	return h;
}

function db(h: Harness): MemoryStore {
	return new MemoryStore(join(h.tempDir, ".freehand", "memory.db"));
}

describe("freehand sqlite", () => {
	it("exposes bash and memory, and remembers every step by default", async () => {
		const h = await setup();
		const seen: Message[][] = [];
		h.setResponses([
			(ctx) => {
				seen.push(ctx.messages);
				return fauxAssistantMessage(fauxToolCall("bash", { command: "echo one" }), { stopReason: "toolUse" });
			},
			(ctx) => {
				seen.push(ctx.messages);
				return fauxAssistantMessage("done");
			},
		]);
		await h.session.prompt("go");

		expect(getCurrentTools(seen[0]).map((t) => t.name)).toEqual(["bash", "memory"]);
		expect(getCurrentSystemPrompt(seen[0])).toContain("working memory");
		const second = convo(seen[1]);
		expect(second.map((m) => m.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(text(second[2])).toMatch(/one[\s\S]*\[freehand\] context ~.* · memory 2 items v0 · tokens in/);

		const store = db(h);
		const items = store.items(h.sessionManager.getSessionId());
		expect(items.map((i) => i.kind)).toEqual(["user", "step"]);
		expect(items[1].messages.map((m) => m.role)).toEqual(["assistant", "toolResult"]);
		store.db.close();
	});

	it("lets the model list and drop items, and the next request leaves them out", async () => {
		const h = await setup();
		const seen: Message[][] = [];
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo BIG-OUTPUT" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("memory", { op: "list" }), { stopReason: "toolUse" }),
			(ctx) => {
				seen.push(ctx.messages);
				return fauxAssistantMessage(fauxToolCall("memory", { op: "drop", version: 0, ids: [2] }), {
					stopReason: "toolUse",
				});
			},
			(ctx) => {
				seen.push(ctx.messages);
				return fauxAssistantMessage("ok");
			},
		]);
		await h.session.prompt("go");

		const listResult = text(convo(seen[0]).at(-1)!);
		expect(listResult).toMatch(/^memory version 0 · 2 items/);
		expect(listResult).toMatch(/#2 step ~\d+t: bash\(\{"command":"echo BIG-OUTPUT"\}\) \| BIG-OUTPUT$/m);
		const itemLines = listResult.split("\n").filter((line) => line.startsWith("#"));
		expect(itemLines.join("\n")).not.toContain("[freehand]");
		expect(listResult).toContain("BIG-OUTPUT");

		const after = convo(seen[1]);
		expect(after.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant", "toolResult"]);
		expect(
			after
				.filter((m) => m.role === "assistant")
				.map(text)
				.join("\n"),
		).not.toContain("BIG-OUTPUT");
		expect(text(after.at(-1)!)).toMatch(/dropped #2 · memory version 1 · 2 items · ~(\d+) tokens \(was ~(\d+)\)/);
		const [, now, was] = text(after.at(-1)!).match(/~(\d+) tokens \(was ~(\d+)\)/)!;
		expect(Number(now)).toBeLessThan(Number(was));
		expect(h.session.messages.map((m) => JSON.stringify(m)).join("\n")).toContain("BIG-OUTPUT");
	});

	it("refuses an edit with a stale version, but not because a turn was appended", async () => {
		const h = await setup();
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("memory", { op: "list" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("bash", { command: "true" }), { stopReason: "toolUse" }),
			// Two turns were appended since the list; version 0 is still current.
			fauxAssistantMessage(fauxToolCall("memory", { op: "note", version: 0, after: 0, text: "goal: test" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("memory", { op: "replace", version: 0, id: 1, text: "stale" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("ok"),
		]);
		await h.session.prompt("go");

		const results = toolResults(h);
		expect(text(results[2])).toMatch(/added note #\d+ · memory version 1 · \d+ items · ~\d+ tokens \(was ~\d+\)/);
		expect(results[3].isError).toBe(true);
		expect(text(results[3])).toContain("memory changed (version is now 1, you passed 0)");
	});

	it("lets only one of two parallel edits with the same version win", async () => {
		const h = await setup();
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo a" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(
				[
					fauxToolCall("memory", { op: "replace", version: 0, id: 2, text: "ran echo a" }),
					fauxToolCall("memory", { op: "drop", version: 0, ids: [2] }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("ok"),
		]);
		await h.session.prompt("go");
		const results = toolResults(h).slice(1);
		expect(results.filter((r) => r.isError)).toHaveLength(1);
		expect(results.filter((r) => !r.isError)).toHaveLength(1);
	});

	it("puts notes where the model asks and folds them into the neighbouring user turn", async () => {
		const h = await setup();
		const seen: Message[][] = [];
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("memory", { op: "note", version: 0, after: 0, text: "NOTE FIRST" }), {
				stopReason: "toolUse",
			}),
			(ctx) => {
				seen.push(ctx.messages);
				return fauxAssistantMessage("ok");
			},
		]);
		await h.session.prompt("the task");
		const msgs = convo(seen[0]);
		expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(text(msgs[0])).toMatch(/^NOTE FIRST\nthe task/);
	});
});

describe("memory store", () => {
	const sid = "s";
	const user = (t: string, ts: number) => ({ role: "user", content: t, timestamp: ts });
	const call = (id: string, ts: number) => ({
		role: "assistant",
		content: [{ type: "toolCall", id, name: "bash", arguments: {} }],
		timestamp: ts,
	});
	const result = (id: string, ts: number) => ({
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: `r-${id}` }],
		timestamp: ts,
	});

	it("keeps each call with its result, skips orphans, and stubs unanswered calls on render", () => {
		const s = new MemoryStore(":memory:");
		s.append(sid, [user("u", 1), call("a", 2), result("a", 3), result("zzz", 4), call("b", 5)] as never, "k");
		const items = s.items(sid);
		expect(items.map((i) => [i.kind, i.messages.length])).toEqual([
			["user", 1],
			["step", 2],
			["step", 1],
		]);
		s.append(sid, [result("b", 6)] as never, "k2");
		expect(s.items(sid)[2].messages.map((m) => m.role)).toEqual(["assistant", "toolResult"]);

		s.drop(sid, 0, [items[1].id]);
		s.append(sid, [call("c", 7)] as never, "k3");
		const rendered = render(s.items(sid));
		expect(rendered.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant", "toolResult"]);
		expect(JSON.stringify(rendered.at(-1))).toContain("no result was recorded");
		s.db.close();
	});

	it("starts with a user turn when the model drops the first items", () => {
		const s = new MemoryStore(":memory:");
		s.append(sid, [user("u", 1), call("a", 2), result("a", 3)] as never, "k");
		s.drop(sid, 0, [s.items(sid)[0].id]);
		expect(render(s.items(sid))[0]).toMatchObject({ role: "user" });
		expect(() => s.drop(sid, 1, [999])).toThrow("no such item: #999");
		s.db.close();
	});
});
