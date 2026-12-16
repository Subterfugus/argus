/** Voice pipeline entry point (see types.ts for the contract). */
export { createVoiceService } from "./service.ts";
export type * from "./types.ts";
export { MODEL_SPECS, ModelManager } from "./models.ts";
export { voiceRoster, DEFAULT_VOICE } from "./google.ts";
