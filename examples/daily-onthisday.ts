/**
 * Daily "on this day" image — meant for a once-a-day systemd timer.
 *
 * 1. Look up today's date and fetch Wikipedia's "on this day" events.
 * 2. Pick one at random (skipping grim ones — see onthisday.GRIM).
 * 3. Ask a llama model (qwen2.5-coder-7b) to turn it into an image-generation prompt.
 * 4. Generate the image (klein-9b).
 * 5. Push the Wikipedia text + the image into the Matrix bot's rooms via /send-to-chat.
 *
 * Everything goes through a RUNNING dyfuzor server (so it shares the GPU queue with the bot and
 * can reach /send-to-chat). Point it with DYFUZOR_URL (default http://localhost:8787). The shared
 * helpers live in ../src/ai/onthisday.ts (the `!dyfuzor today` bot command uses the same ones).
 *
 *   bun run examples/daily-onthisday.ts
 */

import {
	chatText,
	cleanPrompt,
	fetchOnThisDay,
	imagePromptInstruction,
	MONTHS,
	pickEvent,
} from "../src/ai/onthisday.ts"

const HTTP = (process.env["DYFUZOR_URL"] ?? "http://localhost:8787").replace(/\/+$/, "")
const WS = HTTP.replace(/^http/, "ws")
// qwen2.5-coder has no reasoning step, so it returns a prompt every time. The reasoning models
// (qwen3.5-*) intermittently get stuck in a never-closing <think> block — the retry loop covers
// that if you switch to one.
const PROMPT_MODEL = process.env["DYFUZOR_PROMPT_MODEL"] ?? "qwen2.5-coder-7b"
const IMAGE_MODEL = process.env["DYFUZOR_IMAGE_MODEL"] ?? "klein-9b"
const SIZE = Number(process.env["DYFUZOR_SIZE"] ?? 1024)
const PROMPT_TRIES = 3

function log(msg: string) {
	process.stderr.write(`[daily] ${msg}\n`)
}

/** One request/response round-trip over the server's WebSocket protocol. */
function wsRoundTrip(
	request: object,
): Promise<{ text?: string; bytes?: Uint8Array; seed?: number }> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(WS)
		ws.binaryType = "arraybuffer"
		let meta: { seed: number | undefined } | undefined
		const timer = setTimeout(
			() => {
				ws.close()
				reject(new Error("websocket timeout"))
			},
			10 * 60 * 1000,
		)
		const done = (v: { text?: string; bytes?: Uint8Array; seed?: number }) => {
			clearTimeout(timer)
			ws.close()
			resolve(v)
		}
		ws.onopen = () => ws.send(JSON.stringify(request))
		ws.onerror = () => {
			clearTimeout(timer)
			reject(new Error("websocket error"))
		}
		ws.onmessage = (ev) => {
			if (typeof ev.data === "string") {
				const m = JSON.parse(ev.data) as {
					type: string
					text?: string
					message?: string
					seed?: number
				}
				if (m.type === "completion") done({ text: m.text ?? "" })
				else if (m.type === "result")
					meta = { seed: m.seed } // precedes the binary PNG frame
				else if (m.type === "error") {
					clearTimeout(timer)
					ws.close()
					reject(new Error(m.message ?? "server error"))
				}
			} else {
				done({
					bytes: new Uint8Array(ev.data as ArrayBuffer),
					...(meta?.seed !== undefined ? { seed: meta.seed } : {}),
				})
			}
		}
	})
}

async function main() {
	const now = new Date()
	const month = now.getMonth() + 1
	const day = now.getDate()
	const dateLabel = `${MONTHS[month - 1]} ${day}`

	log(`fetching events for ${dateLabel}…`)
	const events = await fetchOnThisDay(month, day)
	const ev = pickEvent(events, { noFilter: !!process.env["DYFUZOR_NO_FILTER"] })
	if (!ev) throw new Error("no events found for today")
	log(`picked: ${ev.year ? `${ev.year} – ` : ""}${ev.text}`)

	log(`prompting ${PROMPT_MODEL}…`)
	const promptReq = {
		type: "complete",
		model: PROMPT_MODEL,
		prompt: imagePromptInstruction(ev.text),
		// Modest budget: a non-thinking model answers within it; a thinking model that wanders fails
		// fast (empty) so the retry can try again rather than burning minutes mid-<think>.
		maxTokens: 300,
	}
	let imagePrompt = ""
	for (let attempt = 1; attempt <= PROMPT_TRIES && !imagePrompt; attempt++) {
		const res = await wsRoundTrip(promptReq)
		imagePrompt = cleanPrompt(res.text ?? "")
		if (!imagePrompt)
			log(`  attempt ${attempt}/${PROMPT_TRIES} returned nothing (model was thinking)`)
	}
	if (!imagePrompt) {
		log("no prompt after retries — falling back to the raw event text")
		imagePrompt = ev.text
	}
	log(`image prompt: ${imagePrompt}`)

	log(`generating with ${IMAGE_MODEL} (${SIZE}²)…`)
	const genRes = await wsRoundTrip({
		type: "generate",
		model: IMAGE_MODEL,
		prompt: imagePrompt,
		width: SIZE,
		height: SIZE,
	})
	if (!genRes.bytes?.length) throw new Error("no image returned")
	const dataUrl = `data:image/png;base64,${Buffer.from(genRes.bytes).toString("base64")}`
	log(`image: ${(genRes.bytes.length / 1024).toFixed(0)} kB, seed ${genRes.seed ?? "?"}`)

	// Echo the seed so a nice image is reproducible (DYFUZOR_IMAGE_MODEL + this seed + the prompt).
	const caption =
		chatText(ev, dateLabel) +
		(genRes.seed !== undefined ? `\n— ${IMAGE_MODEL} · seed ${genRes.seed}` : "")
	log("posting to chat…")
	const res = await fetch(`${HTTP}/send-to-chat`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text: caption, image: dataUrl }),
	})
	const out = (await res.json()) as { ok?: boolean; rooms?: number; error?: { message: string } }
	if (!res.ok || !out.ok)
		throw new Error(`send-to-chat failed: ${out.error?.message ?? res.statusText}`)
	log(`✓ posted to ${out.rooms} room(s)`)
}

main().catch((err) => {
	log(`✗ ${err instanceof Error ? err.message : String(err)}`)
	process.exit(1)
})
