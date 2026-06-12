// ==UserScript==
// @name         dyfuzor browser agent
// @namespace    http://tampermonkey.net/
// @version      1.0.0
// @description  Bridges Google AI Studio to the dyfuzor server as the `browser` complete-model.
// @author       You
// @match        https://aistudio.google.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=google.com
// @grant        none
// @noframes
// ==/UserScript==

;(() => {
	"use strict"

	// Point this at your dyfuzor server's /tm-agent endpoint.
	const WS_URL = "ws://localhost:8787/tm-agent"
	const PING_MS = 1000 // dyfuzor declares us dead if pings stop (~3.5s)
	const RECONNECT_MS = 2000

	const TAG = "[dyfuzor]"
	const log = (...a) => console.log(TAG, ...a)
	const warn = (...a) => console.warn(TAG, ...a)
	const sleep = (ms = 0) => new Promise((r) => setTimeout(r, ms))

	/* ------------------------------ AI Studio DOM ----------------------------- */

	const waitForSelector = async (selector, timeout = 2000, required = true) => {
		const start = Date.now()
		while (Date.now() - start < timeout) {
			const node = document.querySelector(selector)
			if (node) return node
			await sleep(100)
		}
		if (required) throw new Error(`Timeout waiting for selector: ${selector}`)
		return null
	}

	const waitForSelectorText = async (selector, text, timeout = 5000) => {
		const target = text.trim()
		const start = Date.now()
		while (Date.now() - start < timeout) {
			for (const node of document.querySelectorAll(selector)) {
				if (node.textContent?.trim().includes(target)) return node
			}
			await sleep(100)
		}
		throw new Error(`Timeout waiting for "${selector}" containing "${target}".`)
	}

	const simulatePaste = (target, text) => {
		target.value = text
		target.dispatchEvent(new InputEvent("input", { bubbles: true }))
	}

	/** Enable Structured outputs and paste the JSON schema (the schema now arrives with the prompt). */
	const applySchema = async (schemaText) => {
		const grounding = await waitForSelector(
			'button[aria-label="Grounding with Google Search"]',
			2000,
			false,
		)
		if (grounding?.getAttribute("aria-checked") === "true") grounding.click()

		const structured = await waitForSelector('button[aria-label="Structured outputs"]')
		if (structured.getAttribute("aria-checked") !== "true") structured.click()

		;(await waitForSelector('button[aria-label="Edit JSON schema"]')).click()
		;(await waitForSelectorText("button", "Code Editor")).click()
		const textarea = await waitForSelector('textarea[aria-label="Enter a JSON schema"]', 5000)
		simulatePaste(textarea, schemaText)
		await sleep(500)

		const err = await waitForSelector('ms-edit-schema-dialog div[class="error"]', 1000, false)
		if (err?.textContent.trim()) throw new Error(err.textContent.trim())
		;(await waitForSelector('button[aria-label="Save the current schema"]')).click()
	}

	const runPrompt = async (promptText) => {
		const textarea = await waitForSelector('textarea[aria-label="Enter a prompt"]')
		textarea.value = ""
		simulatePaste(textarea, promptText)
		await sleep(500)
		;(await waitForSelector("ms-run-button button[aria-disabled='false']")).click()
	}

	const isWorking = () =>
		Boolean(document.querySelector('button[aria-label="Run"]')?.classList.contains("stoppable"))

	/* ------------------------- Capture the model reply ------------------------ */
	// AI Studio streams the answer over XHR; we sniff the final model turn and ship it back.

	let pendingRequestId = null

	// Deep-compact the AI Studio payload (drop null/empty) — the navigation below relies on it.
	const cleanJson = (value) => {
		if (value === null || value === undefined) return undefined
		if (typeof value === "string") return value.trim() || undefined
		if (Array.isArray(value)) {
			const cleaned = value.map(cleanJson).filter((item) => item !== undefined)
			return cleaned.length ? cleaned : undefined
		}
		if (typeof value === "object") {
			const result = {}
			for (const [key, val] of Object.entries(value)) {
				const c = cleanJson(val)
				if (c !== undefined) result[key] = c
			}
			return Object.keys(result).length ? result : undefined
		}
		return value
	}

	const captureModelText = (data) => {
		if (!Array.isArray(data)) return null
		const normalized = Array.isArray(data[0]) ? data[0] : data
		const cleaned = cleanJson(normalized)
		if (!Array.isArray(cleaned) || !cleaned.length) return null
		const messages = cleaned.at(-1)?.[0]
		if (!Array.isArray(messages)) return null
		let last = null
		for (const item of messages) {
			if (item?.[1] === "model" && typeof item[0] === "string") last = item[0]
		}
		return last
	}

	const originalOpen = XMLHttpRequest.prototype.open
	XMLHttpRequest.prototype.open = function (method, url, ...rest) {
		this._url = url
		return originalOpen.call(this, method, url, ...rest)
	}
	const originalSend = XMLHttpRequest.prototype.send
	XMLHttpRequest.prototype.send = function (body) {
		this.addEventListener("load", () => {
			if (!pendingRequestId) return
			if (!/ResolveDriveResource|UpdatePrompt/.test(this._url ?? "")) return
			try {
				const text = captureModelText(JSON.parse(this.responseText))
				if (text != null) {
					send({ type: "result", requestId: pendingRequestId, text })
					pendingRequestId = null
				}
			} catch (err) {
				warn("failed to parse XHR response:", err.message)
			}
		})
		return originalSend.call(this, body)
	}

	/* -------------------------------- WebSocket ------------------------------- */

	let ws = null
	let enabled = true

	const send = (msg) => {
		if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
	}

	const handlePrompt = async ({ requestId, prompt, schema }) => {
		pendingRequestId = requestId
		try {
			if (schema) await applySchema(typeof schema === "string" ? schema : JSON.stringify(schema))
			await runPrompt(typeof prompt === "string" ? prompt : JSON.stringify(prompt, null, 2))
			// result is shipped from the XHR sniffer once AI Studio streams the answer.
		} catch (err) {
			if (pendingRequestId === requestId) {
				send({ type: "error", requestId, message: err.message })
				pendingRequestId = null
			}
		}
	}

	const connect = () => {
		if (!enabled || ws) return
		log("connecting to", WS_URL)
		ws = new WebSocket(WS_URL)

		ws.addEventListener("open", () => {
			log("connected")
			const name = document.querySelector("h1")?.innerText.trim() || "aistudio"
			send({ type: "hello", name })
			updateBadge()
		})
		ws.addEventListener("message", ({ data }) => {
			let msg
			try {
				msg = JSON.parse(data)
			} catch {
				return
			}
			if (msg.type === "prompt") void handlePrompt(msg)
			else if (msg.type === "cancel") pendingRequestId = null
		})
		ws.addEventListener("close", () => {
			ws = null
			pendingRequestId = null
			updateBadge()
			if (enabled) setTimeout(connect, RECONNECT_MS)
		})
		ws.addEventListener("error", () => ws?.close())
	}

	const disconnect = () => {
		enabled = false
		ws?.close()
		ws = null
		updateBadge()
	}

	// Heartbeat: dyfuzor's liveness is driven entirely by these pings.
	setInterval(() => {
		if (ws?.readyState === WebSocket.OPEN) send({ type: "keepalive", isWorking: isWorking() })
		updateBadge()
	}, PING_MS)

	/* ----------------------------------- UI ----------------------------------- */

	let badge = null

	const updateBadge = () => {
		if (!badge) return
		const open = ws?.readyState === WebSocket.OPEN
		badge.textContent = !enabled
			? "dyfuzor: off"
			: open
				? isWorking()
					? "dyfuzor: working"
					: "dyfuzor: ready"
				: "dyfuzor: connecting…"
		badge.style.color = !enabled
			? "#888"
			: open
				? isWorking()
					? "tomato"
					: "lightgreen"
				: "orange"
	}

	const mountBadge = async () => {
		if (badge) return
		const toolbar = await waitForSelector(".toolbar-left", 8000, false)
		if (!toolbar) return
		badge = document.createElement("button")
		badge.style.cssText =
			"margin-left:8px;padding:2px 8px;border-radius:6px;border:1px solid rgba(255,255,255,.2);" +
			"background:rgba(0,0,0,.4);color:#ccc;font:11px ui-monospace,monospace;cursor:pointer;"
		badge.onclick = () => {
			if (enabled) disconnect()
			else {
				enabled = true
				connect()
			}
		}
		toolbar.appendChild(badge)
		updateBadge()
	}

	/* -------------------------------- Bootstrap ------------------------------- */

	void mountBadge()
	connect()
})()
