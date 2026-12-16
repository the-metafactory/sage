export const SUBSTRATE_NAMES = ["pi", "claude", "codex", "antigravity"] as const;
export type SubstrateName = (typeof SUBSTRATE_NAMES)[number];
