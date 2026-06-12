import { unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type GenerateOptions, generate } from "../ai/generate.ts"
import type { DyfuzorConfig } from "../ai/models.ts"
import type { ModelId } from "../ai/types.ts"
import { enqueue } from "./queue.ts"

export interface ClipboardOptions {
	/** Clipboard text starting with this prefix is treated as a prompt. */
	prefix?: string
	/** Model used for clipboard generations (default `klein-4b`). */
	model?: ModelId
	/** Output size — kept small (512²) by default so clipboard turnaround is fast. */
	width?: number
	height?: number
	config?: Partial<DyfuzorConfig>
	tmpDir?: string
	onEvent?: (event: ClipboardWatchEvent) => void
}

export type ClipboardWatchEvent =
	| { type: "match"; prompt: string }
	| { type: "done"; prompt: string; totalSec: number | undefined }
	| { type: "error"; prompt: string; message: string }

const DEFAULT_PREFIX = "dyfuzor://"
const DEFAULT_MODEL: ModelId = "klein-4b"
const DEFAULT_SIZE = 512

interface RunConfig {
	model: ModelId
	width: number
	height: number
	config?: Partial<DyfuzorConfig>
	tmpDir?: string
}

/** Read NUL-delimited clipboard snapshots emitted by `wl-paste --watch`. */
async function readSnapshots(
	stream: ReadableStream<Uint8Array>,
	onSnapshot: (text: string) => Promise<void>,
): Promise<void> {
	const reader = stream.getReader()
	const decoder = new TextDecoder()
	let buf = ""
	for (;;) {
		const { done, value } = await reader.read()
		if (done) break
		buf += decoder.decode(value, { stream: true })
		let idx = buf.indexOf("\0")
		while (idx !== -1) {
			const snapshot = buf.slice(0, idx)
			buf = buf.slice(idx + 1)
			await onSnapshot(snapshot)
			idx = buf.indexOf("\0")
		}
	}
}

/** Put PNG bytes on the Wayland clipboard with the right MIME type. */
async function copyImage(bytes: Uint8Array): Promise<void> {
	const proc = Bun.spawn(["wl-copy", "--type", "image/png"], {
		stdin: "pipe",
		stderr: "ignore",
	})
	proc.stdin.write(bytes)
	proc.stdin.end()
	await proc.exited
}

async function runOne(
	prompt: string,
	cfg: RunConfig,
	emit: (event: ClipboardWatchEvent) => void,
): Promise<void> {
	const file = join(cfg.tmpDir ?? tmpdir(), `dyfuzor-clip-${crypto.randomUUID()}.png`)
	try {
		const opts: GenerateOptions = {
			model: cfg.model,
			prompt,
			output: file,
			width: cfg.width,
			height: cfg.height,
		}
		if (cfg.config) opts.config = cfg.config
		const result = await generate(opts)
		const bytes = await Bun.file(result.outputPath).bytes()
		await copyImage(bytes)
		emit({ type: "done", prompt, totalSec: result.totalSec })
	} catch (err) {
		emit({ type: "error", prompt, message: err instanceof Error ? err.message : String(err) })
	} finally {
		await unlink(file).catch(() => {})
	}
}

/**
 * Watch the Wayland clipboard; when text like `dyfuzor://a lovely cat` appears,
 * generate an image and copy it back to the clipboard as `image/png`.
 * Returns a stop function.
 */
export function startClipboardWatcher(options: ClipboardOptions = {}): () => void {
	const prefix = options.prefix ?? DEFAULT_PREFIX
	const emit = options.onEvent ?? (() => {})

	const runCfg: RunConfig = {
		model: options.model ?? DEFAULT_MODEL,
		width: options.width ?? DEFAULT_SIZE,
		height: options.height ?? DEFAULT_SIZE,
	}
	if (options.config) runCfg.config = options.config
	if (options.tmpDir) runCfg.tmpDir = options.tmpDir

	const proc = Bun.spawn(
		["wl-paste", "--type", "text/plain", "--watch", "sh", "-c", 'cat; printf "\\0"'],
		{ stdout: "pipe", stderr: "ignore" },
	)

	let lastPrompt: string | undefined
	void readSnapshots(proc.stdout, async (snapshot) => {
		const text = snapshot.trim()
		if (!text.startsWith(prefix)) return
		const prompt = text.slice(prefix.length).trim()
		// Skip empties and the prompt we just handled (wl-paste can refire).
		if (prompt.length === 0 || prompt === lastPrompt) return
		lastPrompt = prompt
		emit({ type: "match", prompt })
		await enqueue(() => runOne(prompt, runCfg, emit))
	})

	return () => {
		proc.kill()
	}
}
