/**
 * Smoke test only: a scripted "model" that exercises FREEHAND through the real pi CLI without an API key.
 *   pi -p "go" -ne --no-builtin-tools -e ../index.ts -e ./scripted-model.ts --provider scripted --model faux-1
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "/tmp/picli/node_modules/@earendil-works/pi-ai/dist/providers/faux.js";

const text = (m: any) =>
	typeof m.content === "string" ? m.content : m.content.map((b: any) => b.text ?? JSON.stringify(b.arguments ?? "")).join(" ");

export default function (pi: ExtensionAPI) {
	const faux = fauxProvider({ provider: "scripted", models: [{ id: "faux-1", contextWindow: 200_000 }] });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 5; echo slow", timeout: 1 }), { stopReason: "toolUse" }),
		fauxAssistantMessage(
			fauxToolCall("bash", {
				command: `node -e 'const fs=require("fs"),p=process.env.FREEHAND_TRANSCRIPT,t=JSON.parse(fs.readFileSync(p));fs.writeFileSync(p,JSON.stringify([{...t[0],content:"go (note: sleep timed out, dropped it)"}],null,2));console.log("kept 1 of",t.length)'`,
			}),
			{ stopReason: "toolUse" },
		),
		(ctx) => {
			const convo = ctx.messages.filter((m: any) => m.role !== "system");
			const report = [
				`turn 3 sees ${convo.length} messages: ${convo.map((m: any) => m.role).join(", ")}`,
				`first: ${text(convo[0])}`,
				`last: ${text(convo.at(-1)).replace(/\s+/g, " ")}`,
			].join("\n");
			return fauxAssistantMessage(report);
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
