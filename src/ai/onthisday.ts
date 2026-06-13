/**
 * Wikipedia "on this day" helpers — shared by the daily systemd script and the `!dyfuzor today`
 * / `!dyfuzor <date>` bot command. Pure data/format helpers (no GPU, no Matrix); each caller wires
 * its own prompt/image generation and delivery.
 */

export interface OnThisDayEvent {
	year?: number
	text: string
	pages?: { title?: string; content_urls?: { desktop?: { page?: string } } }[]
}

export const MONTHS = [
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

/**
 * "On this day" skews heavily toward wars, killings and disasters — skip those so the image stays
 * pleasant. Stems (`\w*`) catch inflections; `\b` avoids false hits like Warsaw/award/warm.
 */
export const GRIM =
	/\b(?:kill\w*|murder\w*|massacre\w*|genocid\w*|slaughter\w*|assassinat\w*|execut\w*|bomb\w*|terror\w*|atrocit\w*|wars?|warfare|battle\w*|invasion|invad\w*|riot\w*|uprising|coup|casualt\w*|wound\w*|dead|death\w*|dies|died|disaster\w*|earthquake|tsunami|famine|plague|epidemic|pandemic|shoot\w*|shot|stabbing\w*|explos\w*|crash\w*|sank|sink\w*|sunk|nuclear|holocaust|hostage\w*|siege|rebellion|revolt\w*|hijack\w*|fires?|wildfire\w*|blaze|inferno|devastat\w*|flood\w*|destroy\w*|destruct\w*|collaps\w*|wreck\w*)\b/i

const MONTH_LOOKUP: Record<string, number> = {}
for (let i = 0; i < MONTHS.length; i++) {
	const name = (MONTHS[i] as string).toLowerCase()
	MONTH_LOOKUP[name] = i + 1
	MONTH_LOOKUP[name.slice(0, 3)] = i + 1
}

/** Quick, Date-free check: does this look like a date spec (so it routes to "on this day")? */
export function isDateSpec(s: string): boolean {
	const t = s.trim().toLowerCase()
	return (
		t === "today" ||
		/^[a-z]+\.?\s+\d{1,2}$/.test(t) || // "May 12"
		/^\d{1,2}\s+[a-z]+\.?$/.test(t) || // "12 May"
		/^\d{1,2}[/-]\d{1,2}$/.test(t) // "05/12"
	)
}

/** Resolve a date spec ("today", "May 12", "12 May", "5/12") to a month/day, or null. */
export function parseDate(
	spec: string,
	now: Date,
): { month: number; day: number; label: string } | null {
	const t = spec.trim().toLowerCase()
	let month: number | undefined
	let day: number | undefined
	if (t === "today") {
		month = now.getMonth() + 1
		day = now.getDate()
	} else {
		const md = t.match(/^([a-z]+)\.?\s+(\d{1,2})$/)
		const dm = t.match(/^(\d{1,2})\s+([a-z]+)\.?$/)
		const num = t.match(/^(\d{1,2})[/-](\d{1,2})$/)
		if (md?.[1] && md[2]) {
			month = MONTH_LOOKUP[md[1]]
			day = Number(md[2])
		} else if (dm?.[1] && dm[2]) {
			month = MONTH_LOOKUP[dm[2]]
			day = Number(dm[1])
		} else if (num?.[1] && num[2]) {
			month = Number(num[1])
			day = Number(num[2])
		}
	}
	if (month === undefined || day === undefined) return null
	if (month < 1 || month > 12 || day < 1) return null
	// Reject impossible calendar days (Feb 30, Apr 31, …); 29 Feb is allowed (leap-agnostic API).
	const daysInMonth = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
	if (day > (daysInMonth[month - 1] ?? 31)) return null
	return { month, day, label: `${MONTHS[month - 1]} ${day}` }
}

/** Fetch the day's events (filtered to ones with usable text). */
export async function fetchOnThisDay(month: number, day: number): Promise<OnThisDayEvent[]> {
	const mm = String(month).padStart(2, "0")
	const dd = String(day).padStart(2, "0")
	const url = `https://en.wikipedia.org/api/rest_v1/feed/onthisday/events/${mm}/${dd}`
	const res = await fetch(url, { headers: { "user-agent": "dyfuzor-daily/0.1 (matrix bot)" } })
	if (!res.ok) throw new Error(`Wikipedia API ${res.status}`)
	const data = (await res.json()) as { events?: OnThisDayEvent[] }
	return (data.events ?? []).filter((e) => typeof e.text === "string" && e.text.length > 20)
}

/**
 * Pick a random event, skipping grim ones (unless `noFilter`); falls back to the full list when
 * everything was filtered out. `rand` defaults to Math.random (inject a fixed value to test).
 */
export function pickEvent(
	events: OnThisDayEvent[],
	opts: { noFilter?: boolean; rand?: number } = {},
): OnThisDayEvent | null {
	if (!events.length) return null
	const kept = opts.noFilter ? events : events.filter((e) => !GRIM.test(e.text))
	const pool = kept.length ? kept : events
	const i = Math.floor((opts.rand ?? Math.random()) * pool.length)
	return pool[Math.min(i, pool.length - 1)] ?? null
}

/** The instruction we hand the prompt model. */
export function imagePromptInstruction(eventText: string): string {
	return (
		"Write a single vivid image-generation prompt — a comma-separated list of visual " +
		"descriptors (scene, subjects, lighting, style), no preamble, no quotes — depicting this " +
		`historical event:\n\n"${eventText}"\n\nPrompt:`
	)
}

/** Clean the model's reply into one prompt line (strip preamble/quotes/labels). */
export function cleanPrompt(text: string): string {
	let s = text.trim()
	const label = s.match(/(?:prompt|image)\s*[:\-]\s*(.+)/is)
	if (label?.[1]) s = label[1].trim()
	s = s.split(/\n\n/)[0]?.trim() ?? s
	s = s.replace(/^["'`]|["'`]$/g, "").trim()
	return s
}

/** The text posted to chat alongside the image. */
export function chatText(ev: OnThisDayEvent, label: string): string {
	const year = ev.year ? `${ev.year} – ` : ""
	const page = ev.pages?.[0]?.content_urls?.desktop?.page
	return `🗓️ On this day — ${label}\n\n${year}${ev.text}${page ? `\n${page}` : ""}`
}
