# dyfuzor

A personal local-GPU server and TypeScript toolkit around the local `sd-cli`
(stable-diffusion.cpp, CUDA) and `llama.cpp`. One `Bun.serve` exposes a WebSocket
protocol plus HTTP endpoints (a React control panel, an OpenAI-compatible `/v1`
API, LoRA management, a capability catalog), and the same engines back a Matrix
bot and a daily "on this day" image post.

Two runtime deps: **arktype** (schemas/validation) and **matrix-js-sdk** (lazily
imported, only when the bot runs). The core `generate()`/`complete()` path just
builds the right argv and shells out to the local binaries.

## Quick start

```sh
bun install
bun run build      # build the web panel → web/dist
bun run serve      # UI + WebSocket + HTTP API on http://localhost:8787
                   #   DYFUZOR_MATRIX=0 to disable the bot
                   #   DYFUZOR_PORT, DYFUZOR_LLAMA_CTX, DYFUZOR_VERBOSE (or `-vv`)
```

Open `http://localhost:8787` for the panel, or use it as a library / via the API.

> **Setup:** dyfuzor ships no weights. It shells out to local `sd-cli`
> (stable-diffusion.cpp, CUDA) and `llama.cpp` binaries and reads model files from
> a single root dir. The exact binary paths, model-folder layout, and which files
> each model needs are documented in **[MODELS.md](MODELS.md)** — paths default to
> this machine's locations; override per call with `config: { binPath, modelsDir }`
> or edit `src/ai/models.ts` / `src/ai/llama-models.ts`.

## Models

**Image** (`sd-cli`, registry in `src/ai/models.ts`):

| `model`          | prompt | modes                          | notes                                  |
| ---------------- | ------ | ------------------------------ | -------------------------------------- |
| `klein-4b`       | text   | generate                       | FLUX.2-klein-4B (Q8), fast (4 steps)   |
| `klein-4b-base`  | text   | generate · edit · img2img · inpaint | non-distilled; classic CFG, ~28 steps; best LoRA fidelity |
| `klein-9b`       | text   | generate                       | FLUX.2-klein-9B (Q4), sharper          |
| `klein-9b-base`  | text   | generate · edit · img2img · inpaint | highest quality; classic CFG, ~28 steps |
| `ideogram4-q8`   | JSON   | generate                       | Ideogram-4 (Q8), best detail; slow     |
| `ideogram4-q4`   | JSON   | generate                       | Ideogram-4 (Q4), ~2× faster            |
| `flux-kontext`   | text + ref | edit                       | FLUX.1-Kontext-dev, instruction edit   |
| `wai-anima`      | text   | generate                       | WAI-Anima (Anima arch), anime          |

`base` klein needs classic CFG (`cfgScale > 1`, no guidance); the distilled ones
run at `cfg 1` in 4 steps. Edit (`-r` reference image) and img2img/inpaint
(`--init-img` + `strength`, `--mask`) are enabled on the base models.

**Text/vision** (`llama.cpp`, registry in `src/ai/llama-models.ts`):
`qwen3.5-2b/4b/9b`, `qwen2.5-coder-7b`, `gemma4-12b` (32k ctx, thought-channel
stripped), `qwen3-vl-8b` (vision: image + text → JSON), plus `browser` (proxied to
a Tampermonkey agent). Reasoning Qwen3.5 models can stall in a `<think>` block —
prefer `qwen2.5-coder-7b` for reliable one-shot prompt/JSON generation.

## Library

```ts
import { generate, complete } from "dyfuzor"

const img = await generate({ model: "klein-4b", prompt: "a lovely cat", output: "cat.png" })
console.log(img.outputPath, img.seed, img.totalSec)

const out = await complete({ model: "qwen2.5-coder-7b", prompt: "Capital of Poland? One word." })
console.log(out.text)
```

Ideogram takes a structured prompt — use the typed builder (`ideogramPrompt`, `text`, `obj`),
validated against the arktype schema in `src/schema/ideogram.ts`. `generate()` also takes
`width/height`, `seed`, `steps`, `cfgScale`/`guidance`, `negativePrompt`, `loras`, `refImages`,
`initImage`+`strength`, `maskImage`, `onLog`, `signal`, and `config: { binPath, modelsDir }`.

## HTTP / WebSocket API (all on `:8787`)

- **WS** — the arktype protocol in `src/schema/websocket.ts`: send `generate` / `complete` /
  `abort`; receive `log` / `result` (+ a binary PNG frame) / `completion` / `error`. Aborts on
  socket close. Image inputs accept a server path or a `data:image/…;base64,…` URL.
