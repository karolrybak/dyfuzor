import type { ModelId } from "./types.ts"

/** Locations the library needs. Override per call via `GenerateOptions.config`. */
export interface DyfuzorConfig {
	/** Path to the `sd-cli` binary (CUDA build, driver runpath baked in). */
	binPath: string
	/** Root dir holding the model folders (`flux2-klein-4b/`, `ideogram4/`, `qwen3-vl/`). */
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
	llm: string
}

export interface ModelDefaults {
	steps: number
	cfgScale?: number
	/** VRAM budget (GiB) for graph-cut segmented execution. */
	maxVram?: number
	streamLayers?: boolean
	diffusionFlashAttn: boolean
	offloadToCpu: boolean
}

export interface ModelDef {
	id: ModelId
	/** `text` models take a plain string; `json` models take an Ideogram object. */
	promptKind: "text" | "json"
	description: string
	resolveFiles: (cfg: DyfuzorConfig) => ModelFiles
	defaults: ModelDefaults
}

/** All three models share the FLUX.2 autoencoder downloaded for klein. */
function flux2Vae(cfg: DyfuzorConfig): string {
	return `${cfg.modelsDir}/flux2-klein-4b/vae/diffusion_pytorch_model.safetensors`
}

export const models: Record<ModelId, ModelDef> = {
	"klein-4b": {
		id: "klein-4b",
		promptKind: "text",
		description: "FLUX.2-klein-4B (Q8) — fast text-to-image, plain text prompt",
		resolveFiles: (cfg) => ({
			diffusionModel: `${cfg.modelsDir}/flux2-klein-4b/flux-2-klein-4b-Q8_0.gguf`,
			vae: flux2Vae(cfg),
			llm: `${cfg.modelsDir}/qwen3-vl/Qwen3-4B-Q5_K_M.gguf`,
		}),
		defaults: {
			steps: 4,
			cfgScale: 1.0,
			diffusionFlashAttn: true,
			offloadToCpu: true,
		},
	},
	"ideogram4-q8": {
		id: "ideogram4-q8",
		promptKind: "json",
		description: "Ideogram-4 (Q8) — high quality, JSON prompt, ~3:47 @ 1024²",
		resolveFiles: (cfg) => ({
			diffusionModel: `${cfg.modelsDir}/ideogram4/ideogram4-Q8_0.gguf`,
			uncondDiffusionModel: `${cfg.modelsDir}/ideogram4/ideogram4_uncond-Q8_0.gguf`,
			vae: flux2Vae(cfg),
			llm: `${cfg.modelsDir}/qwen3-vl/Qwen3-VL-8B-Instruct-Q5_K_M.gguf`,
		}),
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
		promptKind: "json",
		description: "Ideogram-4 (Q4) — ~2× faster than Q8, slightly softer detail",
		resolveFiles: (cfg) => ({
			diffusionModel: `${cfg.modelsDir}/ideogram4/ideogram4-Q4_0.gguf`,
			uncondDiffusionModel: `${cfg.modelsDir}/ideogram4/ideogram4_uncond-Q4_0.gguf`,
			vae: flux2Vae(cfg),
			llm: `${cfg.modelsDir}/qwen3-vl/Qwen3-VL-8B-Instruct-Q5_K_M.gguf`,
		}),
		defaults: {
			steps: 12,
			maxVram: 8,
			streamLayers: true,
			diffusionFlashAttn: true,
			offloadToCpu: true,
		},
	},
}
