import type { ServerMessage } from "../src/index.ts"

// Minimal client: connect, ask for a klein image, save the bytes we get back.
const url = process.env["DYFUZOR_URL"] ?? "ws://localhost:8787"
const ws = new WebSocket(url)
ws.binaryType = "arraybuffer"

ws.addEventListener("open", () => {
	ws.send(
		JSON.stringify({
			type: "generate",
			model: "klein-4b",
			prompt: "a lovely cat",
			// verbose: true, // uncomment to stream sd-cli logs
		}),
	)
})

ws.addEventListener("message", async (event) => {
	if (typeof event.data === "string") {
		const msg = JSON.parse(event.data) as ServerMessage
		if (msg.type === "log") process.stderr.write(msg.line)
		else if (msg.type === "error") {
			console.error("server error:", msg.message)
			ws.close()
		} else if (msg.type === "result") {
			console.log(`result: seed ${msg.seed}, ${msg.totalSec}s, ${msg.size} bytes incoming…`)
		}
		return
	}
	// Binary frame = the PNG itself.
	await Bun.write("ws-out.png", event.data as ArrayBuffer)
	console.log("saved ws-out.png")
	ws.close()
})

ws.addEventListener("close", () => process.exit(0))
ws.addEventListener("error", (e) => {
	console.error("ws error:", e)
	process.exit(1)
})
