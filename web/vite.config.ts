import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({
	plugins: [react()],
	// Excalidraw reads this at module load.
	define: {
		"process.env.IS_PREACT": JSON.stringify("false"),
	},
	// Allow importing `template.excalidraw?raw` from the repo root (one level above `web/`).
	server: {
		fs: { allow: [".."] },
	},
})
