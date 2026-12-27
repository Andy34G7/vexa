import { Page } from "playwright";
import { log } from "../_host";
import { firstVisible } from "./visible";
import { setTeamsPrejoinAudio, setTeamsPrejoinCamera, setTeamsPrejoinName, teamsPrejoinKeepsCamera } from "./join";
import {
  teamsCallDroppedIndicators,
  teamsCallEndedIndicators,
  teamsConnectionBlipIndicators,
  teamsInCallToolbarIndicators,
  teamsJoinButtonSelectors,
  teamsRejoinButtonSelectors,
  teamsRemovedIndicators,
  teamsWaitingRoomIndicators,
} from "./selectors";

export type TeamsEnd = "removed" | "ended" | "connection";

// neu-meet patch: what ended the call, or null. The host's removal text is trusted on its own. The end and
// connection texts (selectors.ts) count only once the in-call toolbar is gone, since the same words can be a
// chat line or a network blip while the call goes on.
export async function classifyTeamsEnd(page: Page): Promise<TeamsEnd | null> {
  const removed = await firstVisible(page, teamsRemovedIndicators);
  if (removed) {
    log(`🚨 Teams removal detected: Found removal indicator "${removed}"`);
    return "removed";
  }
  const ended = await firstVisible(page, teamsCallEndedIndicators);
  const blip = ended ? null : await firstVisible(page, teamsConnectionBlipIndicators);
  const found = ended ?? blip;
  if (!found) return null;
  if (await firstVisible(page, teamsInCallToolbarIndicators)) return null;
  log(`🚨 Teams removal detected: "${found}" and the in-call toolbar is gone`);
  return ended ? "ended" : "connection";
}

// ── neu-meet patch: a call that dropped and did not come back ──────────────────────────────────────────────────────
// Seen live: Teams lost the media connection ("Reconnect failed ... MediaCreateAnswer") and left the bot on "Oh dear!
// Your call has dropped" with a Rejoin button, no toolbar and no tiles. None of the end texts above matched, so the
// bot stayed "active" in a dead call, recording a blank page, until a human stopped it.
//
// What the page shows, per poll (the monitor only runs once the bot was admitted):
//   live    the in-call toolbar is up, or participant tiles or the call controls (hang-up, People) are in the page, shown or
//           not (or the page could not be read: no evidence).
//   dropped no toolbar, and the dropped screen's text or Rejoin button.
//   blank   no toolbar, no participant tiles, no call controls in the page, and nothing that says why (the same call, with copy we do not know, or a
//           page that never came back). The locale is pinned to English, so the texts above are what a bot sees.
//   prejoin the pre-join page ("Join now"), and lobby the waiting room's text: read only after the Rejoin click, which
//           is when they are what a rejoin looks like (see below). Before it they are not looked for.
// "live" resets the clock. Anything else is given time to heal itself, then Rejoin is clicked ONCE for the whole call.
// Seen live, Rejoin does not put the bot back in the call: it lands on the pre-join page again (name box, camera preview,
// Cancel and Join now). The bot is a guest once more, so the one attempt goes on: Join now is pressed once, then the
// bot is in the lobby until a host admits it (or straight back in), then the session ends if it is still not back.
// It never loops on Rejoin or on Join now: one attempt per drop, and a later drop gets another only if the call was live
// for TEAMS_REJOIN_REARM_MS since the bot was last admitted (the first admission, or the one after a Rejoin), so a
// two-hour call that drops at 0:30 and again at 1:30 is not lost from 1:30, and a call that drops and drops again in
// minutes still ends on the second drop.
export const TEAMS_DROP_GRACE_MS = 20_000;   // Teams' own reconnect, or a short blip, may heal before we touch anything
export const TEAMS_REJOIN_WAIT_MS = 30_000;  // after the Rejoin click: the pre-join page up and Join now pressed, or give up
export const TEAMS_REJOIN_ADMISSION_MS = 120_000; // after Join now: a host must let a guest back in, or give up (~2.5 min
                                             // from the drop in all)
