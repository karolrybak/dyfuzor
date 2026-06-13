import type { ServerWebSocket } from "bun"
import type { Logger } from "./log.ts"

/**
 * Bridges the `browser` complete-model to a Tampermonkey userscript over the `/tm-agent` WS.
 * The browser link is flaky by nature, so liveness is driven by the script's ~1 s heartbeat:
 * if pings stop (≈ `STALE_MS`) we declare the agent dead and fail any in-flight request — no
 * retries, no timeouts. While it keeps pinging we wait (a browser LLM can take minutes).
 *
 * Wire protocol (the userscript implements this):
 *   TM → server:  { type:"hello", name? } · { type:"keepalive", isWorking } ·
 *                 { type:"result", requestId, text } · { type:"error", requestId, message }
 *   server → TM:  { type:"prompt", requestId, prompt, schema } · { type:"cancel", requestId }
 */

/** ~1 s ping cadence; a few missed pings ⇒ the link is dead. */
const STALE_MS = 3500

type AgentWs = ServerWebSocket<unknown>

interface AgentMsg {
	type?: string
	name?: string
	isWorking?: boolean
	requestId?: string
	text?: string
	message?: string
}

interface Pending {
	requestId: string
	resolve: (text: string) => void
	reject: (err: Error) => void
}

interface AgentConn {
	ws: AgentWs
	name: string
	isWorking: boolean
	pending: Pending | null
	watchdog: ReturnType<typeof setTimeout>
}

export class BrowserAgentHub {
	private agent: AgentConn | null = null

	constructor(private log: Logger) {}

	/** Whether a Tampermonkey browser agent is currently connected (surfaced by `GET /health`). */
	connected(): boolean {
		return this.agent !== null
	}

	onMessage(ws: AgentWs, raw: string | Buffer): void {
		let msg: AgentMsg
		try {
			msg = JSON.parse(typeof raw === "string" ? raw : raw.toString()) as AgentMsg
		} catch {
			return
		}
		switch (msg.type) {
			case "hello":
				this.register(ws, msg.name ?? "browser")
				break
			case "keepalive":
				if (this.agent?.ws === ws) {
					this.agent.isWorking = msg.isWorking === true
					this.resetWatchdog()
				}
				break
			case "result":
				if (msg.requestId) this.deliver(ws, msg.requestId, { text: msg.text ?? "" })
				break
			case "error":
				if (msg.requestId) {
					this.deliver(ws, msg.requestId, { error: msg.message ?? "browser agent error" })
				}
				break
		}
	}

	onClose(ws: AgentWs): void {
		if (this.agent?.ws === ws) this.kill("disconnected")
	}

	private register(ws: AgentWs, name: string): void {
		if (this.agent && this.agent.ws !== ws) this.kill("replaced by a new agent")
		this.agent = {
			ws,
			name,
			isWorking: false,
			pending: null,
			watchdog: setTimeout(() => {}, STALE_MS),
		}
		this.resetWatchdog()
		this.log(`tm-agent ✓ "${name}" connected`)
	}

	private resetWatchdog(): void {
		const a = this.agent
		if (!a) return
		clearTimeout(a.watchdog)
		a.watchdog = setTimeout(() => this.kill("no heartbeat — link dead"), STALE_MS)
	}

	/** Drop the agent and reject any pending request. */
	private kill(reason: string): void {
		const a = this.agent
		if (!a) return
		this.agent = null
		clearTimeout(a.watchdog)
		a.pending?.reject(new Error(`browser agent gone (${reason})`))
		this.log(`tm-agent ✗ ${reason}`)
		try {
			a.ws.close()
		} catch {}
	}

	private deliver(ws: AgentWs, requestId: string, res: { text: string } | { error: string }): void {
		const a = this.agent
		if (a?.ws !== ws || a.pending?.requestId !== requestId) return
		const p = a.pending
		a.pending = null
		if ("error" in res) p.reject(new Error(res.error))
		else p.resolve(res.text)
	}

	/**
	 * Send a prompt to the browser agent and resolve with its raw text reply. Rejects if no agent
	 * is connected, it's already busy (one at a time), it dies/disconnects, or `signal` aborts.
	 */
	complete(prompt: string, schema: unknown, signal: AbortSignal): Promise<string> {
		const a = this.agent
		if (!a) return Promise.reject(new Error("browser agent not connected"))
		if (a.pending || a.isWorking) {
			return Promise.reject(new Error("browser agent busy (one request at a time)"))
		}
		if (signal.aborted) return Promise.reject(new Error("aborted"))
		const requestId = crypto.randomUUID()
		return new Promise<string>((resolve, reject) => {
			a.pending = { requestId, resolve, reject }
			signal.addEventListener(
				"abort",
				() => {
					if (a.pending?.requestId !== requestId) return
					a.pending = null
					try {
						a.ws.send(JSON.stringify({ type: "cancel", requestId }))
					} catch {}
					reject(new Error("aborted"))
				},
				{ once: true },
			)
			try {
				a.ws.send(JSON.stringify({ type: "prompt", requestId, prompt, schema: schema ?? null }))
			} catch {
				a.pending = null
				reject(new Error("failed to send to browser agent"))
			}
		})
	}
}
