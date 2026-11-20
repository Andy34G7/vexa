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
import { DEFAULT_STREAM_PRESENCE_STALENESS_MS } from './aloneness.js';
import { CAMERA_TURN_ONS } from './neu-consent.js';

/** Teams' participant tile: the stream wrapper that carries the display name in data-tid, with the voice-level outline
 *  nested below it. The same signal @vexa/teams-capture's speaker watcher keys on (teamsParticipantSelectors there);
 *  copied, not imported: the bot does not depend on that package, and a page function is serialised by source anyway. */
export const TEAMS_TILE_SELECTOR = '[data-stream-type][data-tid]';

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

// :visible, so a hidden or off-screen control with "chat" in its label is never the one picked
export const TEAMS_CHAT_BUTTON = [
  'button#chat-button', 'button[data-tid="toggle-chat"]', 'button[aria-label="Chat" i]', 'button[aria-label^="Chat (" i]',
  'button[aria-label*="Show conversation" i]', 'button[aria-label*="Open chat" i]',
].map((s) => `${s}:visible`).join(', ');
export const TEAMS_CHAT_BOX = [
  '[data-tid="ckeditor"][contenteditable="true"]', 'div[role="textbox"][contenteditable="true"][aria-label*="message" i]',
].join(', ');
export const TEAMS_CHAT_SEND = 'button[data-tid="newMessageCommands-send"], button[aria-label="Send" i]';

export type TeamsChatResult = 'posted' | 'unavailable';

/** The page could not be read to confirm the send (as opposed to being read and still holding the text). */
class SendUnconfirmed extends Error {}

/** Posts one chat message as the bot, a few tries, as Teams allows it. Never throws and never leaves the call: a
 *  tenant policy that turns chat off for anonymous guests leaves no compose box, and the recording goes on without
 *  the notice (the bot's name is the notice then). The chat panel ends as it was found: the
 *  video records the bot's screen, and a panel left open would shrink the grid for the whole call. A panel already
 *  open (the chat reader may have opened it) is left open. */
export async function postTeamsChat(page: Page, text: string, tries = 3): Promise<TeamsChatResult> {
  await page.waitForTimeout(3_000).catch(() => {}); // let the meeting view settle after admission
  const button = () => page.locator(TEAMS_CHAT_BUTTON).first();
  const box = () => page.locator(TEAMS_CHAT_BOX).first();
  const send = () => page.locator(TEAMS_CHAT_SEND).first();
  const panelOpen = async () => {
    for (const attr of ['aria-pressed', 'aria-expanded']) {
      if ((await button().getAttribute(attr, { timeout: 5_000 }).catch(() => null)) === 'true') return true;
    }
    return await box().isVisible().catch(() => false);
  };
  // A string, since it runs in the page and the bot is compiled without DOM types. page.evaluate, not
  // page.waitForFunction: Playwright runs the latter through eval, which Teams' content security policy refuses
  // ('unsafe-eval'), after the message had already been sent, so every try posted the notice again.
  const boxState = `(() => { const e = document.querySelector(${JSON.stringify(TEAMS_CHAT_BOX)}); `
    + `if (!e) return 'absent'; return (e.innerText || e.textContent || '').trim() ? 'full' : 'empty'; })()`;
  // strict: the box must be there AND empty. An absent box counts as sent only right after the send (the panel may have
  // closed on its own); on the second look after an unreadable page it proves nothing, since a recovered page can have its
  // chat panel closed with the text never sent, so it is unconfirmed and the next try sends again.
  const boxEmptied = async (strict = false) => {
    const deadline = Date.now() + 5_000;
    for (;;) {
      let state: string;
      try { state = String(await page.evaluate(boxState)); } catch (e) { throw new SendUnconfirmed(String(e)); }
      if (state === 'empty' || (state === 'absent' && !strict)) return;
      if (Date.now() >= deadline) throw new Error(state === 'absent' ? 'no compose box to confirm the send in' : 'box still full');
      await page.waitForTimeout(250);
    }
  };
  const wasOpen = await panelOpen();
  let posted = false;
  for (let i = 1; i <= tries && !posted; i++) {
    try {
      await page.mouse.move(400 + i, 300);
      if (!(await panelOpen())) await button().click({ timeout: 10_000 });
      await box().fill(text, { timeout: 10_000 }); // chat off for guests: no box, this times out
      if (await send().isVisible().catch(() => false)) await send().click({ timeout: 5_000 });
      else await box().press('Enter');
      // sent: the box empties; still full means it wasn't sent
      try {
        await boxEmptied();
      } catch (e) {
        if (!(e instanceof SendUnconfirmed)) throw e;
        // The page could not be read (a re-render destroyed its context), so it is not known whether the send went out.
        // Look once more a few seconds later: the box there and empty is the notice confirmed, and it is never sent again;
        // the box still full, no box at all, or a second unreadable page, is a failed try and the next one sends it. A
        // duplicate notice is the lesser harm: a call recorded with no notice is the one that cannot be undone.
        console.error(`[bot] consent notice: could not confirm the Teams send on try ${i}/${tries} (${String(e)}); looking once more`);
        await page.waitForTimeout(3_000).catch(() => {});
        await boxEmptied(true);
      }
      posted = true;
      console.log('[bot] consent notice posted in the Teams meeting chat');
    } catch (e) {
      console.error(`[bot] consent notice: Teams try ${i}/${tries} failed: ${String(e)}`);
      if (i < tries) await page.waitForTimeout(5_000).catch(() => {});
    }
  }
  if (!posted) console.log('[bot] consent notice: chat unavailable on Teams; recording continues, the bot name is the notice');
  if (!wasOpen && await panelOpen()) {
    await button().click({ timeout: 5_000 })
      .catch((e) => console.error(`[bot] consent notice: couldn't close the Teams chat panel: ${String(e)}`));
  }
  await page.mouse.move(960, 540).catch(() => {}); // off the toolbar, so it and its tooltip hide again
  return posted ? 'posted' : 'unavailable';
}

