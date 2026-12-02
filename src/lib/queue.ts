// Listing queue: a batch of photos -> one item per group -> AI listing -> quick send or full review.
// Pure helpers (no server or browser calls) so both sides and the tests can use them.

/** Title a batch item has until she accepts its listing; the AI is told to identify the item from the photos. */
export const BATCH_TITLE = "New item from photo batch";

export const isBatchTitle = (t: string | null | undefined) => t === BATCH_TITLE;

export type QueueLane = "quick" | "review";

/**
 * Cheap, straightforward items get a quick check and one-tap send; anything pricier, unpriced, flagged by the AI
 * (missing specifics, slow model, unverified price) or marked DONATE gets her full review.
 */
export function laneFor(s: { price: number | null; decision: string; flags?: string[]; confidence?: string }, quickMax: number): QueueLane {
  if (s.decision !== "KEEP" || s.price === null || s.price > quickMax) return "review";
  if ((s.flags ?? []).some((f) => /requires these specifics|faster \(less accurate\) model|no photos/i.test(f))) return "review";
  return "quick";
}
