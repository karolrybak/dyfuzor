import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

// Served at `/` by the Bun server (src/server/websocket.ts) from `web/dist`.
export default defineConfig({
	base: "/",
	plugins: [react()],
	// Excalidraw reads this at module load.
	define: {
		"process.env.IS_PREACT": JSON.stringify("false"),
	},
	// Allow `import "../../template.excalidraw?raw"` from the repo root (one level above web/).
	server: {
		fs: { allow: [".."] },
	},
})
