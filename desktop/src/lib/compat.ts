/** Accessors for the additive protocol fields (all optional on the wire; older cores omit them). */
import type { Settings, SetupStatus } from "@jarvis/protocol";

export type LlmState = NonNullable<SetupStatus["llm"]>;
export const gamingMode = (s: Settings | null | undefined): boolean => !!s?.gamingMode;
export const llmState = (s: SetupStatus | null | undefined): LlmState | undefined => s?.llm;
