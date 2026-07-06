import { scope, type } from "arktype"
import { llamaModelIds } from "../ai/llama-models.ts"
import { modelIds } from "../ai/types.ts"
import { Prompt } from "./ideogram.ts"

/**
 * Authoritative **WebSocket wire protocol** for the dyfuzor server — an arktype schema that is
 * both the runtime validator and the inferred TypeScript types (same pattern as `./ideogram.ts`).
 * Import it into a client to validate messages; no separate docs needed.
 *
 * Flow (single socket, one JSON text frame per message unless noted):
 *
 *   client → server :  `GenerateRequest`  (type:"generate")  — make an image
 *                  or  `CompleteRequest`  (type:"complete")  — run a llama.cpp completion
 *
 *   server → client :  `{type:"log"}`*    — live sd-cli / llama logs (only if `verbose`)
 *                      then ONE of:
 *                      `{type:"result"}`      + a following BINARY frame = the PNG bytes
 *                      `{type:"completion"}`  — text (+ parsed `json` when a schema/grammar was sent)
 *                      `{type:"error"}`       — the run failed
 *
 * Requests are serialized server-side (one GPU job at a time).
 */

// Embedded sub-schemas: the model-id enums (from the registries) and the Ideogram prompt (./ideogram.ts).
const imageModel = type.enumerated(...modelIds)
// `complete` accepts the local llama models plus `browser` (proxied to a connected Tampermonkey agent).
const completeModelIds = [...llamaModelIds, "browser"] as const
const completeModel = type.enumerated(...completeModelIds)
const promptOrText = Prompt.or("string")
const jsonSchema = type({ "[string]": "unknown" }).or("string")

const protocol = scope({
	/** One LoRA to apply: a file in the model's `lora/` dir (no extension) at an optional weight. */
	Lora: { name: "string", "weight?": "number" },
	// ---- client → server ----
	GenerateRequest: {
		type: "'generate'",
		model: imageModel,
		/** Plain string for klein; an Ideogram object (or pre-serialized string) for ideogram. */
		prompt: promptOrText,
		/** Name of a seeded prompt generator (`src/ai/generators/<name>.json`) — when set, the server
		 *  expands it with the (resolved) seed and uses that as the prompt, ignoring `prompt`. */
		"generator?": "string",
		"width?": "number",
		"height?": "number",
		"seed?": "number",
		"steps?": "number",
		"cfgScale?": "number",
		"guidance?": "number",
		"negativePrompt?": "string",
		"batchCount?": "number",
		/** LoRAs to apply, by file name (without extension) in the model's `lora/` dir. */
		"loras?": "Lora[]",
		/** Edit inputs — each a server path OR a `data:image/…;base64,…` URL (browser-friendly). */
		"refImages?": "string | string[]",
		"initImage?": "string",
		"strength?": "number",
		"maskImage?": "string",
		"maxVram?": "number",
		"streamLayers?": "boolean",
		"diffusionFlashAttn?": "boolean",
		"offloadToCpu?": "boolean",
		"extraArgs?": "string[]",
		/** Forward live sd-cli log lines as `{ type: "log" }` messages. */
		"verbose?": "boolean",
	},
	CompleteRequest: {
		type: "'complete'",
		model: completeModel,
		prompt: "string",
		/** JSON schema (object or serialized string) to constrain the output → parsed `completion.json`. */
		"schema?": jsonSchema,
		/** Raw GBNF grammar (alternative to `schema`). */
		"grammar?": "string",
		/** Image(s) for a vision model: a server-side path OR a `data:image/…;base64,…` URL
		 *  (what a browser produces — the server decodes it to a temp file). */
		"image?": "string | string[]",
		"system?": "string",
		"maxTokens?": "number",
		"temperature?": "number",
		"seed?": "number",
		"verbose?": "boolean",
	},
	/** Upscale an image with ESRGAN via `sd-cli -M upscale`. */
	UpscaleRequest: {
		type: "'upscale'",
		/** Input image: server path or `data:image/…;base64,…` URL. */
		image: "string",
		/** ESRGAN model filename (with .gguf extension) from the server's upscalerDir. */
		"model?": "string",
		/** Forward live sd-cli log lines as `{ type: "log" }` messages. */
		"verbose?": "boolean",
	},
	/** Cancel everything currently running/queued on the GPU. */
	AbortRequest: { type: "'abort'" },
	ClientRequest: "GenerateRequest | CompleteRequest | AbortRequest | UpscaleRequest",

	// ---- server → client ----
	LogMessage: { type: "'log'", line: "string" },
	ResultMessage: {
		type: "'result'",
		"seed?": "number | undefined",
		"samplingSec?": "number | undefined",
		"totalSec?": "number | undefined",
		/** A `!dyfuzor …` chat command that reproduces this image (text-prompt models only). */
		"command?": "string | undefined",
		/** The final prompt actually used — set when a `generator` expanded it, so the UI can show it. */
		"prompt?": "string | undefined",
		mime: "'image/png'",
		size: "number",
	},
	CompletionMessage: {
		type: "'completion'",
		text: "string",
		/** Parsed JSON when the request carried a `schema`/`grammar` (else `null`). */
		json: "unknown",
		"tokens?": "number | undefined",
	},
	ErrorMessage: { type: "'error'", message: "string" },
	ServerMessage: "LogMessage | ResultMessage | CompletionMessage | ErrorMessage",
}).export()

export const GenerateRequest = protocol.GenerateRequest
export type GenerateRequest = typeof GenerateRequest.infer
export const CompleteRequest = protocol.CompleteRequest
export type CompleteRequest = typeof CompleteRequest.infer
export const UpscaleRequest = protocol.UpscaleRequest
export type UpscaleRequest = typeof UpscaleRequest.infer
export const ClientRequest = protocol.ClientRequest
export type ClientRequest = typeof ClientRequest.infer

export const ServerMessage = protocol.ServerMessage
export type ServerMessage = typeof ServerMessage.infer
export const ResultMessage = protocol.ResultMessage
export type ResultMessage = typeof ResultMessage.infer
export const CompletionMessage = protocol.CompletionMessage
export type CompletionMessage = typeof CompletionMessage.infer
