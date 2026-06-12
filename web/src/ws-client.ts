import type { ClientRequest, ServerMessage } from "../../src/schema/websocket.ts"

/** WS endpoint: the Bun server (:8787) serves both this SPA and the socket. */
export const WS_URL = import.meta.env.DEV ? "ws://localhost:8787" : `ws://${location.host}`

export type RunResult =
	| { kind: "image"; blob: Blob; seed: number | undefined; totalSec: number | undefined }
	| { kind: "completion"; text: string; json: unknown; tokens: number | undefined }

/** Send one request and resolve with the image (generate/edit) or completion (vision/complete). */
export function runOverWs(
	request: ClientRequest,
	onLog?: (line: string) => void,
): Promise<RunResult> {
	return new Promise<RunResult>((resolve, reject) => {
		const ws = new WebSocket(WS_URL)
		ws.binaryType = "arraybuffer"
		let meta: Extract<ServerMessage, { type: "result" }> | undefined

		ws.addEventListener("open", () => ws.send(JSON.stringify(request)))
		ws.addEventListener("error", () =>
			reject(new Error("WebSocket error — is `bun run serve` running?")),
		)
		ws.addEventListener("message", (event) => {
			if (typeof event.data === "string") {
				const msg = JSON.parse(event.data) as ServerMessage
				if (msg.type === "log") onLog?.(msg.line)
				else if (msg.type === "error") {
					reject(new Error(msg.message))
					ws.close()
				} else if (msg.type === "result") meta = msg
				else if (msg.type === "completion") {
					resolve({ kind: "completion", text: msg.text, json: msg.json, tokens: msg.tokens })
					ws.close()
				}
				return
			}
			const blob = new Blob([event.data as ArrayBuffer], { type: meta?.mime ?? "image/png" })
			resolve({ kind: "image", blob, seed: meta?.seed, totalSec: meta?.totalSec })
			ws.close()
		})
	})
}

/** Fire-and-forget global abort: cancels everything running/queued on the server. */
export function abortAll(): void {
	const ws = new WebSocket(WS_URL)
	ws.addEventListener("open", () => {
		ws.send(JSON.stringify({ type: "abort" }))
		ws.close()
	})
	ws.addEventListener("error", () => {})
}

/** Read a File/Blob as a `data:…;base64,…` URL (what the server decodes for image inputs). */
export function fileToDataUrl(file: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const fr = new FileReader()
		fr.onload = () => resolve(fr.result as string)
		fr.onerror = () => reject(fr.error ?? new Error("file read failed"))
		fr.readAsDataURL(file)
	})
}
