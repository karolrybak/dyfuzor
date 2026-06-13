# dyfuzor — state / handoff

Everything typechecks, formats (biome), and builds green. The local sd.cpp/llama.cpp
CUDA builds are done — no compiling needed here.

## Update — 2026-06-13 (current)

Large feature pass on top of the 2026-06-12 handoff below (which is still accurate for
the core architecture). What's new since:

- **More image models** (`src/ai/models.ts`): `klein-4b-base`, `klein-9b`, `klein-9b-base`
  (FLUX.2), `wai-anima` (Anima arch). `base` klein is non-distilled → **classic CFG**
  (`cfgScale 3.5`, no guidance, ~28 steps); distilled run `cfg 1` / 4 steps. 9B pairs with the
  **Qwen3-VL-8B** encoder (4B's encoder has the wrong hidden dim → ggml mul_mat assert). 9B base
  ships as Q4 (Q8 only fits via VRAM segmentation, which corrupts output).
- **Model `modes`** replace the old single `task`: `generate | edit | img2img | inpaint`. A model
  lists what it serves; the base klein models do all four. `flux-kontext` = `edit` only.
- **More llama models** (`src/ai/llama-models.ts`): `gemma4-12b` (`--jinja`, 32k ctx via
  flash-attn + q8 KV; strips its `<|channel>thought…<channel|>` reasoning), plus the existing
  qwen3.5/qwen2.5-coder/qwen3-vl. New per-model `flashAttn`/`kvQuant`/`ctxSize` defaults and a
  `CompleteOptions.ctxSize` / `DYFUZOR_LLAMA_CTX` override.
- **LoRA** (`src/ai/lora.ts`): per-model `<model>/lora/` dir; `listLoras`, `deleteLora`,
  `importFromCivitai` (Civitai **v1 REST API**, not HTML scraping; `fetchFollow` does manual
  redirects — Bun's auto-redirect to Backblaze B2 hangs, and `Bun.write(stream)` hangs so we
  buffer). Token from `civitai_api_key.txt` (gitignored) / `CIVITAI_TOKEN` / request. Sidecar
  `<name>.json` + cached `<name>.preview.*` (lazy-downloaded, served locally by `/loras/preview`).
- **Catalog** (`src/ai/catalog.ts`, types in `src/schema/catalog.ts`): `GET /catalog` =
  authoritative task → models + installed LoRAs; the panel builds every selector from it.
- **New HTTP routes** (`server/websocket.ts`): `/catalog`, `/loras` (GET/DELETE), `/loras/import`,
  `/loras/preview`, `/send-to-chat`, `/health`, plus the tolerant `/v1` routing (with/without
  prefix). `inflight` is a `Set<AbortController>` per socket (overlapping jobs all abort).
- **Matrix bot commands** (`server/matrix.ts`): `!dyfuzor` (list models) / `@model` (list LoRAs) /
  `@model[:loras] <prompt>` / `<prompt>` (default) / `today` | `<date>` (on-this-day). Plus a
  `MatrixBotHandle` with `sendToChat` powering `POST /send-to-chat` (broadcast to rooms).
- **Daily script** (`examples/daily-onthisday.ts`) + shared `src/ai/onthisday.ts` (Wikipedia
  on-this-day → grim filter → prompt → image → chat). Runs via a systemd user timer.
- **Panel**: catalog-driven; exact W×H; per-gen seed/steps/cfg/negative; img2img strength slider;
  inpaint mask painter (`MaskPainter.tsx`); LoRA picker (thumbnails/weight/triggers/import/delete);
  send-to-chat box.
- **OpenAI `/v1`** endpoint with tool calling + SSE streaming (`server/openai.ts`).
- **Removed**: the Wayland clipboard watcher (`server/clipboard.ts`, `DYFUZOR_CLIPBOARD`) — dropped
  as unused; the panel still uses the *browser* clipboard (copy JSON / paste image).

The 2026-06-12 handoff below documents the still-current core (schema/ai/server split, generate/
complete, WS server, Matrix E2EE, Excalidraw scene mapping). Treat any "Open / next" items there
as historical — most are now done, and the clipboard watcher it describes has been removed.

---

Session handoff (2026-06-12).

## What this is

A Bun/TypeScript toolkit around the local `sd-cli` (stable-diffusion.cpp CUDA
build) for generating images, plus a WebSocket server, a Wayland clipboard
watcher, and an Excalidraw-based web frontend for composing Ideogram prompts.

## Layout

`src/` is split into three dirs (reorged 2026-06-12): **`schema/`** = arktype schemas
ONLY (the SoT files), **`ai/`** = engines + model registries, **`server/`** = the WS
server + triggers + infra. `src/index.ts` is the barrel (public API; external
`import "dyfuzor"` paths unchanged). Note two intentional same-named files —
`schema/ideogram.ts` (arktype) vs `ai/ideogram.ts` (builders), and `schema/websocket.ts`
(protocol) vs `server/websocket.ts` (server) — the dir says which is which.

- `schema/ideogram.ts` — **arktype schema = single source of truth** for the Ideogram
  prompt shape (`ideogram` scope, `Prompt`). `generate()` validates against it.
- `schema/websocket.ts` — **arktype schema = SoT** for the WS wire protocol: each export
  is both a runtime validator and an inferred type. `ClientRequest = GenerateRequest |
  CompleteRequest`; `ServerMessage = Log | Result | Completion | Error`. `parseRequest`
  runs the `ClientRequest` validator (rich errors, e.g. bad model → lists valid ids).
  Model-id enums come from the registries' `as const` arrays (`modelIds` in `ai/types.ts`,
  `llamaModelIds` in `ai/llama-models.ts`) via `type.enumerated(...)`; the Ideogram prompt
  is embedded from `schema/ideogram.ts`. Pure types only — safe to import type-only from a
  browser client without bundling arktype.
