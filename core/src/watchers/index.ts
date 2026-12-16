/**
 * Watchers: the module's public surface, for core.ts and friends.
 */
export { WatcherService, activeWatchers, setActiveWatchers, ingestShippingText, MAX_WATCHERS, MIN_INTERVAL_MS, type CheckReport } from "./service.ts";
export { watcherTools, parseEvery } from "./tools.ts";
export { briefingSection } from "./briefing.ts";
export type { WatcherDeps, WatcherNotice, WatcherView, WatcherHit, WatcherKind, WatcherStatus, WatchOptions } from "./types.ts";
