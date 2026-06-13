# Models & binaries layout

dyfuzor doesn't ship or download any weights — it shells out to local
**stable-diffusion.cpp** (`sd-cli`) and **llama.cpp** binaries and reads model
files from a single root directory. The exact paths are baked into two registries
as defaults:

- image models / `sd-cli` → `src/ai/models.ts` (`defaultConfig`, `models`)
- text & vision models / `llama.cpp` → `src/ai/llama-models.ts` (`llamaDefaultConfig`, `llamaModels`)

Everything below is **what those registries currently expect**. To run on another
machine, either put the files at these paths or change the defaults — override per
call via `config: { binPath, modelsDir }` (and `LlamaConfig`), or just edit the two
registry files.

## Binaries (default paths)

```
sd-cli            /home/kr/Projects/laboratorium/stable-diffusion.cpp/result/bin/sd-cli
llama-completion  /home/kr/Projects/laboratorium/llama.cpp/result/bin/llama-completion   (text)
llama-mtmd-cli    /home/kr/Projects/laboratorium/llama.cpp/result/bin/llama-mtmd-cli      (vision)
```

Build them from upstream (CUDA). `llama.cpp`'s `llama-completion` is the one-shot
completion binary; `llama-mtmd-cli` is the multimodal one used by vision models.

## Models root

Default: **`/home/kr/Models`** (`modelsDir`). Every path below is relative to it.
Files are GGUF quants / safetensors from Hugging Face (klein, qwen, gemma, …) or
Civitai (wai-anima). Download only the models you intend to use — but note the
**shared files** below.

### Shared files (needed by several models)

- `flux2-klein-4b/vae/diffusion_pytorch_model.safetensors` — the FLUX.2 autoencoder,
  used by **all klein + ideogram models** (you need it even if you only run klein-9b).
- `qwen3-vl/Qwen3-4B-Q5_K_M.gguf` — text encoder for `klein-4b` / `klein-4b-base`.
- `qwen3-vl/Qwen3-VL-8B-Instruct-Q5_K_M.gguf` — text encoder for `klein-9b` /
  `klein-9b-base` / `ideogram4-*`, **and** the `qwen3-vl-8b` vision model itself.

## Image models (`sd-cli`)

Each block is one `model` id; files are relative to the models root.

```
klein-4b              [generate]
  flux2-klein-4b/flux-2-klein-4b-Q8_0.gguf
  flux2-klein-4b/vae/diffusion_pytorch_model.safetensors        (shared)
  qwen3-vl/Qwen3-4B-Q5_K_M.gguf                                 (shared)

klein-4b-base         [generate · edit · img2img · inpaint]
  flux2-klein-4b-base/flux-2-klein-base-4b-Q8_0.gguf
  flux2-klein-4b/vae/diffusion_pytorch_model.safetensors        (shared)
  qwen3-vl/Qwen3-4B-Q5_K_M.gguf                                 (shared)

klein-9b              [generate]
  flux2-klein-9b/flux-2-klein-9b-Q4_K_M.gguf
  flux2-klein-4b/vae/diffusion_pytorch_model.safetensors        (shared)
  qwen3-vl/Qwen3-VL-8B-Instruct-Q5_K_M.gguf                     (shared)

klein-9b-base         [generate · edit · img2img · inpaint]
  flux2-klein-9b-base/flux-2-klein-base-9b-Q4_K_M.gguf
  flux2-klein-4b/vae/diffusion_pytorch_model.safetensors        (shared)
  qwen3-vl/Qwen3-VL-8B-Instruct-Q5_K_M.gguf                     (shared)

ideogram4-q8          [generate]
  ideogram4/ideogram4-Q8_0.gguf
  ideogram4/ideogram4_uncond-Q8_0.gguf
  flux2-klein-4b/vae/diffusion_pytorch_model.safetensors        (shared)
  qwen3-vl/Qwen3-VL-8B-Instruct-Q5_K_M.gguf                     (shared)

ideogram4-q4          [generate]
  ideogram4/ideogram4-Q4_0.gguf
  ideogram4/ideogram4_uncond-Q4_0.gguf
  flux2-klein-4b/vae/diffusion_pytorch_model.safetensors        (shared)
  qwen3-vl/Qwen3-VL-8B-Instruct-Q5_K_M.gguf                     (shared)

flux-kontext          [edit]
  flux-kontext/flux1-kontext-dev-Q4_K_M.gguf
  flux-kontext/ae.safetensors                                   (ungated on FLUX.1-schnell)
  flux-kontext/clip_l.safetensors
  flux-kontext/t5xxl_fp8_e4m3fn.safetensors

wai-anima             [generate]   (component model)
  wai-anima/waiANIMA_pw3.safetensors
  wai-anima/qwen_3_06b_base.safetensors
  wai-anima/qwen_image_vae.safetensors
```

