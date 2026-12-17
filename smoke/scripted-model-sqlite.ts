/**
 * Smoke test only: a scripted "model" that drives FREEHAND v2 (SQLite memory) through the real pi CLI.
 *   pi -p "go" -ne --no-builtin-tools -e ../sqlite/index.ts -e ./scripted-model-sqlite.ts --provider scripted --model faux-1 </dev/null
 * Set FAUX_JS to the path of pi-ai's dist/providers/faux.js if the bare import does not resolve.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

const text = (m: any) =>
	typeof m.content === "string" ? m.content : m.content.map((b: any) => b.text ?? JSON.stringify(b.arguments ?? "")).join(" ");

export default function (pi: ExtensionAPI) {
	const faux = fauxProvider({ provider: "scripted", models: [{ id: "faux-1", contextWindow: 200_000 }] });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("bash", { command: "seq 1 3000 | tail -3" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("memory", { op: "list" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(
			[
				fauxToolCall("memory", { op: "replace", version: 0, id: 2, text: "seq ended at 3000" }),
				fauxToolCall("memory", { op: "drop", version: 0, ids: [3] }),
			],
			{ stopReason: "toolUse" },
		),
		(ctx) => {
			const convo = ctx.messages.filter((m: any) => m.role !== "system");
			return fauxAssistantMessage(
				[`sees ${convo.length} messages: ${convo.map((m: any) => m.role).join(", ")}`, ...convo.map((m: any) => `- ${text(m).split("\n")[0].slice(0, 110)}`)].join("\n"),
			);
		},
	]);
	pi.registerProvider("scripted", {
		baseUrl: "http://localhost:0",
		apiKey: "unused",
		api: faux.api,
		models: faux.models.map((m) => ({ ...m, api: faux.api })) as never,
		streamSimple: faux.provider.streamSimple as never,
	});
}
