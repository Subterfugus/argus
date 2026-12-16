/**
 * Which conversation a quick prompt (the overlay popup, the Home screen) continues. A conversation touched
 * within the window is continued; anything older starts a new one, so an unrelated question doesn't land in
 * (and drag along the whole context of) a thread from hours ago. No imports: core's tests pin this too
 * (core/test/conversation-isolation.test.ts).
 */
export const CONTINUE_WINDOW_MS = 10 * 60 * 1000;

export function continueTarget(id: string | null | undefined, lastActivityAt: number | undefined, now = Date.now(), windowMs = CONTINUE_WINDOW_MS): string | undefined {
  return id && lastActivityAt !== undefined && lastActivityAt > 0 && now - lastActivityAt < windowMs ? id : undefined;
}
