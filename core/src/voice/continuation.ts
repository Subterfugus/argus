/** Only keep the next few minutes of an interrupted reply. No PCM or conversation history. */
export const RESUME_CHARS = 4096;

export interface SpokenSpan {
  text: string;
  startMs: number;
  endMs: number;
}

/**
 * The installed voices don't return word alignments. Estimate the current word from the duration
 * and length of the spoken words. For a sentence still arriving, the end of its PCM so far is only
 * a lower bound. Use a conservative reading rate until its full duration is known.
 */
function unplayed(span: SpokenSpan, position: number, streaming: boolean, speed: number): string {
  if (position <= span.startMs) return span.text;
  if (!streaming && position >= span.endMs) return "";
  const words = Array.from(span.text.matchAll(/\S+/gu));
  if (!words.length) return "";
  const weights = words.map(([s]) => 3 + Math.min(s.length, 12) + (/[.,;:!?]$/.test(s) ? 3 : 0));
  const total = weights.reduce((a, b) => a + b, 0);
  const duration = Math.max(span.endMs - span.startMs, streaming ? total * 49 / speed : 0);
  const heard = total * Math.max(0, position - span.startMs - 60) / duration;
  let i = 0, sum = 0;
  while (i + 1 < words.length && sum + weights[i] <= heard) sum += weights[i++];
  // Allow a short lead-in from the nearest clause, never replay a whole long sentence.
  for (let j = i; j > 0 && i - j <= 3; j--) {
    if (/[.,;:!?—]["'”’)]*$/.test(words[j - 1][0]) || /^(and|but|then|because|while|so)$/i.test(words[j][0])) {
      i = j;
      break;
    }
  }
  return span.text.slice(words[i].index);
}

/** Already sent but not heard, then synthesis in progress, queued chunks and undecided text.
 * Keep a line boundary between requests so lists and repeated phrases retain their pauses. */
export function resumeRemainder(
  position: number, speed: number, timeline: SpokenSpan[], open: SpokenSpan | null,
  synthesizing: string, queue: string[], pending: string,
): string | null {
  let text = "";
  let full = false;
  const append = (part: string) => {
    if (!part || full) return;
    const left = RESUME_CHARS - text.length - (text ? 1 : 0);
    full = part.length >= left;
    if (part.length > left) part = part.slice(0, left).replace(/\S+$/, "");
    if (part.trim()) text += (text ? "\n" : "") + part.trim();
  };
  for (const span of timeline) {
    if (full) break;
    append(unplayed(span, position, span === open, speed));
  }
  append(synthesizing);
  for (const part of queue) {
    if (full) break;
    append(part);
  }
  append(pending);
  // A substring can otherwise keep the whole backing reply alive.
  return /[\p{L}\p{N}]/u.test(text) ? Buffer.from(text).toString("utf8") : null;
}
