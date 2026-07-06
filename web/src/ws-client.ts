import type { ClientRequest, ServerMessage } from "../../src/schema/websocket.ts"

/** WS endpoint: the Bun server (:8787) serves both this SPA and the socket. Match the page scheme
 *  (wss when served over https) so it isn't blocked as mixed content. */
export const WS_URL = import.meta.env.DEV
	? "ws://localhost:8787"
	: `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`

export type RunResult =
	| { kind: "image"; blob: Blob; seed: number | undefined; totalSec: number | undefined; command: string | undefined; prompt: string | undefined }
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
		let settled = false
		const done = (fn: () => void) => {
			settled = true
			fn()
			ws.close()
		}

		ws.addEventListener("open", () => ws.send(JSON.stringify(request)))
		ws.addEventListener("error", () => {
			if (!settled) done(() => reject(new Error("WebSocket error — is `bun run serve` running?")))
		})
		// An abnormal close (server restart, killed job) must reject so the UI doesn't hang on "running…".
		ws.addEventListener("close", () => {
			if (!settled) reject(new Error("connection closed before a result"))
		})
		ws.addEventListener("message", (event) => {
			if (typeof event.data === "string") {
				const msg = JSON.parse(event.data) as ServerMessage
				if (msg.type === "log") onLog?.(msg.line)
				else if (msg.type === "error") done(() => reject(new Error(msg.message)))
				else if (msg.type === "result") meta = msg
				else if (msg.type === "completion")
					done(() =>
						resolve({ kind: "completion", text: msg.text, json: msg.json, tokens: msg.tokens }),
					)
				return
			}
			const blob = new Blob([event.data as ArrayBuffer], { type: meta?.mime ?? "image/png" })
			done(() => resolve({ kind: "image", blob, seed: meta?.seed, totalSec: meta?.totalSec, command: meta?.command, prompt: meta?.prompt }))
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