/** Leaving once everyone else has gone, as Meet's patch 0004 does. A wrong leave can't be undone (the meeting counts
 *  as served and the bot isn't sent again), so anything unclear is "don't know". Its own window: never tied to
 *  BOT_ALONE_SILENCE_WINDOW_MS (10 min, "nobody has spoken"), which stays as the backstop. */
export const TEAMS_EVERYONE_LEFT_MS = 60 * 1000;

/** The wait before the no-number rule may end a call that had a head count of 2 or more. It is the same minute as
 *  TEAMS_EVERYONE_LEFT_MS, as on Meet. A longer one was tried (five minutes, in case breakout rooms are opening and a guest
 *  with no room of their own sees the main room's count drop to a bare "People"), and dropped: it held every call open for
 *  five minutes after the last person left, and the breakout case was never seen live. It stays its own constant so it can be
 *  raised for that case if it turns out to happen. */
export const TEAMS_EVERYONE_LEFT_AFTER_COUNT_MS = 60 * 1000;

/** "unknown: <why>" is never alone. The "alone: ..." verdict is the People button saying so (below), and the
 *  capture lane's stream veto does not apply to it, since Teams' one server-side mix track stays live in an empty
 *  call, so a veto that wants zero live streams would never let the bot leave. 'alone: People button without a count'
 *  is the button with no number at all, a rule that rests on one live observation (see the README); a number on the
 *  button, of any size or shape, is always 'others'. */
export type TeamsPresence = 'alone' | 'alone: People button without a count' | 'others' | `unknown: ${string}`;

/** Runs in the Teams page (self-contained: Playwright sends its source). "alone" when the bot's own tile is on the
 *  page and no other participant tile is. Read from the tiles, never by opening the roster (the bot reads the page, it
 *  does not operate it), and a degraded layout that drops the tiles is exactly the "unknown" case. Unknown: no tiles,
 *  the bot's tile not found or two tiles named as the bot, or lobby or breakout text on the page (the main room empties
 *  while people are in their rooms; someone waiting in the lobby is not in the call yet but is about to be; a shared
 *  screen with no person tile beside the bot's). Only
 *  clear markers are taken for "not a person" (a screen-share stream, a tile named exactly as the effects or
 *  self-view preview); a tile nobody recognises counts as someone, so the bot stays. */