- `ai/ideogram.ts` — TS types derived from the schema + builders (`obj`, `text`,
  `ideogramPrompt`). `text(text, desc, opts)` — literal + description.
- `ai/generate.ts` — `generate(opts)` builds the `sd-cli` argv, spawns it, streams logs,
  parses seed/timings, validates ideogram prompts, throws on OOM.
- `ai/models.ts` — registry of image models + `defaultConfig` (binPath, modelsDir).
  `ai/types.ts` — `modelIds` + `ModelId`. `ModelFiles` carries either `llm` (klein/ideogram)
  or FLUX.1's `clipL`+`t5xxl` (kontext). **`flux-kontext`** = FLUX.1-Kontext-dev Q4 image
  **edit**: reference image + text prompt → edited image (`-r`), ~19 s on the 3060. Files in
  `/home/kr/Models/flux-kontext/` (diffusion Q4 6.9 GB + t5xxl-fp8 + clip_l + ae; ae grabbed
  ungated from FLUX.1-schnell). Edit inputs on `generate()`: `refImages` (`-r`, repeatable),
  `initImage`+`strength` (img2img), `maskImage` (inpaint); `guidance` → `--guidance`.
- `ai/llama.ts` — `complete(opts)` is the llama.cpp twin of `generate()`. Text models →
  **`llama-completion`** (newer build split `llama-cli`=chat vs `llama-completion`=one-shot)
  with `--no-display-prompt -st`. **Vision** models (those with an `mmproj`, e.g.
  `qwen3-vl-8b`) → **`llama-mtmd-cli`** with `--mmproj` + `--image` (accepts `opts.image`
  path(s)). Both take `-j <schema>` / `--grammar`. `cleanOutput` strips `[end of text]`, the
  `> EOF by user` trailer, **and any `<think>…</think>` block** (Qwen3 emits an empty one by
  default; these are one-shot calls so we drop reasoning — don't use `--reasoning-budget 0`,
  it makes the model write thinking as plain text). Then balanced-brace-extracted → `result.json`.
  `maxTokens` (`-n`) is exposed in the panel for text tasks. CLI: `bun run complete <model>
  <prompt> [schema] [image]`.
