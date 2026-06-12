import type { IdeogramPrompt } from "./ideogram.ts"
import type { ModelId } from "./types.ts"

/**
 * Wire protocol shared by the server and any client (Node, browser, …).
 * Pure types only — no Bun/Node runtime imports — so a browser bundle can use it.
 */

/** What a client sends (as a JSON text frame) to request an image. */
export interface GenerateRequest {
	type: "generate"
	model: ModelId
	prompt: string | IdeogramPrompt
	width?: number
	height?: number
	seed?: number
	steps?: number
	cfgScale?: number
	negativePrompt?: string
	batchCount?: number
	maxVram?: number
	streamLayers?: boolean
	diffusionFlashAttn?: boolean
	offloadToCpu?: boolean
	extraArgs?: string[]
	/** Forward live sd-cli log lines as `{ type: "log" }` messages. */
	verbose?: boolean
}

/**
 * Server → client messages (JSON text frames). On success a `result` frame is
 * sent, immediately followed by the raw PNG bytes as a single binary frame.
 */
export type ServerMessage =
	| { type: "log"; line: string }
	| {
			type: "result"
			seed: number | undefined
			samplingSec: number | undefined
			totalSec: number | undefined
			mime: "image/png"
			size: number
	  }
	| { type: "error"; message: string }
