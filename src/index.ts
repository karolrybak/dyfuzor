export { generate } from "./ai/generate.ts"
export type { GenerateOptions, GenerateResult } from "./ai/generate.ts"
export { complete } from "./ai/llama.ts"
export type { CompleteOptions, CompleteResult } from "./ai/llama.ts"
export { llamaDefaultConfig, llamaModels } from "./ai/llama-models.ts"
export type { LlamaConfig, LlamaModelDef, LlamaModelId } from "./ai/llama-models.ts"
export { defaultConfig, models } from "./ai/models.ts"
export type { DyfuzorConfig, ModelDef, ModelDefaults, ModelFiles } from "./ai/models.ts"
export type { ImageMode, ModelId } from "./ai/types.ts"
export { deleteLora, ensurePreview, importFromCivitai, listLoras } from "./ai/lora.ts"
export type { ImportResult, LoraEntry, LoraMeta } from "./ai/lora.ts"
export { buildCatalog } from "./ai/catalog.ts"
export { fetchOnThisDay, parseDate, pickEvent } from "./ai/onthisday.ts"
export type { OnThisDayEvent } from "./ai/onthisday.ts"
export { ideogramPrompt, obj, serializeIdeogramPrompt, text } from "./ai/ideogram.ts"
export type {
	BBox,
	ElementOptions,
	HexColor,
	IdeogramComposition,
	IdeogramElement,
	IdeogramPrompt,
	IdeogramPromptInput,
	IdeogramStyle,
	ObjElement,
	TextElement,
} from "./ai/ideogram.ts"
export { ideogram, Prompt } from "./schema/ideogram.ts"
// arktype protocol schemas (each is both a runtime validator and an inferred type).
export {
	ClientRequest,
	CompleteRequest,
	CompletionMessage,
	GenerateRequest,
	ResultMessage,
	ServerMessage,
} from "./schema/websocket.ts"
export type { Catalog, CatalogModel, CatalogTask, TaskId } from "./schema/catalog.ts"
export { startServer } from "./server/websocket.ts"
export type { ServeOptions } from "./server/websocket.ts"
export { startClipboardWatcher } from "./server/clipboard.ts"
export type { ClipboardOptions, ClipboardWatchEvent } from "./server/clipboard.ts"
export { hasMatrixCreds, matchTrigger, startMatrixBot } from "./server/matrix.ts"
export type { MatchFn, MatrixBotEvent, MatrixOptions } from "./server/matrix.ts"
export { enqueue } from "./server/queue.ts"