export const TEAMS_BLANK_MS = 120_000;       // no dropped screen to read: longer, a wrong leave can't be undone
export const TEAMS_REJOIN_REARM_MS = 600_000; // a call live this long since its last (re)admission may be Rejoined again

export type TeamsCallView = "live" | "dropped" | "blank" | "prejoin" | "lobby";
export type TeamsDropAction = "none" | "rejoin" | "joinNow" | "end";

export interface TeamsDropTimings { graceMs: number; rejoinWaitMs: number; admissionMs: number; blankMs: number; rearmMs: number }
export const TEAMS_DROP_TIMINGS: TeamsDropTimings = {
  graceMs: TEAMS_DROP_GRACE_MS, rejoinWaitMs: TEAMS_REJOIN_WAIT_MS, admissionMs: TEAMS_REJOIN_ADMISSION_MS,
  blankMs: TEAMS_BLANK_MS, rearmMs: TEAMS_REJOIN_REARM_MS,
};

export class TeamsDropWatch {
  constructor(private readonly t: TeamsDropTimings = TEAMS_DROP_TIMINGS) {}
  private since: number | null = null;     // when the call last stopped being live
  private droppedSeen = false;             // the dropped screen was read in this stretch
  private rejoinedAt: number | null = null;
  private joinNowAt: number | null = null; // when the bot became a guest in the lobby again: Join now pressed, or the lobby seen
  private rejoinedEver = false;            // a Rejoin was clicked, and no call live for rearmMs has come since
  private admittedAt: number | null = null; // when the bot was last admitted: the first live poll, or the first after a Rejoin

  /** True from the Rejoin click until the call is live again: the pre-join page and the lobby are looked for now. */
  get rejoining(): boolean { return this.rejoinedAt !== null; }

  step(view: TeamsCallView, now: number): TeamsDropAction {
    if (view === "live") {
      if (this.admittedAt === null || this.rejoinedAt !== null) this.admittedAt = now;
      this.since = null;
      this.droppedSeen = false;
      this.rejoinedAt = null;
      this.joinNowAt = null;
      return "none";
    }
    this.since ??= now;
    if (view === "dropped") this.droppedSeen = true;
    if (this.rejoinedAt !== null) {
      if (this.joinNowAt === null) {
        if (view === "prejoin") { this.joinNowAt = now; return "joinNow"; }   // pressed once: the pre-join page is not pressed again
        if (view === "lobby") { this.joinNowAt = now; return "none"; }        // Teams skipped the pre-join: already knocking
        return now - this.rejoinedAt >= this.t.rejoinWaitMs ? "end" : "none";
      }
      return now - this.joinNowAt >= this.t.admissionMs ? "end" : "none";
    }
    if (this.droppedSeen && now - this.since >= this.t.graceMs) {
      // the call this drop interrupted had been live for rearmMs since the last admission: its Rejoin is spent, not this one's
      if (this.rejoinedEver && this.admittedAt !== null && this.since - this.admittedAt >= this.t.rearmMs) this.rejoinedEver = false;
      if (this.rejoinedEver) return "end";
      if (view === "dropped") {
        this.rejoinedEver = true;
        this.rejoinedAt = now;
        return "rejoin";
      }
    }
    return now - this.since >= this.t.blankMs ? "end" : "none";
  }
}

// Runs in the Teams page. The participant tile is the stream wrapper that carries the name in data-tid (the signal
// neu-teams.ts's everyone-left check and @vexa/teams-capture read); copied, because a page function is serialised by source.
// The call controls are counted by presence in the DOM, not by visibility: Teams hides the toolbar when the mouse is off
// it (the bot moves it away on purpose), and a hidden toolbar is still on the page. Hang-up and People are the two
// neu-teams.ts's teamsPresence reads the same way.
function readTeamsCallDom(): { tiles: number; controls: number } {
  return {
    tiles: document.querySelectorAll("[data-stream-type][data-tid]").length,
    controls: document.querySelectorAll("#hangup-button, #roster-button").length,
  };
}