export function teamsPresence(botName: string): TeamsPresence {
  type Tile = { getAttribute(name: string): string | null; innerText?: string; textContent?: string | null };
  const doc = (globalThis as unknown as {
    document: { body?: { innerText?: string }; querySelectorAll(sel: string): ArrayLike<Tile> };
  }).document;
  const text = doc.body?.innerText || '';
  if (/breakout/i.test(text)) return 'unknown: breakout rooms';
  if (/\blobby\b|waiting to (be admitted|join)|(is|are) waiting\b/i.test(text)) return 'unknown: lobby or waiting people';
  // The toolbar's People button carries the head count of the call ("3 People"), tiles or no tiles: live on a guest's
  // page the tiles are named by their kind ("participant-avatar"), never by the person, and a bot that sees none of
  // them never concluded that it was alone. Alone in a call Teams shows the button as just "People", with no number
  // (seen live 2026-11-15), which on the in-call toolbar (the Leave button is there) means the same. Only that is
  // alone: whether the number counts the bot is not known (nobody has seen "1 People" with the bot alone, and with
  // the bot left out it is a 1:1 call), and big counts may be shortened ("1K+ People", "1.2K People"), so any digit
  // in the label, in any script (Arabic-Indic, fullwidth, Devanagari digits), is somebody. And alone needs the label to
  // say "People": an empty label, or any other word, is a button this check does not know, so it falls through to the
  // tiles below and never concludes alone from it. The lobby and breakout checks above still come first, and the quiet
  // window still has to agree.
  const roster = Array.from(doc.querySelectorAll('#roster-button'))[0];
  if (roster) {
    const label = (roster.innerText || roster.textContent || '').trim();
    if (/\p{Nd}/u.test(label)) return 'others';
    if (/people/i.test(label) && doc.querySelectorAll('#hangup-button').length) return 'alone: People button without a count';
  }
  const tiles = Array.from(doc.querySelectorAll('[data-stream-type][data-tid]'));
  // a shared screen is a stream of its own, not a person
  const people = tiles.filter((t) => !/screen|share|content/i.test(t.getAttribute('data-stream-type') || ''));
  if (!people.length) return 'unknown: no participant tiles';
  const nameOf = (t: Tile) => (t.getAttribute('data-tid') || '').trim();
  // the bot's tile is the one named as the bot (a guest may carry a "(Guest)" style suffix)
  const isBot = (t: Tile) => !!botName && (nameOf(t) === botName || (nameOf(t).startsWith(botName + ' (') && nameOf(t).endsWith(')')));
  const bots = people.filter(isBot);
  if (!bots.length) return "unknown: the bot's own tile isn't found";
  if (bots.length > 1) return "unknown: more than one tile has the bot's name";
  const notPerson = /^(self[-_ ]?(view|video)|preview|visual_effects|backgrounds and effects)$/i;
  const others = people.filter((t) => t !== bots[0] && !notPerson.test(nameOf(t)));
  if (others.length) return 'others';
  // someone presenting from a tile the page did not render as a person: the share is proof of somebody
  return tiles.length > people.length ? 'unknown: screen share' : 'alone';
}

/** Runs in the Teams page (self-contained): the number on the People button, or null when it shows none. Digit groups
 *  split by a comma, dot, space or no-break space are one number ("1,234", "1 234", "1 000" are 1234 and 1000). A shortened
 *  count, the suffix right after the number ("1.2K", "1K+", "2M"), is at least 1000, and a number in other digits ("٣",
 *  "１２") is taken for a big one: the caller only asks whether it is 2 or more. "12 m..." is 12, not 12 million. */
export function teamsHeadCount(): number | null {
  type El = { innerText?: string; textContent?: string | null };
  const doc = (globalThis as unknown as { document: { querySelectorAll(sel: string): ArrayLike<El> } }).document;
  const roster = Array.from(doc.querySelectorAll('#roster-button'))[0];
  const label = roster ? (roster.innerText || roster.textContent || '') : '';
  const first = /\d{1,3}(?:[ ,.\u00a0\u202f]\d{3})+(?!\d)|\d+/.exec(label);
  if (!first) return /\p{Nd}/u.test(label) ? 1000 : null;
  const n = Number(first[0].replace(/[ ,.\u00a0\u202f]/g, ''));
  return /\d[kKmM+](?![A-Za-z])|\d[,.]\d+[kKmM+](?![A-Za-z])/.test(label) ? Math.max(n, 1000) : n;
}

/** What the capture lane last said about the remote streams (aloneness.ts `streamsConnected`, `streamsObservedAt`,
 *  `streamsPresentAt`). The tiles can be a partial set while the page is still loading or degraded, so "only the bot's
 *  tile" is not enough to leave: no remote stream may be connected either. */
export interface RemoteStreamsReading { connected?: number; observedAt?: number; presentAt?: number }

/** Why the streams do not back an "alone" verdict, or null when they do: a fresh reading of zero connected streams, none
 *  seen connected within the window (a remote track flaps between talk spurts, so a zero alone is not enough). No reading
 *  at all (the lane never reports it, or capture is down) is "don't know", so the bot stays. */
export function remoteStreamsVeto(reading: RemoteStreamsReading | undefined, now: number, windowMs: number): string | null {
  if (!reading || reading.connected === undefined || reading.observedAt === undefined) return 'no remote stream reading';
  if (now - reading.observedAt > DEFAULT_STREAM_PRESENCE_STALENESS_MS) return 'remote stream reading is stale';
  if (reading.connected > 0) return 'remote streams still connected';
  if (reading.presentAt !== undefined && now - reading.presentAt < windowMs) return 'remote streams connected within the window';
  return null;
}

