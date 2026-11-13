/**
 * neu-meet patch: Neu Notetaker's Teams behaviour that Meet got from neu-consent.ts and the join patches: the logo
 * camera kept on, the consent notice, leaving when everyone else has left, and the pop-up sweep.
 *
 * Lives in the bot service, beside neu-consent.ts: it is bot-side code that reads and presses the in-call page, and
 * @vexa/join's isolation rules keep operating code like this out of the join brick. Page functions are
 * self-contained (Playwright sends their source) and typed without the DOM lib, as in neu-consent.ts.
 *
 * Selectors are the ones Teams' web client has used (Teams' button labels are English; the join pins the locale)
 * and are checked in neu-teams.test.ts against fabricated DOM, not against a live meeting.
 */
import type { Page } from '@vexa/remote-browser';
import { CAMERA_TURN_ONS } from './neu-consent.js';

export type TeamsCameraState = 'on' | 'off' | 'locked' | 'none';

/** Runs in the Teams page: the bot's camera button on the in-call toolbar, read (and with click, pressed) through
 *  the DOM, so no pointer moves and no tooltip lands on the recording. The label offers the opposite of the camera's
 *  state ("Turn camera off" = on); a button labelled only "Camera"/"Video" is not read at all (whether aria-pressed means
 *  "camera on" or "toggle engaged" is not known, so pressing it could turn the logo off). Locked: the
 *  host has blocked video (the button is disabled). The options button ("Open video options") never matches. */
export function teamsCamera(click: boolean): TeamsCameraState {
  type Button = { disabled?: boolean; getAttribute(name: string): string | null; click(): void };
  const doc = (globalThis as unknown as { document: { querySelectorAll(sel: string): ArrayLike<Button> } }).document;
  const offers = /^turn (off (camera|video)|(camera|video) off)$|^stop (my )?video$/i;     // camera is on
  const wants = /^turn (on (camera|video)|(camera|video) on)$|^start (my )?video$/i;       // camera is off
  const buttons = Array.from(doc.querySelectorAll('button'));
  for (const b of buttons) {
    const label = (b.getAttribute('aria-label') || '').trim();
    let state: 'on' | 'off' | null = null;
    if (offers.test(label)) state = 'on';
    else if (wants.test(label)) state = 'off';
    if (!state) continue;
    if (state === 'on') return 'on';
    if (b.disabled || b.getAttribute('aria-disabled') === 'true') return 'locked';
    if (click) b.click();
    return 'off';
  }
  return 'none';
}

/** Once at firstMs (8 s: the toolbar is up and a host's "video off" at admission has landed), then every 15 s for the
 *  whole call, turns the bot's camera (the logo) back on when it finds it off. A Teams host can disable attendee video,
 *  which turns the camera off, and it does not come back by itself when video is allowed again (as on Meet, 0005). At
 *  most CAMERA_TURN_ONS times a call (someone who keeps turning it off wins); after that many presses in a row that
 *  don't take, only every retryMs; a locked button is left alone. Returns a stop function. Never throws. */
export function keepTeamsCameraOn(page: Page, everyMs = 15_000, settleMs = 2_000, retryMs = 5 * 60_000,
  firstMs = 8_000): () => void {
  let stopped = false;  // a sweep under way when the bot leaves presses nothing more
  let busy = false;     // a slow sweep isn't overlapped by the next (two presses would turn it back off)
  let camera = '';      // last state seen, logged on change
  let turnedOn = 0;
  let failed = 0;
  let retryAt = 0;
  const sweep = async () => {
    if (turnedOn >= CAMERA_TURN_ONS) return;
    const now = await page.evaluate(teamsCamera, false);
    if (now !== camera) console.log(`[bot] teams camera: ${now}`);
    camera = now;
    // on, locked or gone: the next "off" gets fresh tries (a turn-on that only took longer counts as one)
    if (now !== 'off') { failed = 0; return; }
    // a host lock that leaves the button enabled reads "off" too, so after the failures it keeps trying, slowly
    if (stopped || (failed >= CAMERA_TURN_ONS && Date.now() < retryAt)) return;
    await page.evaluate(teamsCamera, true);
    await page.waitForTimeout(settleMs);
    camera = await page.evaluate(teamsCamera, false);
    if (camera === 'on') {
      failed = 0;
      console.log(`[bot] teams camera: turned its camera (the logo) back on (${++turnedOn}/${CAMERA_TURN_ONS})`);
    } else if (++failed >= CAMERA_TURN_ONS) {
      retryAt = Date.now() + retryMs;
      if (failed === CAMERA_TURN_ONS) console.log(`[bot] teams camera: ${failed} presses didn't turn it on; trying every ${retryMs / 60_000} min`);
    }
  };
  let warned = false;   // a failing sweep is logged once, not every 15 s
  const tick = () => {
    if (busy) return;
    busy = true;
    sweep().catch((e) => {
      if (!warned) { warned = true; console.error(`[bot] teams camera: sweep failed (later failures not logged): ${String(e)}`); }
    }).finally(() => { busy = false; });
  };
  const first = setTimeout(tick, firstMs);
  const timer = setInterval(tick, everyMs);
  return () => { stopped = true; clearTimeout(first); clearInterval(timer); };
}