- `ai/llama-models.ts` — registry of llama GGUF models (qwen3.5-2b/4b/9b, qwen2.5-coder-7b,
  **qwen3-vl-8b** vision) + `llamaModelIds` + `llamaDefaultConfig` (binPath=llama-completion,
  **mtmdBinPath=llama-mtmd-cli**, modelsDir). Vision models declare `mmproj(cfg)` and pin
  `ctxSize: 4096` — without it `-fit` fills VRAM with the KV cache and the mmproj buffer OOMs.
- `server/websocket.ts` — `Bun.serve` WS server (one socket for everything): `generate`
  → PNG, `complete` → llama JSON/text (incl. vision), all through the shared `enqueue` (one
  GPU job at a time). For vision (`complete.image`) and image-edit (`generate.refImages`/
  `initImage`/`maskImage`), those fields accept a server-side path OR a `data:image/…;base64,…`
  URL — `materializeImages` decodes browser data URLs to a temp file (cleaned up after) so edit
  works straight from the browser; `maxPayloadLength` bumped to 64 MB. The `fetch` handler
  also **serves the web panel** (`web/dist`) on `/` with SPA fallback, so one server gives
  both UI + WS at `http://localhost:8787`. Plus timestamped logs + optional clipboard watcher
  + optional Matrix bot. `server/clipboard.ts` — `dyfuzor://…` → generate → `wl-copy`.
- `server/matrix.ts` — Matrix bot (3rd trigger): listens in every joined room, on
  `!dyfuzor <prompt>` generates and posts the image back. `startMatrixBot(opts)`, same
  `enqueue` as WS/clipboard. E2EE via **ephemeral** rust crypto
  (`initRustCrypto({ useIndexedDB:false })` — no IndexedDB needed headless). Ephemeral
  keys ⇒ **fresh password login each start** (new device; reusing one → `400 one time key
  already exists` OTK collision), then prune our own past `dyfuzor-bot` devices.
  matrix-js-sdk is **dynamically imported** so `import "dyfuzor"` stays light. Trigger is
  a swappable `match(body)=>prompt|null`. Its very chatty internal logging (sync, rust-crypto)
  is silenced via a `quietLogger` passed to `createClient` (errors kept) — only our
  ready/match/done/error lines show.