// What admission.ts reads as the pre-join page ("Join now"), and as the lobby (its text, exact and substring).
const TEAMS_JOIN_NOW_SELECTORS = teamsJoinButtonSelectors.filter((s) => s.includes("Join now"));
const TEAMS_LOBBY_TEXT_SELECTORS = teamsWaitingRoomIndicators.slice(0, 2);

// `rejoining`: the Rejoin was clicked, so the pre-join page and the lobby are looked for. Not before: outside a rejoin a
// stray "Join now" on a call whose toolbar has hidden must not turn a live call into something else.
export async function observeTeamsCall(page: Page, rejoining = false): Promise<TeamsCallView> {
  if (await firstVisible(page, teamsInCallToolbarIndicators)) return "live";
  if (await firstVisible(page, teamsCallDroppedIndicators)) return "dropped";
  if (rejoining) {
    if (await firstVisible(page, TEAMS_JOIN_NOW_SELECTORS)) return "prejoin";
    if (await firstVisible(page, TEAMS_LOBBY_TEXT_SELECTORS)) return "lobby";
    // Rejoining, only a visible toolbar is the call back. Tiles and call controls in the DOM, hidden or not, can be
    // leftovers of the dead call while the page moves from the dropped screen to the pre-join page, and a read that fails
    // during that navigation is no evidence either: either would read as live, reset the Rejoin and stop the pre-join page
    // being looked for. Not live, not pre-join, not lobby: nothing to act on until the Rejoin's wait runs out.
    return "blank";
  }
  // blank only when the page shows no tile and has no call controls at all: a live call whose toolbar is merely hidden
  // still has them, so it is never blank
  let dom: { tiles: number; controls: number } | undefined;
  try { dom = await page.evaluate(readTeamsCallDom); } catch { /* unreadable page: no evidence it is dead */ }
  return dom && dom.tiles === 0 && dom.controls === 0 ? "blank" : "live";
}

// Clicks the first visible button of these; a failure is a result, not a throw. `what` is for the log.
async function clickFirstVisible(page: Page, selectors: string[], what: string): Promise<boolean> {
  for (const selector of selectors) {
    try {
      const button = page.locator(selector).first();
      if (!(await button.isVisible())) continue;
      await button.click({ timeout: 5000 });
      return true;
    } catch (e: any) {
      log(`Teams ${what} click failed on "${selector}": ${e.message}`);
    }
  }
  return false;
}

// The one Rejoin click. Resolves whether a button was clicked; the caller does not retry it.
export const clickTeamsRejoin = (page: Page): Promise<boolean> => clickFirstVisible(page, teamsRejoinButtonSelectors, "rejoin");

// The one Join now click, on the pre-join page the Rejoin lands on. Same selector the first join presses.
export const clickTeamsJoinNow = (page: Page): Promise<boolean> => clickFirstVisible(page, TEAMS_JOIN_NOW_SELECTORS, "join now");

// The pre-join page a Rejoin lands on comes up with Teams' own defaults, not the first join's: set it up as the first join
// did (camera off, the bot's name in the name box if it is empty, Computer audio, speaker on) before Join now, or the bot
// comes back on camera, without sound, or with Join now disabled by an empty name. Each step logs and carries on if its
// control is not there; nothing here throws. Not seen live: what the second pre-join page carries by default.
export async function prepareTeamsRejoinPage(page: Page, botName = ""): Promise<void> {
  await setTeamsPrejoinCamera(page, teamsPrejoinKeepsCamera());
  if (botName) await setTeamsPrejoinName(page, botName, true, 2000);
  await setTeamsPrejoinAudio(page);
}

// Function to check if bot has been removed from the meeting
export async function checkForTeamsRemoval(page: Page): Promise<boolean> {
  try {
    return (await classifyTeamsEnd(page)) !== null;
  } catch (error: any) {
    log(`Error checking for Teams removal: ${error.message}`);
    return false;
  }
}