/** Runs in the Teams page: the shape of the participant tiles, for the log while the check can't tell. No tile names
 *  or text, which are participants' names: only the stream type, whether a tile holds the bot's name, and whether it
 *  carries the voice-level outline. */
export function teamsTilesDebug(botName: string): string {
  type Tile = { getAttribute(name: string): string | null; querySelector(sel: string): unknown };
  const doc = (globalThis as unknown as {
    document: { body?: { innerText?: string }; querySelectorAll(sel: string): ArrayLike<Tile> };
  }).document;
  const text = doc.body?.innerText || '';
  const tiles = Array.from(doc.querySelectorAll('[data-stream-type][data-tid]')).slice(0, 12).map((t) => ({
    type: (t.getAttribute('data-stream-type') || '').slice(0, 20),
    named: !!botName && (t.getAttribute('data-tid') || '').trim().startsWith(botName),
    outline: !!t.querySelector('[data-tid="voice-level-stream-outline"]'),
  }));
  return JSON.stringify({ tiles, breakout: /breakout/i.test(text), lobby: /\blobby\b/i.test(text) });
}

export function startTeamsEveryoneLeftMonitor(
  page: Page,
  onEveryoneLeft: () => void | Promise<void>,
  opts: {
    aloneMs?: number; afterCountMs?: number; pollMs?: number; lastHeardAt?: () => number | undefined; botName?: string;
    remoteStreams?: () => RemoteStreamsReading | undefined;
    onOthers?: () => void;  // someone else is in the call (aloneness.ts waits longer on silence)
  } = {},
): () => void {
  const aloneMs = opts.aloneMs ?? TEAMS_EVERYONE_LEFT_MS;
  const afterCountMs = opts.afterCountMs ?? TEAMS_EVERYONE_LEFT_AFTER_COUNT_MS;
  let manyBefore = false;  // the People button showed a count of 2 or more at some point in this call
  let seenOther = false;  // a bot that's early, before anyone joins, isn't "left alone" (Vexa's own rule covers that)
  let since: number | null = null;
  let busy = false;
  let done = false;
  let last: TeamsPresence | null = null;  // logged on change
  let dumpedAt = 0;
  const timer = setInterval(async () => {
    if (done || busy) return;
    busy = true;
    let state: TeamsPresence = 'unknown: page error';
    try { state = await page.evaluate(teamsPresence, opts.botName ?? ''); } catch { /* page closing: don't know */ }
    busy = false;
    if (done) return;
    if (state === 'alone') {  // the tiles may be a partial set: the streams must say nobody is connected either
      const why = remoteStreamsVeto(opts.remoteStreams?.(), Date.now(), aloneMs);
      if (why) state = `unknown: ${why}`;
    }
    if (state === 'others') { try { opts.onOthers?.(); } catch { /* never breaks the monitor */ } }
    if (state === 'others') {
      seenOther = true;  // before the log line, which would call this one "nobody else seen yet"
      try { const n = await page.evaluate(teamsHeadCount); if (n !== null && n >= 2) manyBefore = true; } catch { /* page closing */ }
    }
    // the no-number rule after a count of 2 or more waits longer (see TEAMS_EVERYONE_LEFT_AFTER_COUNT_MS)
    const waitMs = state === 'alone: People button without a count' && manyBefore ? afterCountMs : aloneMs;
    if (state !== last) {
      const longer = waitMs !== aloneMs ? ` (the call had a count of 2 or more: waiting ${Math.round(waitMs / 1000)}s, in case rooms are opening)` : '';
      console.log(`[bot] teams everyone-left: ${state}${seenOther ? '' : ' (nobody else seen yet)'}${longer}`);
    }
    last = state;
    if (state.startsWith('unknown') && Date.now() - dumpedAt > 60_000) {  // diagnostic, drop once the DOM is known
      dumpedAt = Date.now();
      try { console.log(`[bot] teams everyone-left tiles: ${await page.evaluate(teamsTilesDebug, opts.botName ?? '')}`); } catch { /* page closing */ }
    }
    if (!state.startsWith('alone') || !seenOther) { since = null; return; }
    const now = Date.now();
    since ??= now;
    if (now - since < waitMs) return;
    if (opts.lastHeardAt) {  // nobody heard for the window either; no audio reading at all (capture down) is "don't know"
      const heard = opts.lastHeardAt();
      if (heard === undefined || now - heard < waitMs) return;
    }
    done = true;
    clearInterval(timer);
    console.log(`[bot] Only the bot has been in the Teams meeting for ${Math.round((now - since) / 1000)}s (${state}), leaving`);
    try { await onEveryoneLeft(); } catch { /* the orchestrator's leave logs its own failure */ }
  }, opts.pollMs ?? 5000);
  return () => { done = true; clearInterval(timer); };
}

