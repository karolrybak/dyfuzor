import { llamaModelIds } from "../ai/llama-models.ts"
import { extractJson } from "../ai/llama.ts"

/**
 * Minimal OpenAI **Chat Completions** compatibility (`POST /v1/chat/completions` + `GET
 * /v1/models`). Non-streaming. Maps to dyfuzor's `complete` path (llama models or `browser`):
 * `messages` are flattened to a prompt, `response_format`/`tools` become a JSON-schema constraint,
 * and the reply is shaped back into the OpenAI response. Tool calling works for every model
 * (including `browser`) because it's just a schema constraint under the hood.
 */

/** The completion runner the HTTP layer drives (llama or browser, picked by `model`). */
export type Runner = (args: {
	model: string
	prompt: string
	system?: string
	schema?: Record<string, unknown>
	temperature?: number
	maxTokens?: number
	seed?: number
	/** Streamed generated-text chunks (only set when streaming a plain-content reply). */
	onToken?: (chunk: string) => void
	signal: AbortSignal
}) => Promise<{ text: string; json: unknown; tokens: number | undefined }>

interface ChatMessage {
	role: string
	content?: unknown
	tool_call_id?: string
}
interface ChatTool {
	type?: string
	function: { name: string; description?: string; parameters?: Record<string, unknown> }
}
interface ChatRequest {
	model?: string
	messages?: ChatMessage[]
	tools?: ChatTool[]
	tool_choice?: unknown
	response_format?: { type?: string; json_schema?: { schema?: Record<string, unknown> } }
	temperature?: number
	max_tokens?: number
	seed?: number
	stream?: boolean
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	})
}
export function apiError(message: string, status = 400, type = "invalid_request_error"): Response {
	return json({ error: { message, type } }, status)
}

/** OpenAI content can be a string or an array of parts; we keep the text. */
function contentToText(content: unknown): string {
	if (typeof content === "string") return content
	if (Array.isArray(content)) {
		return content
			.map((p) =>
				p && typeof p === "object" && "text" in p ? String((p as { text: unknown }).text) : "",
			)
			.join("")
	}
	return ""
}

/** Flatten messages: system messages → `system`, the rest → a labelled transcript prompt. */
function messagesToPrompt(messages: ChatMessage[]): { system: string; prompt: string } {
	const system = messages
		.filter((m) => m.role === "system")
		.map((m) => contentToText(m.content))
		.join("\n\n")
	const prompt = messages
		.filter((m) => m.role !== "system")
		.map((m) => {
			const text = contentToText(m.content)
			if (m.role === "tool") return `Tool result: ${text}`
			return `${m.role === "assistant" ? "Assistant" : "User"}: ${text}`
		})
		.join("\n\n")
	return { system, prompt }
}

type ToolMode = "none" | "forced" | "required" | "auto"
interface Constraint {
	schema?: Record<string, unknown> | undefined
	promptSuffix?: string
	mode: ToolMode
	forcedName?: string | undefined
	toolNames: string[]
}

/** Turn `tools`/`tool_choice`/`response_format` into a schema constraint (+ prompt hint for auto). */
function buildConstraint(body: ChatRequest): Constraint {
	const tools = body.tools ?? []
	const tc = body.tool_choice
	if (tools.length > 0 && tc !== "none") {
		const toolNames = tools.map((t) => t.function.name)
		if (tc && typeof tc === "object" && "function" in tc) {
			const name = (tc as { function?: { name?: string } }).function?.name
			const tool = tools.find((t) => t.function.name === name)
			return { schema: tool?.function.parameters, mode: "forced", forcedName: name, toolNames }
		}
		if (tc === "required") {
			return {
				schema: {
					type: "object",
					properties: { name: { enum: toolNames }, arguments: { type: "object" } },
					required: ["name", "arguments"],
				},
				mode: "required",
				toolNames,
			}
		}
		// auto (or any other value with tools present): describe tools, let the model decide.
		const desc = tools
			.map(
				(t) =>
					`- ${t.function.name}(${JSON.stringify(t.function.parameters ?? {})})${t.function.description ? `: ${t.function.description}` : ""}`,
			)
			.join("\n")
		const promptSuffix =
			`\n\nAvailable tools:\n${desc}\n\nTo call a tool, reply with ONLY this JSON: ` +
			`{"name":"<tool>","arguments":{…}}. Otherwise answer normally.`
		return { promptSuffix, mode: "auto", toolNames }
	}
	const rf = body.response_format
	if (rf?.type === "json_schema")
		return { schema: rf.json_schema?.schema, mode: "none", toolNames: [] }
	if (rf?.type === "json_object") return { schema: { type: "object" }, mode: "none", toolNames: [] }
	return { mode: "none", toolNames: [] }
}

