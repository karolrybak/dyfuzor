/** Locations for the llama.cpp side. Override per call via `CompleteOptions.config`. */
export interface LlamaConfig {
	/** Path to the `llama-completion` binary (text-only one-shot). */
	binPath: string
	/** Path to the `llama-mtmd-cli` binary (multimodal: image + text). */
	mtmdBinPath: string
	/** Root dir holding the model folders (`qwen3.5/`, `qwen2.5/`, `qwen3-vl/`). */
	modelsDir: string
}

export const llamaDefaultConfig: LlamaConfig = {
	binPath: "/home/kr/Projects/laboratorium/llama.cpp/result/bin/llama-completion",
	mtmdBinPath: "/home/kr/Projects/laboratorium/llama.cpp/result/bin/llama-mtmd-cli",
	modelsDir: "/home/kr/Models",
}

export const llamaModelIds = [
	"qwen3.5-2b",
	"qwen3.5-4b",
	"qwen3.5-9b",
	"qwen2.5-coder-7b",
	"gemma4-12b",
	"qwen3-vl-8b",
] as const
export type LlamaModelId = (typeof llamaModelIds)[number]

export interface LlamaModelDefaults {
	temperature: number
	/** `-n` token budget. */
	maxTokens: number
	/** `-ngl` layers on GPU (99 ≈ all). */
	gpuLayers: number
	/** `-c` context size; omit for the model default. Vision models pin this to fit VRAM. */
	ctxSize?: number
	/** Enable flash attention (`-fa on`) — shrinks the attention buffer, fits more context. */
	flashAttn?: boolean
	/** Quantise the KV cache (`-ctk`/`-ctv`, e.g. `q8_0`) — halves KV memory for long context. */
	kvQuant?: string
}

export interface LlamaModelDef {
	id: LlamaModelId
	description: string
	resolveFile: (cfg: LlamaConfig) => string
	/** Vision models: resolves the multimodal projector (mmproj) GGUF; enables image input. */
	mmproj?: (cfg: LlamaConfig) => string
	/** Force `--jinja` — the model ships a custom chat template the C++ parser can't apply (Gemma). */
	needsJinja?: boolean
	defaults: LlamaModelDefaults
}

const baseDefaults: LlamaModelDefaults = { temperature: 0.7, maxTokens: 1024, gpuLayers: 99 }

export const llamaModels: Record<LlamaModelId, LlamaModelDef> = {
	"qwen3.5-2b": {
		id: "qwen3.5-2b",
		description: "Qwen3.5-2B (Q5) — fastest, light structured-output tasks",
		resolveFile: (cfg) => `${cfg.modelsDir}/qwen3.5/Qwen3.5-2B-Q5_K_M.gguf`,
		defaults: baseDefaults,
	},
	"qwen3.5-4b": {
		id: "qwen3.5-4b",
		description: "Qwen3.5-4B (Q4) — balanced default",
		resolveFile: (cfg) => `${cfg.modelsDir}/qwen3.5/Qwen3.5-4B-Q4_K_M.gguf`,
		defaults: baseDefaults,
	},
	"qwen3.5-9b": {
		id: "qwen3.5-9b",
		description: "Qwen3.5-9B (Q5) — strongest, slower",
		resolveFile: (cfg) => `${cfg.modelsDir}/qwen3.5/Qwen3.5-9B-Q5_K_M.gguf`,
		defaults: baseDefaults,
	},
	"qwen2.5-coder-7b": {
		id: "qwen2.5-coder-7b",
		description: "Qwen2.5-Coder-7B (Q5) — code / strict JSON",
		resolveFile: (cfg) => `${cfg.modelsDir}/qwen2.5/qwen2.5-coder-7b-instruct-q5_k_m.gguf`,
		defaults: baseDefaults,
	},
	"gemma4-12b": {
		id: "gemma4-12b",
		description:
			"Gemma-4-12B-it (Q4, uncensored) — strong general chat; emits a thought channel (--jinja)",
		resolveFile: (cfg) =>
			`${cfg.modelsDir}/gemma4/gemma-4-12B-it-qat-q4_0-uncensored-heretic-Q4_0.gguf`,
		needsJinja: true,
		// Agent clients (Copilot, etc.) send 5k+ token system prompts, so give a roomy context.
		// 32k + flash-attn + q8 KV peaks at ~9.8 GB on a 12 GB card — fits with headroom.
		defaults: { ...baseDefaults, ctxSize: 32768, flashAttn: true, kvQuant: "q8_0" },
	},
	"qwen3-vl-8b": {
		id: "qwen3-vl-8b",
		description: "Qwen3-VL-8B-Instruct (Q5) — vision: image + text → JSON (needs mmproj)",
		resolveFile: (cfg) => `${cfg.modelsDir}/qwen3-vl/Qwen3-VL-8B-Instruct-Q5_K_M.gguf`,
		mmproj: (cfg) => `${cfg.modelsDir}/qwen3-vl/mmproj-F16.gguf`,
		// Pin context so `-fit` doesn't eat all VRAM on the KV cache and OOM the mmproj buffer.
		defaults: { ...baseDefaults, ctxSize: 4096 },
	},
}