/** A pop-up the bot may close: its dialog (by the words in it) and the one button in it that is a plain "dismiss".
 *  Built from what Teams was seen to put over the recorded screen; add an entry only for a pop-up that was seen, with
 *  the copy as captured. Nothing outside this list is ever clicked: a Close can mean "no". */
export const TEAMS_POPUP_ALLOWLIST: ReadonlyArray<{ name: string; dialog: RegExp; button: RegExp }> = [
  // "Are you sure you don't want audio or video?": the join handles it while joining, but it also comes up mid-call
  // (the bot has no camera or mic permission prompt to answer), and it covers the grid on the recording
  { name: 'audio-video confirm', dialog: /don.t want audio or video/i, button: /^continue without audio or video$/i },
];

/** A dialog about any of these is never touched, whatever else it says: closing it could change what is recorded, what
 *  the host sees of the bot, or where the bot is (a recording or transcription notice, captions, a breakout move). */
const NEVER_CLOSE = /record|transcri|caption|breakout|lobby|admit|remov|leav|end (the )?meeting|move you/i;

/** Once at firstMs (8 s: a pop-up up at admission sits on the recording from its first frame), then every 15 s for the
 *  whole call, closes the pop-ups on TEAMS_POPUP_ALLOWLIST: a named button inside a named dialog, each on its own (one
 *  that can't be clicked must not block the rest every sweep). Dialogs off the list are left open and only counted in
 *  the log, never quoted (a dialog can hold participants' names). With watchCamera (the logo is on), if the camera goes
 *  off right after a close the sweep stops closing for the call, as Meet's patch 0006 does. Returns a stop function,
 *  called with capture, so nothing is clicked while the bot leaves. Never throws. */
export function dismissTeamsPopups(page: Page, everyMs = 15_000, watchCamera = false, firstMs = 8_000): () => void {
  let stopped = false;
  let busy = false;
  let camera = '';
  let closedAt = 0;          // when the sweep last closed a pop-up
  let giveUp = false;        // the camera went off right after a close: stop closing for this call
  let lastUnlisted = 0;      // dialogs on screen off the list, logged on change
  const sweep = async () => {
    if (watchCamera) {
      const now = await page.evaluate(teamsCamera, false);
      if (now === 'off' && camera === 'on' && closedAt && Date.now() - closedAt < everyMs * 1.5 && !giveUp) {
        giveUp = true;
        console.log('[bot] teams popups: camera went off right after a pop-up was closed: leaving pop-ups alone for this call');
      }
      camera = now;
    }
    if (stopped || giveUp) return;
    const dialogs = page.locator('[role="dialog"], [role="alertdialog"]');
    for (const entry of TEAMS_POPUP_ALLOWLIST) {
      const buttons = await dialogs.filter({ hasText: entry.dialog }).filter({ hasNotText: NEVER_CLOSE })
        .getByRole('button', { name: entry.button }).filter({ visible: true }).all();
      for (const b of buttons.slice(0, 5)) {
        if (stopped) return;
        await b.click({ timeout: 2_000 }).then(() => {
          closedAt = Date.now();
          console.log(`[bot] closed a Teams pop-up (${entry.name})`);
        }).catch(() => {});
      }
    }
    let unlisted = dialogs.filter({ visible: true });
    for (const entry of TEAMS_POPUP_ALLOWLIST) unlisted = unlisted.filter({ hasNotText: entry.dialog });
    const n = await unlisted.count().catch(() => 0);
    if (n !== lastUnlisted) {
      lastUnlisted = n;
      if (n) console.log(`[bot] teams popups: ${n} dialog(s) on screen that are not on the allowlist, left open`);
    }
  };
  let warned = false;   // a failing sweep is logged once, not every 15 s
  const tick = () => {
    if (busy) return;
    busy = true;
    sweep().catch((e) => {
      if (!warned) { warned = true; console.error(`[bot] teams popups: sweep failed (later failures not logged): ${String(e)}`); }
    }).finally(() => { busy = false; });
  };
  const first = setTimeout(tick, firstMs);
  const timer = setInterval(tick, everyMs);
  return () => { stopped = true; clearTimeout(first); clearInterval(timer); };
}
