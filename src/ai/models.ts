import type { ImageMode, ModelId } from "./types.ts"

/** Locations the library needs. Override per call via `GenerateOptions.config`. */
export interface DyfuzorConfig {
	/** Path to the `sd-cli` binary (CUDA build, driver runpath baked in). */
	binPath: string
	/** Root dir holding the per-model folders (e.g. `flux2-klein-4b/`, `ideogram4/`, `wai-anima/`). */
	modelsDir: string
}

export const defaultConfig: DyfuzorConfig = {
	binPath: "/home/kr/Projects/laboratorium/stable-diffusion.cpp/result/bin/sd-cli",
	modelsDir: "/home/kr/Models",
}

export interface ModelFiles {
	diffusionModel: string
	/** Unconditional transformer — Ideogram only. */
	uncondDiffusionModel?: string
	vae: string
	/** Qwen/FLUX.2-style single text encoder (`--llm`). klein/ideogram use this. */
	llm?: string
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
			// Q4_K_M (~5.9 GB) fits a 12 GB card whole; the Q8 (~10 GB) only fits via VRAM segmentation,
			// which corrupts this model's output — so the base 9B uses Q4 here.
			diffusionModel: `${cfg.modelsDir}/flux2-klein-9b-base/flux-2-klein-base-9b-Q4_K_M.gguf`,
			vae: flux2Vae(cfg),
			llm: `${cfg.modelsDir}/qwen3-vl/Qwen3-VL-8B-Instruct-Q5_K_M.gguf`,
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
		},
	},
}
