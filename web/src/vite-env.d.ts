/// <reference types="vite/client" />

interface ImportMetaEnv {
	/** Set `VITE_DYFUZOR_MODE=online` at build time to default to the copy-only mode. */
	readonly VITE_DYFUZOR_MODE?: string
}

interface ImportMeta {
	readonly env: ImportMetaEnv
}