- `GET /catalog` — authoritative task → models + installed LoRAs. The panel builds every selector
  from this, so it never desyncs.
- `GET /loras?model=` · `POST /loras/import {model, air}` · `DELETE /loras?model=&name=` ·
  `GET /loras/preview?model=&name=` — list / import (Civitai by AIR/URL) / delete / cached preview.
- `POST /v1/chat/completions` · `GET /v1/models` — OpenAI-compatible (chat models + `browser`),
  with tool calling and SSE streaming.
- `POST /send-to-chat {text?, image?, roomId?}` — push a message/image into the Matrix bot's rooms.
- `GET /health` — liveness (`ok`, uptime, bot/agent status).
- `/tm-agent` — WebSocket for the Tampermonkey browser agent (the `browser` model).

## Web panel (`web/`)

Vite + React, served on `/`. Two tabs:

- **Tools** — task (generate / edit / img2img / inpaint / vision / complete), model, exact W×H,
  per-generation seed/steps/cfg/negative; drop/paste/upload an image; an inpaint mask painter; a
  LoRA picker (thumbnails, weight, trigger words, Civitai import, delete); a "send to chat" box.
- **Scene** — Excalidraw → Ideogram-JSON editor: draw a layout, **Generuj** over WS or copy the JSON.

## LoRA + Civitai

Each model owns a `<model>/lora/` dir. Import from Civitai by AIR / URL / `model@version`
(`POST /loras/import` or `bun run src/ai/lora.ts import <model> <url>`); the weight file, a
`<name>.json` metadata sidecar, and a cached `<name>.preview.*` thumbnail are stored side by side.
Downloads need a Civitai API key — put it in `civitai_api_key.txt` (gitignored), `CIVITAI_TOKEN`,
or the panel's token field. Apply with `loras: [{ name, weight }]` (sd.cpp `<lora:name:weight>`).

## Matrix bot

`!dyfuzor` commands (see `src/server/matrix.ts`):

```
!dyfuzor                       list the image models
!dyfuzor@<model>               list that model's LoRAs
!dyfuzor@<model> <prompt>      generate (no LoRA)
!dyfuzor@<model>:<l1,l2> …     generate with those LoRAs
!dyfuzor <prompt>              generate on the default fast model (klein-4b)
!dyfuzor today | May 12 | …    a random Wikipedia "on this day" image
```

E2EE via ephemeral rust-crypto (fresh password login each start). Creds:
`matrix-credentials.json` (gitignored) or `MATRIX_*` env. Auto-arms with `serve` when creds resolve.

## Daily "on this day"

`bun run daily` (`examples/daily-onthisday.ts`) picks a random Wikipedia event for today (skipping
grim ones), turns it into a prompt (`qwen2.5-coder-7b`), generates it (`klein-9b`), and posts the
text + image to the bot's rooms via `/send-to-chat`. Configurable via `DYFUZOR_URL`,
`DYFUZOR_PROMPT_MODEL`, `DYFUZOR_IMAGE_MODEL`, `DYFUZOR_SIZE`, `DYFUZOR_NO_FILTER`. Meant for a daily
systemd timer (see the `dyfuzor-daily.service`/`.timer` units).

## Scripts

```sh
bun run serve        # UI + WS + HTTP API on :8787 (+ Matrix bot)
bun run build        # build the web panel (alias of web:build)
bun run web:dev      # panel with HMR (talks to the WS on :8787 — run serve too)
bun run bot          # Matrix bot only (standalone)
bun run complete <model> <prompt> [schema] [image]   # llama.cpp one-shot CLI
bun run generate <model> <prompt> [output] [image] [mask] [strength]   # sd-cli one-shot CLI
bun run daily        # post today's "on this day" image
bun run example      # examples/spaceflow.ts (ideogram4-q4)
bun run typecheck && bun run format:check
```

Paths to `sd-cli` / `llama.cpp` / models default to this machine; override per call via `config`.
The Ideogram models stream layers within an 8 GiB VRAM budget so they fit the RTX 3060; the Q8 9B
base only fits whole in Q4 (VRAM segmentation corrupts it).

## License

[AGPL-3.0-or-later](LICENSE). Built on the GPL/AGPL ecosystem (stable-diffusion.cpp, llama.cpp). The
models themselves are **not** included and carry their own licenses (FLUX.2/.1, Ideogram, Qwen,
Gemma, Civitai checkpoints) — check each before use/redistribution.
