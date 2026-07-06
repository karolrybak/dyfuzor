import type { ImageMode, ModelId } from "./types.ts"

/** Locations the library needs. Override per call via `GenerateOptions.config`. */
export interface DyfuzorConfig {
	/** Path to the `sd-cli` binary (CUDA build, driver runpath baked in). */
	binPath: string
	/** Root dir holding the per-model folders (e.g. `flux2-klein-4b/`, `ideogram4/`, `wai-anima/`). */
	modelsDir: string
	/**
	 * Where every generated image is archived (PNG + a `<stem>.json` sidecar of the options used).
	 * Empty string disables archiving. Env override: `DYFUZOR_ARCHIVE_DIR`.
	 */
	archiveDir: string
	/**
	 * Directory containing ESRGAN GGUF model files for `sd-cli -M upscale`.
	 * Empty string disables the upscale task. Env override: `DYFUZOR_ESRGAN_DIR`.
	 */
	upscalerDir: string
}

export const defaultConfig: DyfuzorConfig = {
	binPath: "/home/kr/Projects/laboratorium/stable-diffusion.cpp/result/bin/sd-cli",
	modelsDir: "/home/kr/Models",
	archiveDir: process.env["DYFUZOR_ARCHIVE_DIR"] ?? "/home/kr/Pictures/Generated",
	upscalerDir: process.env["DYFUZOR_ESRGAN_DIR"] ?? "/home/kr/Models/esrgan",
}

export interface ModelFiles {
	diffusionModel: string
	/** Unconditional transformer — Ideogram only. */
	uncondDiffusionModel?: string
	vae: string
	/** Qwen/FLUX.2-style single text encoder (`--llm`). klein/ideogram use this. */
	llm?: string
	/** Vision tower (mmproj) for the `--llm` encoder (`--llm_vision`) — Boogu edit needs it to see the ref image. */
	llmVision?: string
	/** FLUX.1-style CLIP-L text encoder (`--clip_l`). Used by flux-kontext. */
	clipL?: string
	/** FLUX.1-style T5-XXL text encoder (`--t5xxl`). Used by flux-kontext. */
	t5xxl?: string
}

export interface ModelDefaults {
	steps: number
	cfgScale?: number
	/** Distilled guidance scale for FLUX models (`--guidance`). */
	guidance?: number
	/** VRAM budget (GiB) for graph-cut segmented execution. */
	maxVram?: number
	streamLayers?: boolean
	diffusionFlashAttn: boolean
	offloadToCpu: boolean
	/**
	 * Quantize weights to this type at load (`--type`, e.g. `q8_0`). Lets an fp8/bf16 safetensors
	 * checkpoint run at a smaller footprint than its native f16 dequant. Omit to keep the file's own type.
	 */
	diffusionType?: string
	/** Decode the VAE in tiles (`--vae-tiling`) to avoid decode-time OOM on large outputs. */
	vaeTiling?: boolean
}

export interface ModelDef {
	id: ModelId
	/** Image-input modes this model serves (txt2img / ref-edit / img2img) — may be several. */
	modes: readonly ImageMode[]
	/** `text` models take a plain string; `json` models take an Ideogram object. */
	promptKind: "text" | "json"
	description: string
	resolveFiles: (cfg: DyfuzorConfig) => ModelFiles
	/** Directory holding this model's LoRA files (`<model>/lora/`) — sd.cpp `--lora-model-dir`. */
	resolveLoraDir: (cfg: DyfuzorConfig) => string
	/** Civitai `baseModel` family this checkpoint accepts, e.g. `Flux.1 D` (for compatibility hints). */
	baseModel?: string
	defaults: ModelDefaults
}

/** The klein and ideogram models share the FLUX.2 autoencoder downloaded for klein. */
function flux2Vae(cfg: DyfuzorConfig): string {
	return `${cfg.modelsDir}/flux2-klein-4b/vae/diffusion_pytorch_model.safetensors`
}

/** Krea2 uses the Wan2.1 video VAE — reuse the copy pulled in for the wan2.2 models. */
function wan21Vae(cfg: DyfuzorConfig): string {
	return `${cfg.modelsDir}/wan2.2/Wan2.1_VAE.safetensors`
}

