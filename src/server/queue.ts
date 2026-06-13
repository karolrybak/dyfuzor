let queue: Promise<unknown> = Promise.resolve()

/**
 * Run tasks strictly one at a time. The GPU does a single generation at a time, so every GPU job
 * (WebSocket requests, the Matrix bot) funnels through here to avoid concurrent runs fighting over
 * VRAM.
 */
export function enqueue<T>(task: () => Promise<T>): Promise<T> {
	const run = queue.then(task, task)
	queue = run.catch(() => {})
	return run
}
