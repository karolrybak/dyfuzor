/** Tiny timestamped console logger shared by the server entry points. */
export type Logger = (...args: unknown[]) => void

function stamp(): string {
	// HH:MM:SS.mmm — enough to eyeball request timings without a date library.
	return new Date().toISOString().slice(11, 23)
}

export function createLogger(prefix: string, quiet = false): Logger {
	if (quiet) return () => {}
	return (...args: unknown[]) => console.log(`[${stamp()}] ${prefix}`, ...args)
}
