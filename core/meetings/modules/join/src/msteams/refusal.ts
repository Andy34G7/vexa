/**
 * Teams refusing the join, and what to do about it (neu-meet patch; the Teams counterpart of googlemeet/refusal.ts).
 *
 * Two different things reach the bot as "the join did not work":
 *   - a HOST DENIAL ("Sorry, but you were denied"): a person said no. Final, typed `denial`, never knocked on again.
 *   - a TRANSIENT FAILURE ("Unable to join", "Connection failed", "Join failed"): Teams or the network failed the
 *     join and no host was asked. Upstream reported these as a denial too, so a flaky refusal ended the meeting's
 *     one chance. The bot knocks again, up to TEAMS_JOIN_MAX_KNOCKS times inside the lobby budget it was given,
 *     and when Teams keeps refusing it fails with a typed `denial` whose message names the refusal (the reason
 *     code at its head), like `google_meet_join_refused`.
 * Copy that is in neither list (selectors.ts) is not read as transient, so an unknown refusal is final: the bot
 * never knocks on what may be a host's denial.
 */
import { Page } from "playwright";
import { log } from "../_host";
import { AdmissionError } from "../shared/admission";
import { teamsHostDenialIndicators, teamsTransientFailureIndicators } from "./selectors";
import { firstVisible } from "./visible";

/** Reason code at the head of every refusal message; join evidence reads it as a platform refusal. */
export const TEAMS_JOIN_REFUSED = "teams_join_refused";

/** Knocks per join, the first included. */
export const TEAMS_JOIN_MAX_KNOCKS = 3;

export type TeamsRefusal = { kind: "denial" | "transient"; evidence: string };

/** The words of a selector, for the log and the failure message: `text="Unable to join"` -> "Unable to join". */
function wordsOf(selector: string): string {
  return /(?:text=|has-text\()"?([^")]+)"?/.exec(selector)?.[1] ?? selector;
}

/** What shows Teams refused this knock, or null. A host denial wins over a transient failure when both show. */
export async function classifyTeamsRefusal(page: Page): Promise<TeamsRefusal | null> {
  const denial = await firstVisible(page, teamsHostDenialIndicators);
  if (denial) return { kind: "denial", evidence: `Teams showed "${wordsOf(denial)}"` };
  const transient = await firstVisible(page, teamsTransientFailureIndicators);
  if (transient) return { kind: "transient", evidence: `Teams showed "${wordsOf(transient)}"` };
  return null;
}

/** One refused knock. A typed `denial` once the knocks are used up: Teams said no, and no host answered. */
export class TeamsJoinRefusedError extends AdmissionError {
  readonly evidence: string;
  constructor(evidence: string, knocks = 1) {
    super(
      "denial",
      `${TEAMS_JOIN_REFUSED}: Microsoft Teams refused the join on ${knocks} of ${knocks} knock${knocks === 1 ? "" : "s"} (${evidence}); ` +
        `no host denied the bot`,
    );
    this.name = "TeamsJoinRefusedError";
    this.evidence = evidence;
  }
}

/** Throws what the page shows, if it shows a refusal: a host denial as the same typed `denial` upstream threw, a
 *  transient failure as a TeamsJoinRefusedError (which knockUntilTeamsAccepts retries). Else returns. */
export async function throwIfTeamsRefused(page: Page, context: string): Promise<void> {
  const refusal = await classifyTeamsRefusal(page);
  if (!refusal) return;
  if (refusal.kind === "denial") {
    log(`🚨 Bot was rejected from the Teams meeting by admin (${refusal.evidence}, ${context})`);
    throw new AdmissionError("denial", "Bot admission was rejected by meeting admin");
  }
  log(`🚫 Teams refused the join (${refusal.evidence}, ${context})`);
  throw new TeamsJoinRefusedError(refusal.evidence);
}

/** Like throwIfTeamsRefused, but only for a transient failure: where a host's denial is checked at its own moment
 *  (once the waiting room is gone), a failure that leaves the pre-join "Join now" button up must stop the wait. */
export async function throwIfTeamsTransientFailure(page: Page, context: string): Promise<void> {
  const refusal = await classifyTeamsRefusal(page);
  if (refusal?.kind !== "transient") return;
  log(`🚫 Teams refused the join (${refusal.evidence}, ${context})`);
  throw new TeamsJoinRefusedError(refusal.evidence);
}

/**
 * Run one knock (`knock` = join click + admission wait) and knock again while Teams fails it transiently, up to
 * TEAMS_JOIN_MAX_KNOCKS. Any other outcome - admitted, denied by the host, a lobby timeout, a crash - ends the loop
 * as it is. `knock` receives the lobby budget still left and which knock this is (every knock does the whole join and
 * navigates to the meeting link again; a later one first checks that a host's denial is not on screen), so re-knocks
 * never extend the wait the control plane issued.
 */
export async function knockUntilTeamsAccepts(
  timeoutMs: number,
  knock: (remainingMs: number, attempt: number) => Promise<boolean>,
  now: () => number = Date.now,
): Promise<boolean> {
  const deadline = now() + timeoutMs;
  for (let attempt = 1; ; attempt++) {
    try {
      return await knock(Math.max(deadline - now(), 0), attempt);
    } catch (e) {
      if (!(e instanceof TeamsJoinRefusedError)) throw e;
      if (attempt >= TEAMS_JOIN_MAX_KNOCKS || deadline - now() <= 0) {
        throw new TeamsJoinRefusedError(e.evidence, attempt);
      }
      log(`🔁 Teams refused knock ${attempt} of ${TEAMS_JOIN_MAX_KNOCKS} (${e.evidence}); knocking again`);
    }
  }
}