// Start periodic removal monitoring from Node.js side
export function startTeamsRemovalMonitor(
  page: Page, onRemoval?: () => void | Promise<void>, pollMs = 1500, dropTimings: TeamsDropTimings = TEAMS_DROP_TIMINGS,
  botName = "",   // for the name box of the pre-join page a Rejoin lands on
): () => void {
  log("Starting periodic Teams removal monitoring...");
  let removalDetected = false;
  let softPolls = 0; // consecutive polls on a call-ended or connection state (a render glitch or a blip is one)
  const drop = new TeamsDropWatch(dropTimings);

  const removalCheckInterval = setInterval(async () => {
    try {
      // neu-meet patch: the host's removal text is trusted at once; the other end states need two polls in a row
      let end: TeamsEnd | null = null;
      try { end = await classifyTeamsEnd(page); } catch (e: any) { log(`Error checking for Teams removal: ${e.message}`); }
      // neu-meet patch: a dropped call. The dropped screen is the drop watch's (grace, one Rejoin, then the leave), so a
      // connection text on it does not end the call before the grace; a call-ended or removal text still does.
      let view: TeamsCallView = "live";
      if (end !== "removed") {
        try { view = await observeTeamsCall(page, drop.rejoining); } catch (e: any) { log(`Error reading the Teams call state: ${e.message}`); }
      }
      if (view === "dropped" && end === "connection") end = null;
      const action = end === null ? drop.step(view, Date.now()) : "none";
      if (action === "rejoin") {
        log(`Teams call dropped and did not heal in ${dropTimings.graceMs / 1000}s: clicking Rejoin once`);
        const clicked = await clickTeamsRejoin(page);
        log(clicked ? "Teams Rejoin clicked, waiting for the pre-join page" : "Teams Rejoin button not clickable, waiting");
      }
      if (action === "joinNow") {
        try { await prepareTeamsRejoinPage(page, botName); } catch (e: any) { log(`Teams rejoin pre-join setup failed: ${e.message}`); }
        const clicked = await clickTeamsJoinNow(page);
        log(clicked ? `Teams Join now clicked, waiting up to ${dropTimings.admissionMs / 1000}s for a host to admit the bot`
          : "Teams Join now button not clickable, waiting");
      }
      softPolls = end === "ended" || end === "connection" ? softPolls + 1 : 0;
      if (action === "end") log(`call_dropped: the Teams call is gone (${view}${drop.rejoining ? ", after the rejoin" : ""}) and did not come back, ending the session`);
      const isRemoved = end === "removed" || softPolls >= 2 || action === "end";
      if (isRemoved && !removalDetected) {
        removalDetected = true; // Prevent duplicate detection
        log("🚨 Teams removal detected from Node.js side. Initiating graceful shutdown...");
        clearInterval(removalCheckInterval);

        try {
          // Attempt to click Rejoin/Dismiss to close the modal gracefully
          await page.evaluate(() => {
            const clickIfVisible = (el: HTMLElement | null) => {
              if (!el) return;
              const rect = el.getBoundingClientRect();
              const cs = getComputedStyle(el);
              if (rect.width > 0 && rect.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden') {
                el.click();
              }
            };
            const btns = Array.from(document.querySelectorAll('button')) as HTMLElement[];
            for (const b of btns) {
              const t = (b.textContent || b.innerText || '').trim().toLowerCase();
              const a = (b.getAttribute('aria-label') || '').toLowerCase();
              if (t === 'dismiss' || a.includes('dismiss')) { clickIfVisible(b); break; }
            }
          });
        } catch {}

        // Signal removal to caller
        try { await onRemoval?.(); } catch {}
      }
    } catch (error: any) {
      log(`Error during removal check: ${error.message}`);
    }
  }, pollMs);

  // Return cleanup function
  return () => {
    clearInterval(removalCheckInterval);
  };
}