function toolCall(name: string, args: string) {
	return {
		id: `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
		type: "function",
		function: { name, arguments: args },
	}
}

/** Build the assistant message (content or tool_calls) from the model's reply + the constraint. */
/** Build the assistant message (content or tool_calls) from the model's reply + the constraint. */
function toMessage(
	c: Constraint,
	text: string,
	jsonValue: unknown,
): { message: Record<string, unknown>; finish: "stop" | "tool_calls" } {
	if (c.mode === "forced" && c.forcedName) {
		const parsedArgs = extractJson(text)
		const argsString = parsedArgs && typeof parsedArgs === "object" ? JSON.stringify(parsedArgs) : "{}"
		return {
			message: { role: "assistant", content: null, tool_calls: [toolCall(c.forcedName, argsString)] },
			finish: "tool_calls",
		}
	}
	if (c.mode === "required") {
		const obj = (jsonValue ?? {}) as { name?: string; arguments?: unknown }
		const name = c.toolNames.includes(obj.name ?? "")
			? (obj.name as string)
			: (c.toolNames[0] ?? "")
		return {
			message: {
				role: "assistant",
				content: null,
				tool_calls: [toolCall(name, JSON.stringify(obj.arguments ?? {}))],
			},
			finish: "tool_calls",
		}
	}
	if (c.mode === "auto") {
		// 1. Obsługa modeli generujących natywne tagi <tool_call> (np. Qwen, Gemma)
		if (text.includes("<tool_call>")) {
			const toolCallsList: any[] = []
			
			// Dzielimy tekst po tagu <tool_call>
			const parts = text.split("<tool_call>")
			
			// Pierwsza część (przed pierwszym <tool_call>) to ewentualny komentarz asystenta
			const content = parts[0]?.trim() || null

			// Iterujemy po kolejnych blokach wywołań narzędzi
			for (let i = 1; i < parts.length; i++) {
				var part = parts[i]
				if (!part) continue
				part = part.trim()

				// Szukamy początku argumentów JSON, czyli klamry {
				const firstCurly = part.indexOf("{")
				if (firstCurly === -1) continue

				// Wszystko przed { to nazwa narzędzia (np. "todo")
				const name = part.slice(0, firstCurly).trim()
				
				// Wszystko od { do końca (lub do zamykającego tagu, jeśli istnieje) to argumenty
				let rawArgs = part.slice(firstCurly)
				const closeTagIndex = rawArgs.indexOf("</tool_call>")
				if (closeTagIndex !== -1) {
					rawArgs = rawArgs.slice(0, closeTagIndex).trim()
				}

				// Sprawdzamy, czy nazwa pasuje do zdefiniowanych narzędzi
				if (c.toolNames.includes(name)) {
					const extracted = extractJson(rawArgs)
					const argsString = extracted && typeof extracted === "object" ? JSON.stringify(extracted) : "{}"
					
					toolCallsList.push(toolCall(name, argsString))
				}
			}

			// Jeśli udało się sparsować chociaż jedno narzędzie, zwracamy je jako tool_calls
			if (toolCallsList.length > 0) {
				return {
					message: {
						role: "assistant",
						content: content, // Przekazujemy tekst wstępny asystenta (o ile istnieje)
						tool_calls: toolCallsList,
					},
					finish: "tool_calls",
				}
			}
		}

		// 2. Fallback: Dotychczasowa logika dla modeli poprawnie stosujących się do formatu z promptSuffix
		const obj = jsonValue as { name?: string; arguments?: unknown }
		if (obj && typeof obj === "object" && obj.name && c.toolNames.includes(obj.name)) {
			return {
				message: {
					role: "assistant",
					content: null,
					tool_calls: [toolCall(obj.name, JSON.stringify(obj.arguments ?? {}))],
				},
				finish: "tool_calls",
			}
		}
	}
	return { message: { role: "assistant", content: text }, finish: "stop" }
}

/**
 * Live filter for token streaming: drop reasoning blocks (even unclosed) and trailing markers.
 * Handles both Qwen's `<think>…</think>` and Gemma's `<|channel>thought…<channel|>answer`.
 */
function streamClean(full: string): string {
	let s = full
		.replace(/\n>\s*EOF by user[\s\S]*$/i, "")
		.replace(/\s*\[end of text\]\s*$/i, "")
		.replace(/<think>[\s\S]*?<\/think>/gi, "")
		.replace(/<\|channel>[\s\S]*?<channel\|>/gi, "")
	// An unclosed reasoning block is in progress — suppress everything from its opener.
	const open = s.search(/<think>|<\|channel>/i)
	if (open !== -1) s = s.slice(0, open)
	return s
}

const SSE_HEADERS = {
	"content-type": "text/event-stream",
	"cache-control": "no-cache",
	connection: "keep-alive",
}

function sseChunk(
	id: string,
	created: number,
	model: string,
	delta: Record<string, unknown>,
	finish: string | null,
): Uint8Array {
	const payload = {
		id,
		object: "chat.completion.chunk",
		created,
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
	}
	return new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`)
}