/**
 * Krea2's text encoder: Qwen3-VL-4B-Instruct (Q4_K_M). The 4B variant is mandatory — the 8B VL has
 * a different hidden dim and yields garbage (same trap as klein-9b's note). A Q8_0 also exists in the
 * folder; Q4_K_M matches the upstream example and is the lighter pick.
 */
function krea2Llm(cfg: DyfuzorConfig): string {
	return `${cfg.modelsDir}/qwen3-vl/Qwen3VL-4B-Instruct-Q4_K_M.gguf`
}

export const models: Record<ModelId, ModelDef> = {
	"klein-4b": {
		id: "klein-4b",
		modes: ["generate"],
		promptKind: "text",
		description: "FLUX.2-klein-4B (Q8) — fast text-to-image, plain text prompt",
		resolveFiles: (cfg) => ({
			diffusionModel: `${cfg.modelsDir}/flux2-klein-4b/flux-2-klein-4b-Q8_0.gguf`,
			vae: flux2Vae(cfg),
			llm: `${cfg.modelsDir}/qwen3-vl/Qwen3-4B-Q5_K_M.gguf`,
		}),
		resolveLoraDir: (cfg) => `${cfg.modelsDir}/flux2-klein-4b/lora`,
		baseModel: "Flux.2 Klein 4B",
		defaults: {
			steps: 4,
			cfgScale: 1.0,
			diffusionFlashAttn: true,
			offloadToCpu: true,
		},
	},
	"klein-4b-base": {
		id: "klein-4b-base",
		modes: ["generate", "edit", "img2img", "inpaint"],
		promptKind: "text",
		description:
			"FLUX.2-klein-4B base (Q8) — non-distilled: better LoRA fidelity, needs ~28 steps + guidance",
		resolveFiles: (cfg) => ({
			diffusionModel: `${cfg.modelsDir}/flux2-klein-4b-base/flux-2-klein-base-4b-Q8_0.gguf`,
			vae: flux2Vae(cfg),
			llm: `${cfg.modelsDir}/qwen3-vl/Qwen3-4B-Q5_K_M.gguf`,
		}),
		resolveLoraDir: (cfg) => `${cfg.modelsDir}/flux2-klein-4b-base/lora`,
		baseModel: "Flux.2 Klein 4B-base",
		// Base is NOT guidance-distilled — use classic CFG (cfg > 1), not the distilled guidance path,
		// and a real step count. Guidance/cfg=1 produce noise on the base weights.
		defaults: {
			steps: 28,
			cfgScale: 3.5,
			diffusionFlashAttn: true,
			offloadToCpu: true,
		},
	},
	"klein-9b": {
		id: "klein-9b",
		modes: ["generate"],
		promptKind: "text",
		description: "FLUX.2-klein-9B (Q4_K_M) — larger klein, sharper detail; slower, tighter VRAM",
		resolveFiles: (cfg) => ({
			diffusionModel: `${cfg.modelsDir}/flux2-klein-9b/flux-2-klein-9b-Q4_K_M.gguf`,
			vae: flux2Vae(cfg),
			// 9B pairs with the larger Qwen3-VL-8B encoder; the 4B's Qwen3-4B has the wrong hidden dim.
			llm: `${cfg.modelsDir}/qwen3-vl/Qwen3-VL-8B-Instruct-Q5_K_M.gguf`,
		}),
		resolveLoraDir: (cfg) => `${cfg.modelsDir}/flux2-klein-9b/lora`,
		baseModel: "Flux.2 Klein 9B",
		defaults: {
			steps: 4,
			cfgScale: 1.0,
			diffusionFlashAttn: true,
			offloadToCpu: true,
		},
	},
	"klein-9b-base": {
		id: "klein-9b-base",
		modes: ["generate", "edit", "img2img", "inpaint"],
		promptKind: "text",
		description:
			"FLUX.2-klein-9B base (Q4_K_M) — highest quality / best LoRA fidelity; classic CFG, ~28 steps",
		resolveFiles: (cfg) => ({
			// Q6_K (~7.3 GB) fits a 12 GB card whole during sampling and stays close to full precision.
			// The base (non-distilled) weights are far more quant-sensitive than the distilled 9B: Q4_K_M
			// produced ghosting/grain, and Q8 (~10 GB) only fits via VRAM segmentation, which corrupts the
			// output — so Q6_K is the sweet spot here.
			diffusionModel: `${cfg.modelsDir}/flux2-klein-9b-base/flux-2-klein-base-9b-Q6_K.gguf`,
			vae: flux2Vae(cfg),
			// Plain (dense, text-only) Qwen3-8B — NOT the VL variant. The base weights are sensitive to the
			// exact conditioning distribution: Qwen3-VL-8B produced ghosting/grain (it's tolerated by the
			// distilled 9B but not here). This matches the official example, which pairs base with qwen_3_8b.
			llm: `${cfg.modelsDir}/qwen3/Qwen_Qwen3-8B-Q4_K_M.gguf`,
		}),
		resolveLoraDir: (cfg) => `${cfg.modelsDir}/flux2-klein-9b-base/lora`,
		baseModel: "Flux.2 Klein 9B-base",
		// Like 4B-base: classic CFG (guidance/cfg=1 give noise on the base weights).
		defaults: {
			steps: 28,
			cfgScale: 3.5,
			diffusionFlashAttn: true,
			offloadToCpu: true,
		},
	},
	"ideogram4-q8": {
		id: "ideogram4-q8",
		modes: ["generate"],
		promptKind: "json",
		description: "Ideogram-4 (Q8) — high quality, JSON prompt; slow",
		resolveFiles: (cfg) => ({
			diffusionModel: `${cfg.modelsDir}/ideogram4/ideogram4-Q8_0.gguf`,
			uncondDiffusionModel: `${cfg.modelsDir}/ideogram4/ideogram4_uncond-Q8_0.gguf`,
			vae: flux2Vae(cfg),
			llm: `${cfg.modelsDir}/qwen3-vl/Qwen3-VL-8B-Instruct-Q5_K_M.gguf`,
		}),
		resolveLoraDir: (cfg) => `${cfg.modelsDir}/ideogram4/lora`,
		defaults: {
			steps: 20,
			maxVram: 8,
			streamLayers: true,
			diffusionFlashAttn: true,
			offloadToCpu: true,
			vaeTiling: true,
		},
	},
	"ideogram4-q4": {
		id: "ideogram4-q4",
		modes: ["generate"],
		promptKind: "json",
		description: "Ideogram-4 (Q4) — ~2× faster than Q8, slightly softer detail",
		resolveFiles: (cfg) => ({
			diffusionModel: `${cfg.modelsDir}/ideogram4/ideogram4-Q4_0.gguf`,
			uncondDiffusionModel: `${cfg.modelsDir}/ideogram4/ideogram4_uncond-Q4_0.gguf`,
			vae: flux2Vae(cfg),
			llm: `${cfg.modelsDir}/qwen3-vl/Qwen3-VL-8B-Instruct-Q5_K_M.gguf`,
		}),
		resolveLoraDir: (cfg) => `${cfg.modelsDir}/ideogram4/lora`,
		defaults: {
			steps: 12,
			maxVram: 8,
			streamLayers: true,
			diffusionFlashAttn: true,
			offloadToCpu: true,
			vaeTiling: true,
		},
	},
	"flux-kontext": {
		id: "flux-kontext",
		modes: ["edit"],
		promptKind: "text",
		description:
			"FLUX.1-Kontext-dev (Q4) — image edit: reference image + text prompt → edited image",
		resolveFiles: (cfg) => ({
			diffusionModel: `${cfg.modelsDir}/flux-kontext/flux1-kontext-dev-Q4_K_M.gguf`,
			vae: `${cfg.modelsDir}/flux-kontext/ae.safetensors`,
			clipL: `${cfg.modelsDir}/flux-kontext/clip_l.safetensors`,
			t5xxl: `${cfg.modelsDir}/flux-kontext/t5xxl_fp8_e4m3fn.safetensors`,
		}),
		resolveLoraDir: (cfg) => `${cfg.modelsDir}/flux-kontext/lora`,
		baseModel: "Flux.1 D",
		defaults: {
			steps: 20,
			cfgScale: 1.0,
			guidance: 2.5,
			diffusionFlashAttn: true,
			offloadToCpu: true,
		},
	},
	"wai-anima": {
		id: "wai-anima",
		modes: ["generate"],
		promptKind: "text",
		description:
			"WAI-Anima (Anima arch) — anime text-to-image; Qwen3-0.6B encoder + Qwen-Image VAE",
		resolveFiles: (cfg) => ({
			diffusionModel: `${cfg.modelsDir}/wai-anima/waiANIMA_pw3.safetensors`,
			llm: `${cfg.modelsDir}/wai-anima/qwen_3_06b_base.safetensors`,
			vae: `${cfg.modelsDir}/wai-anima/qwen_image_vae.safetensors`,
		}),
		resolveLoraDir: (cfg) => `${cfg.modelsDir}/wai-anima/lora`,
		defaults: {
			steps: 20,
			cfgScale: 5.0,
			diffusionFlashAttn: false,
			offloadToCpu: true,
			vaeTiling: true,
		},
	},
	"krea2-raw": {
		id: "krea2-raw",
		modes: ["generate"],
		promptKind: "text",
		description:
			"Krea-2 Raw (Q5_K_M) — Krea2 DiT + Wan2.1 VAE + Qwen3-VL-4B encoder; non-distilled, plain text prompt",
		resolveFiles: (cfg) => ({
			diffusionModel: `${cfg.modelsDir}/krea2/krea2_raw-Q5_K_M.gguf`,
			vae: wan21Vae(cfg),
			llm: krea2Llm(cfg),
		}),
		resolveLoraDir: (cfg) => `${cfg.modelsDir}/krea2/lora`,
		// Raw is the non-distilled checkpoint: real step count + classic CFG (no guidance distillation).
		// Tentative — tune once the first generations come back.
		defaults: {
			steps: 28,
			cfgScale: 4.0,
			diffusionFlashAttn: true,
			offloadToCpu: true,
			vaeTiling: true,
		},
	},
	"krea2-turbo": {
		id: "krea2-turbo",
		modes: ["generate"],
		promptKind: "text",
		description:
			"Krea-2 Turbo (Q5_K_M) — distilled Krea2: few steps, CFG≈1; much faster than Raw, same encoder/VAE",
		resolveFiles: (cfg) => ({
			diffusionModel: `${cfg.modelsDir}/krea2/krea2_turbo-Q5_K_M.gguf`,
			vae: wan21Vae(cfg),
			llm: krea2Llm(cfg),
		}),
		resolveLoraDir: (cfg) => `${cfg.modelsDir}/krea2/lora`,
		// Distilled: low step count, no real CFG (cfg=1). Tentative step count — bump if undercooked.
		defaults: {
			steps: 8,
			cfgScale: 1.0,
			diffusionFlashAttn: true,
			offloadToCpu: true,
			vaeTiling: true,
		},
	},
	"boogu-edit": {
		id: "boogu-edit",
		modes: ["edit"],
		promptKind: "text",
		description:
			"Boogu Image Edit (bf16→q8_0) — ref image + text → edit; FLUX VAE + Qwen3-VL-8B vision encoder",
		resolveFiles: (cfg) => ({
			// bf16, NOT fp8_scaled: sd.cpp ignores ComfyUI's per-tensor fp8 weight_scale (→ noise).
			// bf16 has plain weights; `--type q8_0` below requantizes cleanly at load to fit the 3060.
			diffusionModel: `${cfg.modelsDir}/boogu-image/boogu_image_edit_bf16.safetensors`,
			// Boogu uses the FLUX VAE — reuse kontext's ae.safetensors.
			vae: `${cfg.modelsDir}/flux-kontext/ae.safetensors`,
			llm: `${cfg.modelsDir}/qwen3-vl/Qwen3-VL-8B-Instruct-Q5_K_M.gguf`,
			// Edit needs the vision tower so the encoder can SEE the reference image (`--llm_vision`).
			llmVision: `${cfg.modelsDir}/qwen3-vl/mmproj-F16.gguf`,
		}),
		resolveLoraDir: (cfg) => `${cfg.modelsDir}/boogu-image/lora`,
		// fp8 dequants to f16 (~20 GB) by default — requantize to q8_0 at load to fit a 12 GB card via offload.
		// Non-distilled edit model: real steps, no CFG (the edit signal rides the VL image conditioning). Tentative.
		defaults: {
			steps: 20,
			cfgScale: 1.0,
			diffusionType: "q8_0",
			// Weights live in RAM (offload), but the sampling graph still OOMs a 12 GB card at edit
			// resolution — bound it with segmented execution, same as ideogram on this hardware.
			maxVram: 8,
			streamLayers: true,
			diffusionFlashAttn: true,
			offloadToCpu: true,
			vaeTiling: true,
		},
	},
}
