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

## Web frontend (Excalidraw → Ideogram)

`web/` is a Vite + React app that uses Excalidraw as a visual scene editor for
Ideogram. Run the server, then the frontend:

```sh
bun run serve        # ws backend on :8787 (terminal 1)
bun run web:dev      # vite dev server, open the printed localhost URL (terminal 2)
```

The app opens the hand-designed starter template (`template.excalidraw`): a left
panel of labelled input boxes, a palette, and the locked `dyfuzor:scene` frame on
the right. Fields are classified **by their `link`** (box or free text — the shape
doesn't matter); scene content is classified by shape. The mapping
(`web/src/scene-to-prompt.ts`):

| You draw…                                          | Becomes…                                            |
| -------------------------------------------------- | --------------------------------------------------- |
| locked rect, link `dyfuzor:scene`                  | the coordinate frame; its aspect ratio sets the output size (snapped to ×16) |
| box/text, link `dyfuzor:title`                     | `high_level_description`                            |
| box/text, link `dyfuzor:aesthetics`/`lighting`/`medium`/`art_style`/`photo` | the matching `style_description` field |
| box `dyfuzor:palette` with colored rects inside    | `style_description.color_palette` (their fill colors, ≤16) |
| box/text, link `dyfuzor:bg`                        | `background`                                        |
| **inside the frame:** rectangle with bound text    | an `obj` element (`desc` = the text)                |
| **inside the frame:** free text `literal :: description` | a `text` element (no `::` ⇒ `desc` = the text) |

Any element inside the frame whose stroke/fill is a real color (not
white/black/transparent) contributes that color to its per-element
`color_palette` (≤5). The prompt shape is the arktype schema in `src/schema.ts`
(the single source of truth, also used to validate before generation). Note
`style_description` is all-or-nothing — it needs `aesthetics` + `lighting` +
`medium` + (`art_style` or `photo`); the `color_palette` only attaches when the
style is complete.

Two modes (toggle in the panel):

- **Local (GPU)** — **Generuj** maps the scene, sends it over the WebSocket, and
  shows the result (click to download). Needs `bun run serve`.
- **Online (copy)** — **Kopiuj prompt do schowka** copies the mapped prompt JSON
  to paste into the Ideogram web app. No backend needed. Build a copy-only demo
  with `VITE_DYFUZOR_MODE=online`.

## Notes

- The Ideogram models stream layers within an 8 GiB VRAM budget
  (`--max-vram 8 --stream-layers`) so they fit the RTX 3060 — that's the default.
- A busy GPU (e.g. another process holding VRAM) will surface as a clear
  out-of-memory error from `generate`.
