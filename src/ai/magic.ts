import { join } from "node:path"
import { type CompleteOptions, complete, extractJson } from "./llama.ts"
import type { LlamaModelId } from "./llama-models.ts"
import type { IdeogramPrompt } from "./ideogram.ts"
import { models } from "./models.ts"
import type { ModelId } from "./types.ts"

/**
 * "Magic prompt": turn a short idea into a full, model-tuned image prompt by running it through a
 * llama model whose system prompt is the per-model authoring guide in `./prompts/`. Text models
 * (klein, wai-anima) get a flat prose/tag prompt; Ideogram models get the structured JSON caption.
 */

/** The llama model that expands the idea. Coder model = reliable structured output, no `<think>` stall. */
const MAGIC_LLAMA = (process.env["DYFUZOR_MAGIC_MODEL"] ?? "qwen2.5-coder-7b") as LlamaModelId

/** Map an image model to its prompt-authoring guide (a markdown file in `./prompts/`). */
function guideFile(model: ModelId): string {
	if (model.startsWith("ideogram")) return "ideogram.md"
	if (model === "wai-anima") return "wai-anima.md"
	return "klein.md" // klein-* and other FLUX text models
}

export interface MagicOptions {
	/** Override the expander llama model (default `qwen2.5-coder-7b`, env `DYFUZOR_MAGIC_MODEL`). */
	llamaModel?: LlamaModelId
	signal?: AbortSignal
	onLog?: (chunk: string) => void
}

/**
 * Expand `idea` into a ready-to-generate prompt for `model`. Returns a plain string for text models
 * (the flattened prompt) or an {@link IdeogramPrompt} object for Ideogram models — exactly the
 * shape `generate()`'s `prompt` field accepts. Throws if the model returns nothing usable.
 */
export async function magicPrompt(
	model: ModelId,
	idea: string,
	opts: MagicOptions = {},
): Promise<string | IdeogramPrompt> {
	const def = models[model]
	if (!def) throw new Error(`Unknown image model "${model}"`)
	const guide = await Bun.file(join(import.meta.dir, "prompts", guideFile(model))).text()
	const isJson = def.promptKind === "json"

	const instruction = isJson
		? `Subject: ${idea}\n\nGenerate the JSON caption for this subject, following the schema and ` +
			`rules above exactly. Output ONLY the JSON object — no commentary, no code fences.`
		: `Subject: ${idea}\n\nWrite the final image prompt for this subject, following the guide ` +
			`above. Output ONLY the final prompt itself (the flattened prose/tags) — no JSON, no field ` +
			`labels, no commentary.`

	const co: CompleteOptions = {
		model: opts.llamaModel ?? MAGIC_LLAMA,
		prompt: instruction,
		system: guide,
		maxTokens: 800,
	}
	if (opts.signal) co.signal = opts.signal
	if (opts.onLog) co.onLog = opts.onLog
	const r = await complete(co)

	if (isJson) {
		const json = extractJson(r.text)
		if (!json || typeof json !== "object") {
			throw new Error("magic: model did not return a JSON caption")
		}
		return json as IdeogramPrompt
	}
	// Text model: we asked for plain text, but tolerate a JSON wrapper that carries flat_prompt_output.
	const wrapped = extractJson(r.text)
	if (
		wrapped &&
		typeof wrapped === "object" &&
		typeof (wrapped as { flat_prompt_output?: unknown }).flat_prompt_output === "string"
	) {
		return (wrapped as { flat_prompt_output: string }).flat_prompt_output.trim()
	}
	const text = r.text.trim()
	if (!text) throw new Error("magic: model returned an empty prompt")
	return text
}
