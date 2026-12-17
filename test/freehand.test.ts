import { existsSync, readFileSync } from "node:fs";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import freehand, {
	METER_PREFIX,
	meterLine,
	repairTranscript,
	validateTranscript,
} from "../examples/extensions/freehand/index.ts";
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

const conversation = (messages: Message[]) => messages.filter((m) => m.role !== "system");

async function setup(): Promise<Harness> {
	const h = await createHarness({ extensionFactories: [freehand] });
	harnesses.push(h);
	return h;
}

describe("freehand", () => {
	it("sends only the runtime prompt, one bash tool, and the meter after each turn", async () => {
		const h = await setup();
		const seen: Message[][] = [];
		h.setResponses([
			(ctx) => {
				seen.push(ctx.messages);
				return fauxAssistantMessage(fauxToolCall("bash", { command: "echo hi" }), { stopReason: "toolUse" });
			},
			(ctx) => {
				seen.push(ctx.messages);
				return fauxAssistantMessage("done");
			},
		]);
		await h.session.prompt("say hi");

		const prompt = getCurrentSystemPrompt(seen[0]);
		expect(prompt).toContain("transcript.json");
		expect(prompt.split(/\s+/).length).toBeLessThan(260);
		const tools = getCurrentTools(seen[0]);
		expect(tools.map((t) => t.name)).toEqual(["bash"]);
		expect(JSON.stringify(tools[0].parameters)).toContain("Default 120, max 86400");

		// The meter follows the user prompt, then the tool result.
		expect(text(conversation(seen[0]).at(-1)!)).toContain(METER_PREFIX);
		const last = conversation(seen[1]).at(-1)!;
		expect(last.role).toBe("toolResult");
		expect(text(last)).toContain("hi");
		expect(text(last)).toMatch(/\[freehand\] context ~.* · tokens in .* · cost \$.* · elapsed /);
	});

	it("lets the model prune its own context by editing transcript.json", async () => {
		const h = await setup();
		const seen: Message[][] = [];
		const prune = `node -e '
			const fs = require("fs"); const p = process.env.FREEHAND_TRANSCRIPT;
			const t = JSON.parse(fs.readFileSync(p, "utf8"));
			fs.writeFileSync(p, JSON.stringify([{ ...t[0], content: "say hi. NOTE: echo printed hi." }]));
			console.log("pruned " + (t.length - 1));'`;
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "echo SECRET-OUTPUT" }), { stopReason: "toolUse" }),
			(ctx) => {
				seen.push(ctx.messages);
				return fauxAssistantMessage(fauxToolCall("bash", { command: prune }), { stopReason: "toolUse" });
			},
			(ctx) => {
				seen.push(ctx.messages);
				return fauxAssistantMessage("done");
			},
		]);
		await h.session.prompt("say hi");

		expect(conversation(seen[0]).map(text).join("\n")).toContain("SECRET-OUTPUT");
		const after = conversation(seen[1]);
		expect(after.map((m) => m.role)).toEqual(["user", "assistant", "toolResult"]);
		expect(text(after[0])).toBe("say hi. NOTE: echo printed hi.");
		expect(after.map(text).join("\n")).not.toContain("echo SECRET-OUTPUT");
		expect(text(after[2])).toContain("pruned 2");

		// Pi's own session log still has the full, unedited history.
		const full = h.session.messages.map((m) => JSON.stringify(m)).join("\n");
		expect(full).toContain("SECRET-OUTPUT");
	});

	it("leaves Pi-only tool details out of transcript.json", async () => {
		const h = await setup();
		const seen: Message[][] = [];
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "seq 1 5000" }), { stopReason: "toolUse" }),
			(ctx) => {
				seen.push(ctx.messages);
				return fauxAssistantMessage("ok");
			},
		]);
		await h.session.prompt("count");
		const piResult = h.session.messages.find((m) => m.role === "toolResult") as { details?: unknown };
		expect(piResult.details).toBeDefined();
		const path = getCurrentSystemPrompt(seen[0]).match(/(\S+transcript\.json)/)![1];
		const file = JSON.parse(readFileSync(path, "utf8"));
		expect(file.find((m: { role: string }) => m.role === "toolResult")).not.toHaveProperty("details");
	});

	it("restores the last valid transcript when the model breaks the file", async () => {
		const h = await setup();
		const seen: Message[][] = [];
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: 'echo "{ not json" > "$FREEHAND_TRANSCRIPT"' }), {
				stopReason: "toolUse",
			}),
			(ctx) => {
				seen.push(ctx.messages);
				return fauxAssistantMessage("ok");
			},
		]);
		await h.session.prompt("break it");

		const msgs = conversation(seen[0]);
		expect(msgs[0].role).toBe("user");
		expect(text(msgs.at(-1)!)).toContain("transcript.json was not valid");
		const invalid = text(msgs.at(-1)!).match(/moved to (\S+) and/)![1];
		expect(existsSync(invalid)).toBe(true);
		expect(readFileSync(invalid, "utf8")).toContain("{ not json");
	});

	it("keeps images as files in the transcript and inlines them for the model", async () => {
		const h = await setup();
		const seen: Message[][] = [];
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		h.setResponses([
			(ctx) => {
				seen.push(ctx.messages);
				return fauxAssistantMessage("seen");
			},
		]);
		await h.session.prompt("look", { images: [{ type: "image", data: png, mimeType: "image/png" }] });
		const sent = JSON.stringify(conversation(seen[0]));
		expect(sent).toContain(png);
		const file = readFileSync(getCurrentSystemPrompt(seen[0]).match(/(\S+transcript\.json)/)![1], "utf8");
		expect(file).not.toContain(png);
		expect(file).toMatch(/"path": ".*images\/[0-9a-f]+\.png"/);
	});

	it("builds the next prompt on top of the model's edited transcript", async () => {
		const h = await setup();
		const seen: Message[][] = [];
		h.setResponses([
			fauxAssistantMessage(
				fauxToolCall("bash", {
					command: `node -e 'const fs=require("fs");fs.writeFileSync(process.env.FREEHAND_TRANSCRIPT, JSON.stringify([{role:"user",content:"SUMMARY: task one done",timestamp:1}]))'`,
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done one"),
			(ctx) => {
				seen.push(ctx.messages);
				return fauxAssistantMessage("done two");
			},
		]);
		await h.session.prompt("task one");
		await h.session.prompt("task two");
		const msgs = conversation(seen[0]);
		expect(text(msgs[0])).toBe("SUMMARY: task one done");
		expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant", "user"]);
		expect(text(msgs.at(-1)!)).toMatch(/^task two\n\[freehand\]/);
	});

	it("uses a 120 s default timeout, honours the model's timeout, and rejects more than 24 h", async () => {
		const h = await setup();
		h.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("bash", { command: "sleep 3", timeout: 1 }),
					fauxToolCall("bash", { command: "true", timeout: 90_000 }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		const start = Date.now();
		await h.session.prompt("wait");
		expect(Date.now() - start).toBeLessThan(2_900);

		const results = h.session.messages.filter((m) => m.role === "toolResult");
		expect(text(results[0] as Message)).toContain("timed out after 1 seconds");
		expect((results[1] as { isError: boolean }).isError).toBe(true);
		expect(text(results[1] as Message)).toContain("86400");
	});

	it("cancels threshold compaction", async () => {
		const h = await setup();
		h.setResponses([fauxAssistantMessage("hi")]);
		await h.session.prompt("hello");
		const runner = (h.session as unknown as { _extensionRunner: { emit(e: unknown): Promise<any> } })
			._extensionRunner;
		expect(await runner.emit({ type: "session_before_compact", reason: "threshold" })).toEqual({ cancel: true });
		expect(await runner.emit({ type: "session_before_compact", reason: "manual" })).toBeUndefined();
	});
});

describe("transcript repair", () => {
	const user = (t: string) => ({ role: "user", content: t, timestamp: 1 });
	const call = (id: string) => ({
		role: "assistant",
		content: [{ type: "toolCall", id, name: "bash", arguments: {} }],
		timestamp: 2,
	});
	const result = (id: string) => ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [], timestamp: 3 });

	it("drops orphan results, stubs missing ones, and starts with a user message", () => {
		const repaired = repairTranscript([call("a"), result("zzz"), user("x"), call("b"), result("b")] as never);
		expect(repaired.map((m) => `${m.role}${m.toolCallId ? `:${m.toolCallId}` : ""}`)).toEqual([
			"user",
			"assistant",
			"toolResult:a",
			"user",
			"assistant",
			"toolResult:b",
		]);
		expect(JSON.stringify(repaired[2])).toContain("removed from the transcript");
	});

	it("rejects files that are not message arrays", () => {
		expect(() => validateTranscript({})).toThrow("array");
		expect(() => validateTranscript([{ content: "x" }])).toThrow("role");
	});

	it("reports facts only", () => {
		const line = meterLine({
			contextTokens: 50_000,
			contextWindow: 200_000,
			now: 125_000,
			history: [
				{ role: "user", content: "x", timestamp: 0 },
				{
					role: "assistant",
					content: [],
					timestamp: 1,
					usage: { input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0123 } },
				},
			] as never,
		});
		expect(line).toBe(
			"[freehand] context ~50.0k/200.0k (25%) · tokens in 1.2k / cache read 0 / cache write 0 / out 300 · cost $0.012 · elapsed 2m05s",
		);
	});
});