- `server/openai.ts` — **OpenAI Chat Completions compat**: `POST /v1/chat/completions` +
  `GET /v1/models` (HTTP routes in the Bun `fetch`). **Streaming** (`stream:true` → SSE): real
  token-by-token for plain content (llama, via `onToken` + a live `<think>`/marker filter),
  buffered-then-chunked for tool-calls and `browser`. `messages` flattened to a
  prompt (system→`-sys`), `response_format`/`tools` → a JSON-schema constraint, reply reshaped
  to OpenAI form. **Tool calling** for every model incl. `browser` (it's just a schema): forced
  (`tool_choice:{function}`) / required → grammar-constrained; auto → tool specs in the prompt,
  best-effort parse. `runComplete()` in websocket.ts routes browser↔llama; HTTP-client disconnect
  (`req.signal`) aborts the job.
- `server/browser-agent.ts` — `BrowserAgentHub`: bridges the **`browser`** complete-model to a
  Tampermonkey userscript on the **`/tm-agent`** WS. One agent, one request at a time. The link
  is flaky, so liveness = the script's ~1 s heartbeat: pings stop (> `STALE_MS`=3.5 s) ⇒ agent
  declared dead, in-flight request fails — no retries/timeouts; while pinging we wait (minutes ok).
  `complete` rejects if no agent / busy. Browser requests run **outside `enqueue`** (not GPU, can
  overlap generations). Wire: TM→`{hello,name?}`/`{keepalive,isWorking}`/`{result,requestId,text}`/
  `{error,requestId,message}`; server→`{prompt,requestId,prompt,schema}`/`{cancel,requestId}`.
  The reply text runs through `extractJson` when a schema was sent.
- `server/queue.ts` — shared serialization (one GPU job at a time).
  `server/log.ts` — tiny timestamped logger.
- `web/` — **personal control panel** (Vite + React single-page, served by the Bun server on
  `/`). Two tabs (`App.tsx` shell): **Tools** (`Panel.tsx`) and **Scene** (`Scene.tsx`).
  - **Tools**: 3 selects (**task** generate/edit/vision/complete · **model** · **size**),
    prompt + optional JSON-schema + max-length, a drop/paste/click image zone, **Run** → image
    (download) or JSON.
  - **Scene**: the Excalidraw → Ideogram editor (the same scene→prompt mapper + `template.ts`
    loading the root `template.excalidraw`); ideogram model, **Generuj** (over WS) or **Copy
    Ideogram JSON**. Output size = the **frame's raw size** snapped to ×16, clamped [16, 2048]
    (no rescaling/presets — resize the frame to set it). `scene-to-prompt.ts` imports the real
    `ai/ideogram.ts` builders.
  Imports protocol/ideogram types **type-only** (no arktype in the bundle); image inputs go out
  as base64 data URLs. Dev: `bun run web:dev` (HMR, WS→:8787); prod: `bun run web:build` + serve.
  (The **public** copy-only Excalidraw toy is the separate `dyfuzor-web` repo — this Scene tab
  is the local full version with GPU generate.)
- The **public** Excalidraw → Ideogram-JSON toy was extracted to its own standalone repo
  `~/Projects/inkubator/dyfuzor-web` (online-only, GitHub Pages; committed `34f6ff7`). Separate
  from this panel and done — leave it alone.

## Models (on NVMe `/home/kr/Models/`, ~12× faster cold load than the old `/hdd`)

- `flux2-klein-4b/flux-2-klein-4b-Q8_0.gguf` + `…/vae/diffusion_pytorch_model.safetensors`
- `ideogram4/ideogram4-{Q8_0,Q4_0}.gguf` + `ideogram4_uncond-{Q8_0,Q4_0}.gguf`
- `flux-kontext/` — `flux1-kontext-dev-Q4_K_M.gguf` + `t5xxl_fp8_e4m3fn.safetensors` +
  `clip_l.safetensors` + `ae.safetensors` (image-edit model; rescued/downloaded 2026-06-12)
- `qwen-image/` — Qwen-Image-Edit-2511 Q4 + Qwen2.5-VL-7B + mmproj + vae (~19 GB, **unused**:
  too big for the 3060 — see Gotchas; safe to delete)
- `qwen3-vl/Qwen3-4B-Q5_K_M.gguf` (klein encoder) + `qwen3-vl/Qwen3-VL-8B-Instruct-Q5_K_M.gguf` (ideogram encoder)
  — identify by exact byte size if names drift: Qwen3-4B = 2889514272, Qwen3-VL-8B = 5851114336.
  Models: `klein-4b` (text prompt), `ideogram4-q4` (~2min @1024), `ideogram4-q8` (~3:47, sharper).

## Run

```sh
bun install
bun run web:build    # build the control panel → web/dist (serve it on /)
bun run serve        # WS + web panel on http://localhost:8787 + Matrix bot
                     #   DYFUZOR_MATRIX=0 to disable the bot
bun run serve -vv    # + dump every full incoming request (base64 redacted)
bun run web:dev      # panel with HMR (talks to the WS on :8787 — run serve too)
bun run bot          # Matrix bot only (standalone)
bun run complete qwen3.5-4b "the capital of Poland" '{"type":"object",...}'  # llama.cpp CLI
bun run typecheck && bun run format:check
bun run example      # examples/spaceflow.ts (ideogram4-q4)
```

Matrix creds: `matrix-credentials.json` at repo root (gitignored; keys
`homeserver`/`user_id` + **`password`** (preferred, enables fresh-login E2EE) and/or
`access_token`/`device_id`) — or `MATRIX_*` env vars / `MATRIX_CREDENTIALS=<path>`.
Bot account `@blondai:matrix.narogu.net`. With a `password` the bot logs in fresh each
start (new ephemeral device); with only `access_token` it reuses the device (works
without E2EE or with a persistent store, but ephemeral E2EE will hit the OTK collision).
Auto-starts with `serve` only when creds resolve, else logs and skips.

## Excalidraw scene mapping (now in the `dyfuzor-web` repo)

The scene→Ideogram mapper (`scene-to-prompt.ts`), the template, and the conventions below
moved to the standalone `dyfuzor-web` repo. Kept here as the contract dyfuzor's `Prompt`
schema must stay compatible with (the `template*.excalidraw` files still live here as the
canonical templates):

- Panel fields classified by `link` (box or free text): `dyfuzor:title`→high_level,
  `dyfuzor:aesthetics|lighting|medium|art_style|photo`→style, `dyfuzor:bg`→background.
- `dyfuzor:palette` box → `style.color_palette` (fill colors of rects inside, ≤16).
- `dyfuzor:scene` locked rect = 0..1000 frame; aspect ratio → output W×H (×16; S/M/L presets
  = longest side 512 / ~1 MP / 2048).
- Inside the frame: rect+bound-text → `obj`; free text → `text` split on `::`. Element
  stroke/fill (minus white/black/transparent) → per-element `color_palette` (≤5).
- Read `originalText` not `text` (Excalidraw inserts wrap `\n`s); descriptions run through
  `oneLine()`. `style_description` is all-or-nothing (aesthetics+lighting+medium + art_style|photo).
- biome respects `.gitignore` (`vcs.useIgnoreFile`).

## Open / next

- **Personal web control panel**: ✅ v1 done (`web/`, served on `/` by the Bun server) —
  generate/edit/vision/complete over WS, drop/paste/upload image, download result. Tested:
  SPA serves on `/` + WS works on the same port. Possible next: per-model size/steps controls,
  aspect-ratio for generate (currently square presets), batch, live `verbose` log stream in UI,
  prompt history.
- **Excalidraw frontend**: ✅ extracted to `~/Projects/inkubator/dyfuzor-web` (own git repo,
  committed `34f6ff7`, GH Pages workflow ready — push + enable Pages to publish). Template
  layout, palette, `::` separator all wired there. `dyfuzor:bg` box still optional in the template.
- **Push to GitHub**: `git init` ✅ done (`a1f304e`); remote push still open. NOTE before
  pushing: `matrix-credentials.json` is gitignored — keep it that way.
- **Matrix bot**: ✅ basic v1 done (`!dyfuzor` → image, ephemeral E2EE, auto-arms with
  serve). Not yet live-tested end-to-end (smoke test was interrupted). Possible next:
  encrypted attachments (image bytes are currently plain mxc), per-room allowlist,
  device cleanup if churn becomes annoying, `!dyfuzor` model/size variants.
- **Image edit**: ✅ done via `flux-kontext` (FLUX.1-Kontext-dev), works over WS with base64
  ref images. Surfacing it in the personal panel = part of the panel build above.
  **Qwen-Image-Edit-2511** (~19 GB) was deleted — didn't fit the 12 GB 3060 (see Gotchas).
- Delete the bogus `ideogram-schema.json` in the sd.cpp repo root (wrong source;
  `src/schema/ideogram.ts` replaces it).

## Gotchas

- arktype results: check `out instanceof ArkErrors` (extends Array, not Error).
- GPU contention: the user's `engine-candle` (szczupak) often holds ~9.5 GB VRAM;
  ideogram then OOMs. Ideogram needs `--max-vram 8 --stream-layers` (baked into the
  registry defaults) to fit the RTX 3060.
- `sd-cli` driver runpath is baked in (no `LD_LIBRARY_PATH` needed).
- **Qwen-Image-Edit-2511 Q4 (20B) won't run on the 12 GB 3060**: diffusion is 12.6 GB and
  must offload to GPU all-at-once (OOM at sampling); adding `--max-vram`/`--stream-layers` to
  chunk it instead **crashes the qwen2.5-vl conditioner** (`ggml fatal error`) — the two are
  mutually exclusive in this build. FLUX.1-Kontext-dev Q4 (12B, 6.9 GB diffusion) fits and
  loads at once, so it's the edit model we use. (Plasma/KDE was also leaking ~2 GB VRAM;
  restarting it freed it → ~11 GB free.)
- FLUX.1 ae VAE is gated on `black-forest-labs/FLUX.1-dev` but **ungated on FLUX.1-schnell**
  (same file) — grab it there. GGUF re-uploads (QuantStack, etc.) are ungated too.