const DONE = new TextEncoder().encode("data: [DONE]\n\n")

/** Real token streaming for a plain-content reply (llama only): emit cleaned deltas as they arrive. */
function streamContent(
	model: string,
	run: Runner,
	args: Parameters<Runner>[0],
	log?: (msg: string) => void,
): Response {
	const id = `chatcmpl-${crypto.randomUUID()}`
	const created = Math.floor(Date.now() / 1000)
	const TAIL = 16 // hold back a tail so partial trailing markers aren't emitted
	const stream = new ReadableStream<Uint8Array>({
		async start(ctrl) {
			const push = (delta: Record<string, unknown>, finish: string | null = null) =>
				ctrl.enqueue(sseChunk(id, created, model, delta, finish))
			push({ role: "assistant" })
			let buffer = ""
			let emitted = 0
			try {
				await run({
					...args,
					onToken: (chunk) => {
						buffer += chunk
						const clean = streamClean(buffer)
						const upto = clean.length - TAIL
						if (upto > emitted) {
							push({ content: clean.slice(emitted, upto) })
							emitted = upto
						}
					},
				})
				const clean = streamClean(buffer)
				if (clean.length > emitted) push({ content: clean.slice(emitted) })
				push({}, "stop")
			} catch (err) {
				// Headers are already sent, so surface the failure in the stream (and the log) rather
				// than ending with a silent empty completion.
				const msg = err instanceof Error ? err.message : String(err)
				log?.(`chat ✗ stream error: ${msg.split("\n")[0] ?? msg}`)
				push({ content: `\n[error: ${msg.split("\n")[0]}]` }, "stop")
			}
			ctrl.enqueue(DONE)
			ctrl.close()
		},
	})
	return new Response(stream, { headers: SSE_HEADERS })
}

