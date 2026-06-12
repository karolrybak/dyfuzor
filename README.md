# dyfuzor

Tiny, zero-dependency TypeScript wrapper around the local `sd-cli`
(stable-diffusion.cpp, CUDA build) for generating images from TypeScript.

Bun-first. The library just builds the right `sd-cli` argv per model and spawns
it — model files and sane per-model defaults live in a registry, so from TS you
only pass what matters (prompt, resolution, seed, steps…).

## Models

| `model`         | prompt   | speed @1024²     | notes                                |
| --------------- | -------- | ---------------- | ------------------------------------ |
| `klein-4b`      | text     | ~6 s (4 steps)   | FLUX.2-klein-4B, plain text prompt   |
| `ideogram4-q8`  | JSON     | ~3:47 (20 steps) | Ideogram-4, best detail              |
| `ideogram4-q4`  | JSON     | ~2:00 (12 steps) | Ideogram-4, ~2× faster, softer       |
| `flux-kontext`  | text + ref image | ~19 s (20 steps) | FLUX.1-Kontext-dev, image **edit** (`refImages`) |

## Usage

```ts
import { generate } from "dyfuzor"

// klein: plain text
const a = await generate({
	model: "klein-4b",
	prompt: "a lovely cat",
	output: "cat.png",
})
console.log(a.outputPath, a.seed, a.totalSec)
```

Ideogram takes a structured prompt — use the typed builder:

```ts
import { generate, ideogramPrompt, text, obj } from "dyfuzor"

const prompt = ideogramPrompt({
	highLevel: "A neon poster reading HELLO",
	style: { aesthetics: "cyberpunk", color_palette: ["#00F0FF", "#FF3B30"] },
	background: "dark wet city street at night",
	elements: [
		text("the word HELLO in bold neon tubing", { bbox: [400, 200, 600, 800] }),
		obj("a small robot waving in the foreground"),
	],
})

const b = await generate({
	model: "ideogram4-q4",
	prompt,
	width: 1024,
	height: 1024,
	seed: 42,
	output: "hello.png",
	onLog: (c) => process.stderr.write(c), // live progress (optional)
})
```

Run the bundled example:

```sh
bun install
bun run example      # generates spaceflow.png with ideogram4-q4
bun run typecheck
```

## `generate(options)`

Required: `model`, `prompt`, `output`. Optional: `width`, `height`, `seed`,
`steps`, `cfgScale`, `negativePrompt`, `batchCount`, `maxVram`, `streamLayers`,
`diffusionFlashAttn`, `offloadToCpu`, `extraArgs`, `onLog`, `signal`, `config`.

Returns `{ outputPath, seed, samplingSec, totalSec, command, log }`.

Paths to `sd-cli` and the models dir default to this machine's locations; override
per call with `config: { binPath, modelsDir }`.

## Web control panel

`web/` is a Vite + React single-page panel that the server serves on `/` — so
`bun run web:build && bun run serve` gives you the UI **and** the WS at
`http://localhost:8787`. Two tabs:

- **Tools** — pick a **task** (generate / edit / vision / complete), a **model** and **size**,
  type a prompt, drop/paste/upload an image, hit **Run** → image (download) or JSON.
- **Scene** — the Excalidraw → Ideogram editor: draw a scene, then **Generuj** (over WS) or
  **Copy Ideogram JSON**.

It speaks the same WS protocol other clients use.

```sh
bun run web:build && bun run serve   # build the panel, serve UI + WS on :8787
bun run web:dev                      # or: panel with HMR (also run `bun run serve`)
```

## Excalidraw → Ideogram frontend

The visual scene editor (draw an Excalidraw layout → Ideogram JSON prompt) lives in its own
standalone, backend-free repo: **`dyfuzor-web`** (deploys to GitHub Pages). The prompt shape
it targets is the arktype schema in `src/schema/ideogram.ts` (the single source of truth here,
also used to validate before generation).

## Notes

- The Ideogram models stream layers within an 8 GiB VRAM budget
  (`--max-vram 8 --stream-layers`) so they fit the RTX 3060 — that's the default.
- A busy GPU (e.g. another process holding VRAM) will surface as a clear
  out-of-memory error from `generate`.
