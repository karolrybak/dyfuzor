/**
 * Daily "on this day" image — meant for a once-a-day systemd timer.
 *
 * 1. Look up today's date and fetch Wikipedia's "on this day" events.
 * 2. Pick one at random (skipping grim ones — see GRIM).
 * 3. Ask a llama model (qwen2.5-coder-7b) to turn it into an image-generation prompt.
 * 4. Generate the image (klein-9b).
 * 5. Push the Wikipedia text + the image into the Matrix bot's rooms via /send-to-chat.
 *
 * Everything goes through a RUNNING dyfuzor server (so it shares the GPU queue with the bot and
 * can reach /send-to-chat). Point it with DYFUZOR_URL (default http://localhost:8787).
 *
 *   bun run examples/daily-onthisday.ts
 */

const HTTP = (process.env["DYFUZOR_URL"] ?? "http://localhost:8787").replace(/\/+$/, "")
const WS = HTTP.replace(/^http/, "ws")
// qwen2.5-coder has no reasoning step, so it returns a prompt every time. The reasoning models
// (qwen3.5-*) intermittently get stuck in a never-closing <think> block and return nothing — the
// retry loop below covers that if you switch to one.
const PROMPT_MODEL = process.env["DYFUZOR_PROMPT_MODEL"] ?? "qwen2.5-coder-7b"
const IMAGE_MODEL = process.env["DYFUZOR_IMAGE_MODEL"] ?? "klein-9b"
const SIZE = Number(process.env["DYFUZOR_SIZE"] ?? 1024)
const PROMPT_TRIES = 3

/**
 * "On this day" skews heavily toward wars, killings and disasters — skip those so the daily image
 * stays pleasant. Stems (`\w*`) catch inflections; `\b` avoids false hits like Warsaw/award/warm.
 * Set DYFUZOR_NO_FILTER=1 to keep every event.
 */
const GRIM =
	/\b(?:kill\w*|murder\w*|massacre\w*|genocid\w*|slaughter\w*|assassinat\w*|execut\w*|bomb\w*|terror\w*|atrocit\w*|wars?|warfare|battle\w*|invasion|invad\w*|riot\w*|uprising|coup|casualt\w*|wound\w*|dead|death\w*|dies|died|disaster\w*|earthquake|tsunami|famine|plague|epidemic|pandemic|shoot\w*|shot|stabbing\w*|explos\w*|crash\w*|sank|sink\w*|sunk|nuclear|holocaust|hostage\w*|siege|rebellion|revolt\w*|hijack\w*)\b/i

interface OnThisDayEvent {
	year?: number
	text: string
	pages?: { title?: string; content_urls?: { desktop?: { page?: string } } }[]
}

const MONTHS = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
]

function log(msg: string) {
	process.stderr.write(`[daily] ${msg}\n`)
}

/** One request/response round-trip over the server's WebSocket protocol. */
function wsRoundTrip(
	request: object,
): Promise<{ text?: string; bytes?: Uint8Array; meta?: unknown }> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(WS)
		ws.binaryType = "arraybuffer"
		let resultMeta: unknown
		const timer = setTimeout(
			() => {
				ws.close()
				reject(new Error("websocket timeout"))
			},
			10 * 60 * 1000,
		)
		const done = (v: { text?: string; bytes?: Uint8Array; meta?: unknown }) => {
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
				const m = JSON.parse(ev.data) as { type: string; text?: string; message?: string }
				if (m.type === "completion") done({ text: m.text ?? "" })
				else if (m.type === "result")
					resultMeta = m // a binary PNG frame follows
				else if (m.type === "error") {
					clearTimeout(timer)
					ws.close()
					reject(new Error(m.message ?? "server error"))
				}
			} else {
				done({ bytes: new Uint8Array(ev.data as ArrayBuffer), meta: resultMeta })
			}
		}
	})
}

async function fetchEvents(month: number, day: number): Promise<OnThisDayEvent[]> {
	const mm = String(month).padStart(2, "0")
	const dd = String(day).padStart(2, "0")
	const url = `https://en.wikipedia.org/api/rest_v1/feed/onthisday/events/${mm}/${dd}`
	const res = await fetch(url, { headers: { "user-agent": "dyfuzor-daily/0.1 (matrix bot)" } })
	if (!res.ok) throw new Error(`Wikipedia API ${res.status}`)
	const data = (await res.json()) as { events?: OnThisDayEvent[] }
	return (data.events ?? []).filter((e) => typeof e.text === "string" && e.text.length > 20)
}

/** Clean the model's reply into a single prompt line (strip preamble/quotes/labels). */
function cleanPrompt(text: string): string {
	let s = text.trim()
	const label = s.match(/(?:prompt|image)\s*[:\-]\s*(.+)/is)
	if (label?.[1]) s = label[1].trim()
	s = s.split(/\n\n/)[0]?.trim() ?? s
	s = s.replace(/^["'`]|["'`]$/g, "").trim()
	return s
}

async function main() {
	const now = new Date()
	const month = now.getMonth() + 1
	const day = now.getDate()
	const dateLabel = `${MONTHS[month - 1]} ${day}`

	log(`fetching events for ${dateLabel}…`)
	const events = await fetchEvents(month, day)
	if (!events.length) throw new Error("no events found for today")
	// Drop grim events unless disabled; keep the full list if everything was filtered out.
	const filtered = process.env["DYFUZOR_NO_FILTER"]
		? events
		: events.filter((e) => !GRIM.test(e.text))
	const pool = filtered.length ? filtered : events
	log(`${events.length} events, ${pool.length} after filtering`)
	// Math.random is fine here (a real CLI, not a workflow).
	const ev = pool[Math.floor(Math.random() * pool.length)] as OnThisDayEvent
	const yearText = ev.year ? `${ev.year} – ` : ""
	log(`picked: ${yearText}${ev.text}`)

	log(`prompting ${PROMPT_MODEL}…`)
	const promptReq = {
		type: "complete",
		model: PROMPT_MODEL,
		prompt:
			"Write a single vivid image-generation prompt — a comma-separated list of visual " +
			"descriptors (scene, subjects, lighting, style), no preamble, no quotes — depicting this " +
			`historical event:\n\n"${ev.text}"\n\nPrompt:`,
		// Modest budget: a non-thinking model answers well within it; a thinking model that wanders
		// fails fast (empty) so the retry can try again rather than burning minutes mid-<think>.
		maxTokens: 300,
	}
	let imagePrompt = ""
	for (let attempt = 1; attempt <= PROMPT_TRIES && !imagePrompt; attempt++) {
		const res = await wsRoundTrip(promptReq)
		imagePrompt = cleanPrompt(res.text ?? "")
		if (!imagePrompt)
			log(`  attempt ${attempt}/${PROMPT_TRIES} returned nothing (model was thinking)`)
	}
	// Last resort: drive the image straight from the event text so the post still happens.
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
	log(`image: ${(genRes.bytes.length / 1024).toFixed(0)} kB`)

	const pageUrl = ev.pages?.[0]?.content_urls?.desktop?.page
	const text = `🗓️ On this day — ${dateLabel}\n\n${yearText}${ev.text}${pageUrl ? `\n${pageUrl}` : ""}`

	log("posting to chat…")
	const res = await fetch(`${HTTP}/send-to-chat`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text, image: dataUrl }),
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