/** Buffered streaming: a fully-computed reply (content or tool_calls) emitted as one SSE delta. */
function streamBuffered(model: string, message: Record<string, unknown>, finish: string): Response {
	const id = `chatcmpl-${crypto.randomUUID()}`
	const created = Math.floor(Date.now() / 1000)
	const stream = new ReadableStream<Uint8Array>({
		start(ctrl) {
			const push = (delta: Record<string, unknown>, f: string | null = null) =>
				ctrl.enqueue(sseChunk(id, created, model, delta, f))
			push({ role: "assistant" })
			const calls = message["tool_calls"]
			if (Array.isArray(calls)) {
				push({ tool_calls: calls.map((t, index) => ({ index, ...(t as object) })) })
			} else if (message["content"]) {
				push({ content: message["content"] })
			}
			push({}, finish)
			ctrl.enqueue(DONE)
			ctrl.close()
		},
	})
	return new Response(stream, { headers: SSE_HEADERS })
}

/** auto mode: when not hard-constrained, try to parse the reply text as a tool-call JSON. */
function autoJson(mode: ToolMode, json: unknown, text: string): unknown {
	if (mode !== "auto" || json !== undefined) return json
	return extractJson(text)
}

/** Handle `POST /v1/chat/completions`. `log` (optional) traces the request and any upstream error. */
export async function handleChatCompletion(
	req: Request,
	run: Runner,
	log?: (msg: string) => void,
): Promise<Response> {
	let body: ChatRequest
	try {
		body = (await req.json()) as ChatRequest
	} catch {
		log?.("chat ✗ invalid JSON body")
		return apiError("invalid JSON body")
	}
	if (typeof body.model !== "string") return apiError("missing 'model'")
	if (!Array.isArray(body.messages) || body.messages.length === 0) {
		return apiError("missing 'messages'")
	}
	log?.(
		`chat ▶ model=${body.model} msgs=${body.messages.length} ` +
			`stream=${body.stream ?? false} tools=${body.tools?.length ?? 0}`,
	)

	const { system, prompt } = body.model !== "browser" ? messagesToPrompt(body.messages) : messagesToPrompt([body.messages.pop()!])
	const c = buildConstraint(body)
	const fullPrompt = c.promptSuffix ? prompt + c.promptSuffix : prompt
	// For auto we don't hard-constrain; for forced/required/json we do.
	const schema = c.mode === "auto" ? undefined : c.schema
	const args: Parameters<Runner>[0] = {
		model: body.model,
		prompt: fullPrompt,
		signal: req.signal,
		...(system ? { system } : {}),
		...(schema ? { schema } : {}),
		...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
		...(body.max_tokens !== undefined ? { maxTokens: body.max_tokens } : {}),
		...(body.seed !== undefined ? { seed: body.seed } : {}),
	}

	// Streaming: real token stream for plain content; tool-calls / browser are buffered then chunked.
	if (body.stream) {
		if (c.mode === "none" && body.model !== "browser")
			return streamContent(body.model, run, args, log)
		try {
			const r = await run(args)
			const { message, finish } = toMessage(c, r.text, autoJson(c.mode, r.json, r.text))
			return streamBuffered(body.model, message, finish)
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err)
			log?.(`chat ✗ upstream error: ${msg.split("\n")[0] ?? msg}`)
			return apiError(msg, 502, "upstream_error")
		}
	}

	let result: { text: string; json: unknown; tokens: number | undefined }
	try {
		result = await run(args)
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err)
		log?.(`chat ✗ upstream error: ${msg.split("\n")[0] ?? msg}`)
		return apiError(msg, 502, "upstream_error")
	}
	const { message, finish } = toMessage(c, result.text, autoJson(c.mode, result.json, result.text))
	const completionTokens = result.tokens ?? 0
	return json({
		id: `chatcmpl-${crypto.randomUUID()}`,
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model: body.model,
		choices: [{ index: 0, message, finish_reason: finish, logprobs: null }],
		usage: {
			prompt_tokens: 0,
			completion_tokens: completionTokens,
			total_tokens: completionTokens,
		},
	})
}

/** Handle `GET /v1/models`. */
export function listModels(): Response {
	const created = Math.floor(Date.now() / 1000)
	const ids = [...llamaModelIds, "browser"] // chat-completion-capable only (not the image models)
	return json({
		object: "list",
		data: ids.map((id) => ({ id, object: "model", created, owned_by: "dyfuzor" })),
	})
}
