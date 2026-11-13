import { Page } from "playwright";
import { log } from "../_host";
import { firstVisible } from "./visible";
import {
  teamsCallEndedIndicators,
  teamsConnectionBlipIndicators,
  teamsInCallToolbarIndicators,
  teamsRemovedIndicators,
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
export function startTeamsRemovalMonitor(page: Page, onRemoval?: () => void | Promise<void>, pollMs = 1500): () => void {
  log("Starting periodic Teams removal monitoring...");
  let removalDetected = false;
  let softPolls = 0; // consecutive polls on a call-ended or connection state (a render glitch or a blip is one)

  const removalCheckInterval = setInterval(async () => {
    try {
      // neu-meet patch: the host's removal text is trusted at once; the other end states need two polls in a row
      let end: TeamsEnd | null = null;
      try { end = await classifyTeamsEnd(page); } catch (e: any) { log(`Error checking for Teams removal: ${e.message}`); }
      softPolls = end === "ended" || end === "connection" ? softPolls + 1 : 0;
      const isRemoved = end === "removed" || softPolls >= 2;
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
