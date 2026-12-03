/**
 * Two-leg ticket: World outcome + Phoenix hedge (spec 004, US2). Interface and ordering rules only;
 * the World leg stays unavailable until a World API key exists. Pure.
 *
 * Rules: the World leg is signed first, then the hedge. With a wallet that can sign both at once
 * (`signAllTransactions`) there is one prompt, otherwise two in that order. If the World leg fails
 * or is rejected, the hedge is skipped and never sent.
 */

export type LegId = "world" | "hedge";
export const LEG_ORDER: readonly LegId[] = ["world", "hedge"];

export type LegStatus =
  | "unavailable"
  | "ready"
  | "awaiting-signature"
  | "sent"
  | "confirmed"
  | "failed"
  | "rejected"
  | "skipped";

export interface Leg {
  id: LegId;
  status: LegStatus;
  /** Why the leg is unavailable, failed or skipped. */
  reason: string | null;
  signature: string | null;
}

export interface TwoLegTicket {
  world: Leg;
  hedge: Leg;
  signMode: "sign-all" | "sequential";
}

export const WORLD_KEY_MISSING = "needs World API key";

export function createTwoLegTicket(params: {
  worldAvailable: boolean;
  hedgeAvailable: boolean;
  walletSignsAll: boolean;
}): TwoLegTicket {
  const leg = (id: LegId, ok: boolean, reason: string): Leg => ({
    id,
    status: ok ? "ready" : "unavailable",
    reason: ok ? null : reason,
    signature: null,
  });
  return {
    world: leg("world", params.worldAvailable, WORLD_KEY_MISSING),
    hedge: leg("hedge", params.hedgeAvailable, "no hedge order for this idea"),
    signMode: params.walletSignsAll ? "sign-all" : "sequential",
  };
}

/** Both legs can go to the wallet. */
export const canSubmit = (t: TwoLegTicket): boolean =>
  t.world.status === "ready" && t.hedge.status === "ready";

const DONE: readonly LegStatus[] = ["sent", "confirmed"];
const STOPPED: readonly LegStatus[] = ["failed", "rejected", "skipped", "unavailable"];

/** The next leg to send, in the fixed order; null when nothing (more) may be sent. */
export function nextLeg(t: TwoLegTicket): LegId | null {
  if (STOPPED.includes(t.world.status)) return null;
  if (t.world.status === "ready") return "world";
  if (DONE.includes(t.world.status) && t.hedge.status === "ready") return "hedge";
  return null;
}

/** Record a leg's outcome. A World leg that fails or is rejected skips the hedge. */
export function updateLeg(
  t: TwoLegTicket,
  id: LegId,
  status: Exclude<LegStatus, "unavailable" | "skipped" | "ready">,
  detail: { signature?: string; reason?: string } = {},
): TwoLegTicket {
  if (t[id].status === "unavailable" || t[id].status === "skipped") {
    throw new Error(`leg ${id} is ${t[id].status}`);
  }
  // One sign-all prompt may hold both legs; sending the hedge always waits for the World leg.
  const worldDone = DONE.includes(t.world.status);
  const hedgeEarly =
    id === "hedge" &&
    !worldDone &&
    (status !== "awaiting-signature" ||
      t.signMode === "sequential" ||
      t.world.status !== "awaiting-signature");
  if (hedgeEarly && status !== "failed") {
    throw new Error("the hedge is only sent after the World leg");
  }
  const leg: Leg = {
    ...t[id],
    status,
    signature: detail.signature ?? t[id].signature,
    reason: detail.reason ?? null,
  };
  const next = { ...t, [id]: leg };
  if (
    id === "world" &&
    (status === "failed" || status === "rejected") &&
    (next.hedge.status === "ready" || next.hedge.status === "awaiting-signature")
  ) {
    next.hedge = { ...next.hedge, status: "skipped", reason: "World leg did not go through" };
  }
  return next;
}