## Text & vision models (`llama.cpp`)

```
qwen3.5-2b         qwen3.5/Qwen3.5-2B-Q5_K_M.gguf
qwen3.5-4b         qwen3.5/Qwen3.5-4B-Q4_K_M.gguf
qwen3.5-9b         qwen3.5/Qwen3.5-9B-Q5_K_M.gguf
qwen2.5-coder-7b   qwen2.5/qwen2.5-coder-7b-instruct-q5_k_m.gguf
gemma4-12b         gemma4/gemma-4-12B-it-qat-q4_0-uncensored-heretic-Q4_0.gguf
qwen3-vl-8b        qwen3-vl/Qwen3-VL-8B-Instruct-Q5_K_M.gguf
                   qwen3-vl/mmproj-F16.gguf                      (vision projector)
```

`browser` is not a file — it's proxied to a connected Tampermonkey agent.

## LoRAs

Each image model reads `<model-folder>/lora/` (e.g. `flux2-klein-4b-base/lora/`),
created automatically on first import. Import from Civitai via the panel or
`POST /loras/import` / `bun run src/ai/lora.ts import <model> <url>`. Downloads need
a Civitai API key in `civitai_api_key.txt` (gitignored), `CIVITAI_TOKEN`, or the
panel's token field. Each LoRA stores its weight file plus a `<name>.json` metadata
sidecar and a cached `<name>.preview.*` thumbnail. LoRAs must match the model's
base architecture (FLUX.2 klein, FLUX.1 kontext, Anima, …).

## Full tree (with shared files)

```
<modelsDir>/
├── flux2-klein-4b/        flux-2-klein-4b-Q8_0.gguf · vae/diffusion_pytorch_model.safetensors · lora/
├── flux2-klein-4b-base/   flux-2-klein-base-4b-Q8_0.gguf · lora/
├── flux2-klein-9b/        flux-2-klein-9b-Q4_K_M.gguf · lora/
├── flux2-klein-9b-base/   flux-2-klein-base-9b-Q4_K_M.gguf · lora/
├── ideogram4/             ideogram4-{Q8_0,Q4_0}.gguf · ideogram4_uncond-{Q8_0,Q4_0}.gguf · lora/
├── flux-kontext/          flux1-kontext-dev-Q4_K_M.gguf · ae.safetensors · clip_l.safetensors · t5xxl_fp8_e4m3fn.safetensors · lora/
├── wai-anima/             waiANIMA_pw3.safetensors · qwen_3_06b_base.safetensors · qwen_image_vae.safetensors · lora/
├── qwen3-vl/              Qwen3-4B-Q5_K_M.gguf · Qwen3-VL-8B-Instruct-Q5_K_M.gguf · mmproj-F16.gguf
├── qwen3.5/               Qwen3.5-{2B,4B,9B}-*.gguf
├── qwen2.5/               qwen2.5-coder-7b-instruct-q5_k_m.gguf
└── gemma4/                gemma-4-12B-it-qat-q4_0-uncensored-heretic-Q4_0.gguf
```
