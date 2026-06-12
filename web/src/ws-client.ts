import type { GenerateRequest, ServerMessage } from "../../src/protocol.ts"

export interface WsResult {
	blob: Blob
	seed: number | undefined
	samplingSec: number | undefined
	totalSec: number | undefined
}

/** Send a generate request to the dyfuzor WS server and resolve with the PNG blob. */
export function generateOverWs(
	url: string,
	request: GenerateRequest,
	onLog?: (line: string) => void,
): Promise<WsResult> {
	return new Promise<WsResult>((resolve, reject) => {
		const ws = new WebSocket(url)
		ws.binaryType = "arraybuffer"
		let meta: Extract<ServerMessage, { type: "result" }> | undefined

		ws.addEventListener("open", () => ws.send(JSON.stringify(request)))
		ws.addEventListener("error", () => {
			reject(new Error("WebSocket error — is the server running? (bun run serve)"))
		})
		ws.addEventListener("message", (event) => {
			if (typeof event.data === "string") {
				const msg = JSON.parse(event.data) as ServerMessage
				if (msg.type === "log") onLog?.(msg.line)
				else if (msg.type === "error") {
					reject(new Error(msg.message))
					ws.close()
				} else if (msg.type === "result") meta = msg
				return
			}
			const blob = new Blob([event.data as ArrayBuffer], { type: meta?.mime ?? "image/png" })
			resolve({
				blob,
				seed: meta?.seed,
				samplingSec: meta?.samplingSec,
				totalSec: meta?.totalSec,
			})
			ws.close()
		})
	})
}
