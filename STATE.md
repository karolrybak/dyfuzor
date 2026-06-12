# dyfuzor — state / handoff

Session handoff (2026-06-12). Everything below typechecks, formats (biome), and
builds green. The local sd.cpp CUDA build is done — no compiling needed here.

## What this is

A Bun/TypeScript toolkit around the local `sd-cli` (stable-diffusion.cpp CUDA
build) for generating images, plus a WebSocket server, a Wayland clipboard
watcher, and an Excalidraw-based web frontend for composing Ideogram prompts.

## Layout

- `src/schema.ts` — **arktype schema = single source of truth** for the Ideogram
  prompt shape. `generate()` validates object prompts against it.
- `src/ideogram.ts` — TS types derived from the schema + builders (`obj`, `text`,
  `ideogramPrompt`). `text(text, desc, opts)` — literal + description.
- `src/generate.ts` — `generate(opts)` builds the `sd-cli` argv, spawns it,
  streams logs, parses seed/timings, validates ideogram prompts, throws on OOM.
- `src/models.ts` — registry of 3 models + `defaultConfig` (binPath, modelsDir).
- `src/protocol.ts` — pure wire types (`GenerateRequest`/`ServerMessage`).
- `src/websocket.ts` — `Bun.serve` WS image server + timestamped logs + optional
  clipboard watcher. `src/clipboard.ts` — `dyfuzor://…` → generate → `wl-copy`.
- `src/queue.ts` — shared serialization (one generation at a time).
- `src/log.ts` — tiny timestamped logger.
- `web/` — Vite + React + Excalidraw frontend (own package.json). Scene →
  `web/src/scene-to-prompt.ts` → Ideogram prompt. Local + Online modes.

## Models (on NVMe `/home/kr/Models/`, ~12× faster cold load than the old `/hdd`)

- `flux2-klein-4b/flux-2-klein-4b-Q8_0.gguf` + `…/vae/diffusion_pytorch_model.safetensors`
- `ideogram4/ideogram4-{Q8_0,Q4_0}.gguf` + `ideogram4_uncond-{Q8_0,Q4_0}.gguf`
- `qwen3-vl/Qwen3-4B-Q5_K_M.gguf` (klein encoder) + `qwen3-vl/Qwen3-VL-8B-Instruct-Q5_K_M.gguf` (ideogram encoder)
  — identify by exact byte size if names drift: Qwen3-4B = 2889514272, Qwen3-VL-8B = 5851114336.
  Models: `klein-4b` (text prompt), `ideogram4-q4` (~2min @1024), `ideogram4-q8` (~3:47, sharper).

## Run

```sh
bun install
bun run serve        # WS server :8787 + clipboard watcher (DYFUZOR_CLIPBOARD=0 to disable)
bun run web:dev      # frontend (needs serve running for Local mode)
bun run typecheck && bun run web:typecheck && bun run web:build
bun run example      # examples/spaceflow.ts (ideogram4-q4)
```

## Mapping conventions (web/src/scene-to-prompt.ts)

Reworked 2026-06-12 to match the hand-designed `template.excalidraw` (loaded as the
web app's starter scene via `template.ts` → `?raw` import; `fs.allow:[".."]` in vite).

- **Panel fields classified by `link`** (box *or* free text; shape irrelevant). Content
  = a box's bound text, or a text's own text. Links use the `dyfuzor:` namespace:
  `dyfuzor:title`→high_level, `dyfuzor:aesthetics|lighting|medium|art_style|photo`→style,
  `dyfuzor:bg`→background. (Legacy `style:<field>` still accepted.)
- **`dyfuzor:palette`** box → `style.color_palette`: fill colors of every rect whose
  center is inside it (uppercase hex, ≤16). Palette only attaches when style is complete.
- **`dyfuzor:scene`** locked rect = the 0..1000 frame; its **aspect ratio → output
  width/height**, snapped to multiples of 16 (~1 MP). `sceneToPrompt` now returns
  `{ prompt, width, height }`; `App.tsx` forwards w/h to the generate request.
- **Inside the frame** (unlocked, center inside): rectangle with bound text → `obj`
  (desc = text); free text → `text`, split on `::` into `literal :: desc` (no `::` ⇒
  desc = literal). Each element's stroke/fill (minus white/black/transparent, incl.
  Excalidraw default `#1E1E1E`) → per-element `color_palette` (≤5).
- **Text uses `originalText`, not `text`** — Excalidraw inserts hard `\n`s when bound text
  wraps in a narrow box (a box reading "Laser beam" stored `"La\nser\nbe\nam"` and the model
  rendered single letters). `originalText` is the unwrapped input. Descriptions/fields/bg also
  run through `oneLine()` (whitespace → single space); literal `text` keeps intentional breaks.
- `sceneDimensions(elements, preset)` is a cheap prompt-free size readout; `App.tsx` shows it
  live ("image size W × H" in the panel) via Excalidraw `onChange`. Three S/M/L glyph buttons
  pick the `SizePreset`: **small** = longest side 512, **medium** = ~1 MP (default, current
  behavior), **large** = longest side 2048; all snapped to ×16. The preset only feeds the
  generate request's width/height (via `sceneToPrompt(elements, preset)`); held in a ref so the
  `onChange`/`buildPrompt` callbacks stay stable.
- `style_description` is **all-or-nothing** (aesthetics+lighting+medium + art_style|photo);
  incomplete → omitted.
- Both `template.excalidraw` and `template_blank.excalidraw` had 4 field boxes mislinked
  to `dyfuzor:scene` (copy-paste leftover) — fixed to title/aesthetics/lighting/medium.
- biome now respects `.gitignore` (`vcs.useIgnoreFile`) so `format:check` skips `web/dist`.

## Open / next

- **Template layout**: ✅ done — boxed-field convention wired (see above), `::` text
  separator adopted, palette wired. `background` has no panel field yet (defaults to
  ""); add a `dyfuzor:bg` box to the template if a background description is wanted.
- **Colors → palette**: ✅ done — palette box → `style.color_palette`; per-element
  stroke/fill → element `color_palette`.
- **Push to GitHub**: `git init` + first commit + push (was the plan after the
  template settles). The Online mode + README make it useful without the GPU stack.
- Delete the bogus `ideogram-schema.json` in the sd.cpp repo root (wrong source;
  `src/schema.ts` replaces it).

## Gotchas

- arktype results: check `out instanceof ArkErrors` (extends Array, not Error).
- GPU contention: the user's `engine-candle` (szczupak) often holds ~9.5 GB VRAM;
  ideogram then OOMs. Ideogram needs `--max-vram 8 --stream-layers` (baked into the
  registry defaults) to fit the RTX 3060.
- `sd-cli` driver runpath is baked in (no `LD_LIBRARY_PATH` needed).
