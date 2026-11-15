/**
 * Regression guard for the Teams removal-monitor false-positive
 * (Vexa-ai/vexa#600).
 *
 * A legitimately-joined-and-admitted Teams bot was evicted ~1.5s after
 * admission because checkForTeamsRemoval() returned true on the FIRST visible
 * `teamsRemovalIndicators` selector, and that list contained generic
 * role/class patterns — `[role="alert"]`, `[role="alertdialog"]`,
 * `.error-message`, `.connection-error`, `.meeting-error`. `[role="alert"]`
 * matches ANY Teams alert region (mute toasts, captions, network blips, the
 * post-join AV-confirmation modal), none of which mean the bot was removed.
 * A benign transient alert therefore tripped a false removal → self-leave →
 * `completed(evicted)`, no transcript.
 *
 * Fix (at the point of introduction, selectors.ts): the removal indicators are
 * now the removal/"meeting ended" TEXT signals only — no generic role/class
 * catch-alls.
 *
 * Fabricated-DOM test in the same style as msteams/modals.test.ts — no
 * browser, no live meeting.
 *
 * Run: npx tsx src/msteams/removal.test.ts
 */

import {
  checkForTeamsRemoval, clickTeamsJoinNow, clickTeamsRejoin, observeTeamsCall, startTeamsRemovalMonitor, TeamsDropWatch,
  TEAMS_BLANK_MS, TEAMS_DROP_GRACE_MS, TEAMS_REJOIN_ADMISSION_MS, TEAMS_REJOIN_REARM_MS, TEAMS_REJOIN_WAIT_MS, type TeamsCallView, type TeamsDropAction,
  type TeamsDropTimings,
} from './removal';
import {
  teamsCallDroppedIndicators, teamsCallEndedIndicators, teamsConnectionBlipIndicators, teamsInCallToolbarIndicators,
  teamsCameraButtonSelectors, teamsComputerAudioRadioSelectors, teamsNameInputSelectors, teamsRejoinButtonSelectors, teamsRemovalIndicators,
  teamsRemovedIndicators, teamsSpeakerEnableSelectors, teamsWaitingRoomIndicators,
} from './selectors';

/**
 * Minimal Playwright-Page stand-in. `visible` = the selectors that resolve
 * isVisible()===true. checkForTeamsRemoval iterates teamsRemovalIndicators and
 * calls page.locator(sel).first().isVisible() on each.
 */
function mockPage(visible: string[]): any {
  return {
    locator: (sel: string) => ({
      first: () => ({
        isVisible: async () => visible.includes(sel),
      }),
    }),
  };
}

let passed = 0, failed = 0;
function check(name: string, actual: boolean, expected: boolean) {
  if (actual === expected) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} (expected ${expected}, got ${actual})`); failed++; }
}

// Generic patterns that must NOT be treated as removal signals.
const GENERIC_ALERTS = [
  '[role="alert"]',
  '[role="alertdialog"]',
  '.error-message',
  '.connection-error',
  '.meeting-error',
];

(async () => {
  console.log('\n=== Teams removal-monitor false-positive (#600) ===');

  // 1. Benign transient alert region on screen (the reported failure: a
  //    `[role="alert"]` toast / AV-confirm modal ~1.5s after admission) must
  //    NOT be classified as a removal.
  check(
    'benign [role="alert"] visible → checkForTeamsRemoval = false',
    await checkForTeamsRemoval(mockPage(['[role="alert"]'])),
    false,
  );

  // 2. None of the generic role/class catch-alls may live in the indicator
  //    list at all — this is the point-of-introduction guard.
  for (const g of GENERIC_ALERTS) {
    check(
      `generic selector NOT in teamsRemovalIndicators: ${g}`,
      teamsRemovalIndicators.includes(g),
      false,
    );
  }

  // 3. A real removal message still trips detection (no over-correction).
  check(
    'real "removed from this meeting" text → checkForTeamsRemoval = true',
    await checkForTeamsRemoval(mockPage(['text=You\'ve been removed from this meeting'])),
    true,
  );
  check(
    'real "Meeting ended" text → checkForTeamsRemoval = true',
    await checkForTeamsRemoval(mockPage(['text=Meeting ended'])),
    true,
  );

  // 4. Nothing visible → not removed.
  check(
    'nothing visible → checkForTeamsRemoval = false',
    await checkForTeamsRemoval(mockPage([])),
    false,
  );

  // ── neu-meet patch: end states, and the ones that can be a blip need the toolbar gone ──
  console.log('\n=== Teams call-end states (neu-meet patch) ===');
  const TOOLBAR = teamsInCallToolbarIndicators[0];

  // One test per end state: the screen a guest is left on once the call is over has no in-call toolbar.
  const END_STATES: Record<string, string> = {
    meeting_ended_for_all: 'text=meeting has ended',
    you_left_the_meeting: 'text=You left the meeting',
    you_have_left_the_meeting: "text=You've left the meeting",
    you_left_the_meeting_typographic: 'text=You’ve left the meeting',
    meeting_ended: 'text=Meeting ended',
    call_ended: 'text=Call ended',
  };
  for (const [state, sel] of Object.entries(END_STATES)) {
    check(`test_${state}_ends_the_call`, await checkForTeamsRemoval(mockPage([sel])), true);
    check(`  ... but not while the in-call toolbar is up (a chat line or toast: ${state})`,
      await checkForTeamsRemoval(mockPage([sel, TOOLBAR])), false);
  }
  const tested = new Set(Object.values(END_STATES));
  const untested = teamsCallEndedIndicators.filter((s) => !tested.has(s.replace(/^text="(.*)"$/, 'text=$1')));
  check('every end-state selector belongs to a tested state', untested.length === 0, true);
  check('test_reconnecting_banner_with_toolbar_does_not_end_the_call: "Reconnecting" is not an end',
    await checkForTeamsRemoval(mockPage(['text=Reconnecting', TOOLBAR])), false);
  for (const sel of teamsConnectionBlipIndicators) {
    check(`test_reconnecting_banner_with_toolbar_does_not_end_the_call: ${sel} with the toolbar`,
      await checkForTeamsRemoval(mockPage([sel, TOOLBAR])), false);
  }
  check('a connection loss that took the toolbar down too does end the call',
    await checkForTeamsRemoval(mockPage(['text=Connection lost'])), true);
  for (const sel of teamsRemovedIndicators) {
    check(`test_host_removal_still_detected: ${sel}, toolbar or not`,
      (await checkForTeamsRemoval(mockPage([sel]))) && (await checkForTeamsRemoval(mockPage([sel, TOOLBAR]))), true);
  }
  check('the toolbar is the hang-up button only (a post-call "Leave" label is not it)',
    teamsInCallToolbarIndicators.every((s) => /hangup/.test(s)), true);
  check('the three groups are all in teamsRemovalIndicators',
    [...teamsRemovedIndicators, ...teamsCallEndedIndicators, ...teamsConnectionBlipIndicators]
      .every((s) => teamsRemovalIndicators.includes(s)), true);

  // ── the monitor: a call-ended or connection state must hold for two polls in a row ──
  console.log('\n=== Teams removal monitor: two polls for the soft states ===');
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const watch = async (script: Array<string[]>, ms: number) => {
    let i = 0;
    const world = () => script[Math.min(i, script.length - 1)];
    const page: any = {
      locator: (sel: string) => ({ first: () => ({ isVisible: async () => world().includes(sel) }) }),
      evaluate: async () => {},
    };
    let fired = 0;
    const stop = startTeamsRemovalMonitor(page, () => { fired++; }, 10);
    const stepper = setInterval(() => { i++; }, 10);
    await sleep(ms);
    clearInterval(stepper);
    stop();
    return fired;
  };
  const ENDED = 'text=meeting has ended';
  check('a call-ended screen that is there for one poll only does not end the call', (await watch([[ENDED], []], 120)) === 0, true);
  check('a call-ended screen that stays ends the call, once', (await watch([[ENDED]], 150)) === 1, true);
  check('"Connection lost" for one poll then the toolbar is back: the call goes on',
    (await watch([['text=Connection lost'], [TOOLBAR]], 120)) === 0, true);
  check('host removal ends the call on the first poll, once', (await watch([['text=Removed from meeting']], 25)) === 1, true);

  // ── neu-meet patch: a dropped call ends the session, after a grace and one Rejoin, never in a loop ──
  console.log('\n=== Teams dropped call (neu-meet patch) ===');
  // The screen captured live on 2026-11-14: "Oh dear! Your call has dropped. Please try again." [Rejoin call] [Dismiss]
  const DROPPED_TEXT = 'text=Your call has dropped';
  const REJOIN = 'button:has-text("Rejoin call")';
  check('the dropped screen has its own selectors, from the captured copy',
    teamsCallDroppedIndicators.includes(DROPPED_TEXT) && teamsCallDroppedIndicators.includes(REJOIN), true);
  check('the Rejoin button selectors include "Rejoin call"', teamsRejoinButtonSelectors.includes(REJOIN), true);
  check('the dropped screen is not one of the end-at-once indicators (it gets a grace and a Rejoin first)',
    teamsCallDroppedIndicators.some((s) => teamsRemovalIndicators.includes(s)), false);
  check('the dropped screen alone does not end the call on the removal check', await checkForTeamsRemoval(mockPage([DROPPED_TEXT, REJOIN])), false);

  // what the page shows: live / dropped / blank
  const tilesPage = (visible: string[], tiles: number | undefined | 'throws', controls = 0): any => ({
    ...mockPage(visible),
    evaluate: async () => {
      if (tiles === 'throws') throw new Error('page closed');
      return tiles === undefined ? undefined : { tiles, controls };
    },
  });
  check('observe: the toolbar means live, even with dropped copy on the page (a chat line)',
    (await observeTeamsCall(tilesPage([TOOLBAR, DROPPED_TEXT], 0))) === 'live', true);
  check('observe: the dropped text, no toolbar: dropped', (await observeTeamsCall(tilesPage([DROPPED_TEXT], 0))) === 'dropped', true);
  check('observe: the Rejoin button alone, no toolbar: dropped', (await observeTeamsCall(tilesPage([REJOIN], 0))) === 'dropped', true);
  check('observe: no toolbar, no dropped copy, no tiles (the log\'s tiles:[]): blank', (await observeTeamsCall(tilesPage([], 0))) === 'blank', true);
  check('observe: no toolbar but participant tiles are there: live (a toolbar that auto-hides)',
    (await observeTeamsCall(tilesPage([], 3))) === 'live', true);
  check('observe: toolbar hidden (the mouse is off it) but the call controls are still in the page, no tiles: live, never blank',
    (await observeTeamsCall(tilesPage([], 0, 2))) === 'live' && (await observeTeamsCall(tilesPage([], 0, 1))) === 'live', true);
  check('observe: ... and still dropped when the dropped screen shows, whatever the DOM holds',
    (await observeTeamsCall(tilesPage([DROPPED_TEXT], 0, 2))) === 'dropped', true);
  check('observe: a page that cannot be read is no evidence of a dead call', (await observeTeamsCall(tilesPage([], 'throws'))) === 'live'
    && (await observeTeamsCall(tilesPage([], undefined))) === 'live', true);

  // the state machine, on a virtual clock
  const T: TeamsDropTimings = { graceMs: 20, rejoinWaitMs: 30, admissionMs: 120, blankMs: 120, rearmMs: 600 };
  const run = (steps: Array<[number, TeamsCallView]>, t: TeamsDropTimings = T) => {
    const w = new TeamsDropWatch(t);
    return steps.map(([at, view]) => w.step(view, at));
  };
  const seq = (a: TeamsDropAction[]) => a.join(',');
  check('timings: ~20 s grace, ~30 s after the Rejoin click for the pre-join page and Join now, 2 min for a host to admit, 2 min for a call we cannot read, 10 min live to be Rejoined again',
    TEAMS_DROP_GRACE_MS === 20_000 && TEAMS_REJOIN_WAIT_MS === 30_000 && TEAMS_REJOIN_ADMISSION_MS === 120_000 && TEAMS_BLANK_MS === 120_000
      && TEAMS_REJOIN_REARM_MS === 600_000, true);
  check('test_dropped_call_grace_then_one_rejoin_then_end: nothing before the grace, one rejoin at it, nothing while waiting, then end',
    seq(run([[0, 'dropped'], [10, 'dropped'], [19, 'dropped'], [20, 'dropped'], [30, 'dropped'], [49, 'dropped'], [50, 'dropped'], [60, 'dropped']]))
      === 'none,none,none,rejoin,none,none,end,end', true);
  check('a drop that heals inside the grace is left alone, and the clock restarts at the next drop',
    seq(run([[0, 'dropped'], [15, 'live'], [20, 'dropped'], [39, 'dropped']])) === 'none,none,none,none', true);
  check('test_rejoin_never_loops: the call comes back after the Rejoin and drops again: no second Rejoin, the end after a grace',
    seq(run([[0, 'dropped'], [20, 'dropped'], [25, 'live'], [30, 'dropped'], [49, 'dropped'], [50, 'dropped'], [51, 'dropped']]))
      === 'none,rejoin,none,none,none,end,end', true);
  // a later drop gets its own Rejoin once the call was live for rearmMs (10 min) since the last admission, and only then
  check('test_second_rejoin_after_a_long_live_stretch: live 10+ min since the Rejoin brought the bot back, a new drop is Rejoined again',
    seq(run([[0, 'live'], [100, 'dropped'], [120, 'dropped'], [125, 'live'], [800, 'dropped'], [820, 'dropped']]))
      === 'none,none,rejoin,none,none,rejoin', true);
  check('test_second_rejoin_after_a_long_live_stretch: the second Rejoin is spent like the first: a third drop soon after ends',
    seq(run([[0, 'live'], [100, 'dropped'], [120, 'dropped'], [125, 'live'], [800, 'dropped'], [820, 'dropped'], [825, 'live'], [900, 'dropped'], [920, 'dropped']]))
      === 'none,none,rejoin,none,none,rejoin,none,none,end', true);
  check('test_rejoin_cannot_loop: a drop 5 min after the bot was re-admitted ends (short of the 10)',
    seq(run([[0, 'live'], [100, 'dropped'], [120, 'dropped'], [125, 'live'], [500, 'dropped'], [520, 'dropped']]))
      === 'none,none,rejoin,none,none,end', true);
  check('test_rejoin_cannot_loop: a poll of live in between is not a re-admission: the 10 minutes still run from the admission',
    seq(run([[0, 'live'], [100, 'dropped'], [120, 'dropped'], [125, 'live'], [700, 'dropped'], [705, 'live'], [710, 'dropped'], [730, 'dropped']]))
      === 'none,none,rejoin,none,none,none,none,end', true);
  check('a drop that healed on its own does not restart the 10 minutes either: they run from the admission',
    seq(run([[0, 'live'], [100, 'dropped'], [120, 'dropped'], [125, 'live'], [200, 'dropped'], [210, 'live'], [730, 'dropped'], [750, 'dropped']]))
      === 'none,none,rejoin,none,none,none,none,rejoin', true);
  check('a Rejoin that lands on a blank page is still given its wait, then ends',
    seq(run([[0, 'dropped'], [20, 'dropped'], [25, 'blank'], [49, 'blank'], [50, 'blank']])) === 'none,rejoin,none,none,end', true);
  check('test_empty_tiles_without_healing_ends: a blank page is not clicked, and ends after its own, longer bound',
    seq(run([[0, 'blank'], [20, 'blank'], [119, 'blank'], [120, 'blank']])) === 'none,none,none,end', true);
  check('a blank page that comes back to life never ends', seq(run([[0, 'blank'], [100, 'blank'], [110, 'live'], [200, 'blank'], [250, 'blank']]))
    === 'none,none,none,none,none', true);
  check('the dropped screen flickering to blank still gets its Rejoin once the screen is read again, and ends at the blank bound if it is not',
    seq(run([[0, 'dropped'], [10, 'blank'], [20, 'blank'], [21, 'dropped']])) === 'none,none,none,rejoin'
      && seq(run([[0, 'dropped'], [10, 'blank'], [60, 'blank'], [119, 'blank'], [120, 'blank']])) === 'none,none,none,none,end', true);

  // the page a Rejoin lands on (seen live 2026-11-14): the pre-join page, name box, camera preview, [Cancel] [Join now]
  const JOIN_NOW = 'button:has-text("Join now")';
  const LOBBY = teamsWaitingRoomIndicators[0];
  check('the Join now and lobby selectors are the first join\'s', teamsWaitingRoomIndicators.includes(JOIN_NOW) && LOBBY === 'text="Someone will let you in shortly"', true);
  check('observe: after a Rejoin, the pre-join page (Join now, no toolbar) is prejoin',
    (await observeTeamsCall(tilesPage([JOIN_NOW], 0), true)) === 'prejoin', true);
  check('observe: after a Rejoin, the lobby text is lobby', (await observeTeamsCall(tilesPage([LOBBY], 0), true)) === 'lobby', true);
  check('observe: after a Rejoin, the toolbar wins over a Join now button: live',
    (await observeTeamsCall(tilesPage([TOOLBAR, JOIN_NOW], 0), true)) === 'live', true);
  // while rejoining, only a visible toolbar is the call back: DOM leftovers of the dead call, or a read that fails mid-navigation, are not
  check('test_rejoining_only_a_visible_toolbar_is_live: hidden call controls in the DOM, no toolbar, no pre-join yet: not live',
    (await observeTeamsCall(tilesPage([], 0, 2), true)) !== 'live', true);
  check('... tiles left in the DOM, no toolbar: not live', (await observeTeamsCall(tilesPage([], 3), true)) !== 'live', true);
  check('... a page that cannot be read (mid-navigation): not live', (await observeTeamsCall(tilesPage([], 'throws'), true)) !== 'live'
    && (await observeTeamsCall(tilesPage([], undefined), true)) !== 'live', true);
  check('... outside a rejoin the same pages are still live (a hidden toolbar is a live call)',
    (await observeTeamsCall(tilesPage([], 0, 2))) === 'live' && (await observeTeamsCall(tilesPage([], 3))) === 'live'
    && (await observeTeamsCall(tilesPage([], 'throws'))) === 'live', true);
  check('observe: before a Rejoin the pre-join page and lobby are not looked for (a stray Join now on a toolbar-less call)',
    (await observeTeamsCall(tilesPage([JOIN_NOW], 0))) === 'blank' && (await observeTeamsCall(tilesPage([JOIN_NOW, LOBBY], 3))) === 'live', true);

  // the one Rejoin does not end at the click: Join now is pressed once, and a host must admit the bot
  const J = (steps: Array<[number, TeamsCallView]>) => seq(run(steps));
  check('test_prejoin_after_rejoin_clicks_join_now_once: the pre-join page after the Rejoin gets one Join now, never a second',
    J([[0, 'dropped'], [20, 'dropped'], [25, 'dropped'], [27, 'prejoin'], [29, 'prejoin'], [35, 'prejoin']])
      === 'none,rejoin,none,joinNow,none,none', true);
  check('test_lobby_then_admitted_resumes_monitoring: lobby for a long while, admitted, and a later drop gets no second Rejoin or Join now',
    J([[0, 'dropped'], [20, 'dropped'], [22, 'prejoin'], [24, 'lobby'], [100, 'lobby'], [110, 'live'], [115, 'dropped'], [134, 'dropped'], [135, 'dropped']])
      === 'none,rejoin,joinNow,none,none,none,none,none,end', true);
  check('test_lobby_never_admitted_ends_at_the_bound: 2 min after Join now (not after the Rejoin), then the end',
    J([[0, 'dropped'], [20, 'dropped'], [22, 'prejoin'], [30, 'lobby'], [141, 'lobby'], [142, 'lobby']]) === 'none,rejoin,joinNow,none,none,end', true);
  check('after Join now the page can show anything (blank, the pre-join again after a failed join): still no second click, ends at the bound',
    J([[0, 'dropped'], [20, 'dropped'], [22, 'prejoin'], [40, 'blank'], [60, 'prejoin'], [141, 'prejoin'], [142, 'blank']]) === 'none,rejoin,joinNow,none,none,none,end', true);
  check('a Rejoin that never reaches the pre-join page ends 30 s after the click, as before',
    J([[0, 'dropped'], [20, 'dropped'], [49, 'dropped'], [50, 'dropped']]) === 'none,rejoin,none,end', true);
  check('Teams skipping the pre-join (straight to the lobby): nothing is pressed, the admission bound runs from the lobby',
    J([[0, 'dropped'], [20, 'dropped'], [25, 'lobby'], [144, 'lobby'], [145, 'lobby']]) === 'none,rejoin,none,none,end', true);
  check('the call coming straight back after the Rejoin: live, no Join now',
    J([[0, 'dropped'], [20, 'dropped'], [25, 'live'], [30, 'live']]) === 'none,rejoin,none,none', true);
  check('a pre-join or lobby view before any Rejoin is not clicked and counts like a blank page',
    J([[0, 'prejoin'], [20, 'prejoin'], [119, 'lobby'], [120, 'prejoin']]) === 'none,none,none,end', true);

  // clicking Rejoin: the visible button, once, and a failure is a result, not a throw
  const clickPage = (visible: string[], failClick = false) => {
    const clicks: string[] = [];
    const page: any = {
      locator: (sel: string) => ({
        first: () => ({
          isVisible: async () => visible.includes(sel),
          click: async () => { if (failClick) throw new Error('detached'); clicks.push(sel); },
        }),
      }),
    };
    return { page, clicks };
  };
  { const { page, clicks } = clickPage([REJOIN]);
    check('click: the Rejoin call button is clicked, once', (await clickTeamsRejoin(page)) === true && clicks.join() === REJOIN, true); }
  { const { page, clicks } = clickPage([]);
    check('click: no button on the page: nothing clicked, false', (await clickTeamsRejoin(page)) === false && clicks.length === 0, true); }
  { const { page } = clickPage([REJOIN], true);
    check('click: a click that throws is false, never a rejection', (await clickTeamsRejoin(page)) === false, true); }
  { const { page, clicks } = clickPage([JOIN_NOW]);
    check('click: the pre-join Join now button is clicked, once', (await clickTeamsJoinNow(page)) === true && clicks.join() === JOIN_NOW, true); }
  { const { page, clicks } = clickPage([REJOIN]);
    check('click: Join now with no such button: nothing clicked, false', (await clickTeamsJoinNow(page)) === false && clicks.length === 0, true); }
  { const { page } = clickPage([JOIN_NOW], true);
    check('click: a Join now click that throws is false, never a rejection', (await clickTeamsJoinNow(page)) === false, true); }

  // the monitor, on a fast clock: the whole path, from the drop to onRemoval
  const FAST: TeamsDropTimings = { graceMs: 60, rejoinWaitMs: 80, admissionMs: 150, blankMs: 200, rearmMs: 100_000 };
  type World = { visible: string[]; tiles?: number; controls?: number; nameValue?: string };
  const watchDrop = async (world: (elapsedMs: number, clicks: number, clicked: string[]) => World, ms: number, botName = '') => {
    const t0 = Date.now();
    const clicks: number[] = [];
    const clicked: string[] = [];
    let firedAt: number | null = null;
    const cur = () => world(Date.now() - t0, clicks.length, clicked);
    const page: any = {
      locator: (sel: string) => {
        const node: any = {
          isVisible: async () => cur().visible.includes(sel),
          waitFor: async () => { if (!cur().visible.includes(sel)) throw new Error(`timeout: ${sel}`); },
          getAttribute: async () => null,
          inputValue: async () => cur().nameValue ?? '',
          fill: async (v: string) => { clicked.push(`fill:${v}`); },
          click: async () => { if (cur().visible.includes(sel)) { clicks.push(Date.now() - t0); clicked.push(sel); } },
        };
        node.first = () => node;
        return node;
      },
      waitForTimeout: async () => {},
      evaluate: async (fn: unknown) => {
        const w = cur();
        return typeof fn === 'function' && /data-stream-type/.test(String(fn)) && w.tiles !== undefined
          ? { tiles: w.tiles, controls: w.controls ?? 0 } : undefined;
      },
    };
    const stop = startTeamsRemovalMonitor(page, () => { firedAt ??= Date.now() - t0; }, 10, FAST, botName);
    await sleep(ms);
    stop();
    return { clicks, clicked, firedAt };
  };
  const DROPPED_WORLD: World = { visible: [DROPPED_TEXT, REJOIN], tiles: 0 };
  { const r = await watchDrop(() => DROPPED_WORLD, 400);
    check('monitor: a call that stays dropped: one Rejoin after the grace, and onRemoval once, after the wait, never before',
      r.clicks.length === 1 && r.clicks[0] >= FAST.graceMs && r.firedAt !== null && r.firedAt >= FAST.graceMs + FAST.rejoinWaitMs, true); }
  { const r = await watchDrop((_t, clicks) => (clicks > 0 ? { visible: [TOOLBAR], tiles: 2 } : DROPPED_WORLD), 400);
    check('monitor: the Rejoin works (the toolbar is back): the session goes on', r.clicks.length === 1 && r.firedAt === null, true); }
  { const r = await watchDrop((t) => (t < 30 ? DROPPED_WORLD : { visible: [TOOLBAR], tiles: 2 }), 300);
    check('monitor: a drop that heals inside the grace is never clicked or ended', r.clicks.length === 0 && r.firedAt === null, true); }
  { const r = await watchDrop(() => ({ visible: [DROPPED_TEXT, REJOIN, 'text=Connection lost'], tiles: 0 }), 400);
    check('monitor: "Connection lost" on the dropped screen does not end it before the grace and the Rejoin',
      r.clicks.length === 1 && r.firedAt !== null && r.firedAt >= FAST.graceMs + FAST.rejoinWaitMs, true); }
  { const r = await watchDrop(() => ({ visible: [], tiles: 0 }), 500);
    check('monitor: no toolbar and no tiles (the live log) and no way to tell why: no click, ended after the blank bound',
      r.clicks.length === 0 && r.firedAt !== null && r.firedAt >= FAST.blankMs, true); }
  { const r = await watchDrop(() => ({ visible: [], tiles: 0, controls: 2 }), 500);
    check('monitor: a live call with its toolbar hidden (no tiles, controls still in the page) is never ended, however long',
      r.clicks.length === 0 && r.firedAt === null, true); }
  { const r = await watchDrop(() => ({ visible: [], tiles: 4 }), 400);
    check('monitor: tiles on the page and no toolbar is a live call', r.clicks.length === 0 && r.firedAt === null, true); }
  // what Teams did live after the Rejoin: the pre-join page, which wants Join now, then the lobby
  const PREJOIN_WORLD: World = { visible: [JOIN_NOW], tiles: 0 };
  const LOBBY_WORLD: World = { visible: [LOBBY], tiles: 0 };
  const afterRejoin = (_t: number, _n: number, clicked: string[]) =>
    clicked.includes(JOIN_NOW) ? LOBBY_WORLD : clicked.includes(REJOIN) ? PREJOIN_WORLD : DROPPED_WORLD;
  { // the Rejoin's pre-join page comes up on camera, with audio on "Don't use": it is set up like the first join's before Join now
    const CAMERA_ON = teamsCameraButtonSelectors[0];
    const COMPUTER_AUDIO = teamsComputerAudioRadioSelectors.join(', ');
    const SPEAKER_ON = teamsSpeakerEnableSelectors.join(', ');
    const prejoinWithDefaults: World = { visible: [JOIN_NOW, CAMERA_ON, COMPUTER_AUDIO, SPEAKER_ON], tiles: 0 };
    const r = await watchDrop((_t, _n, clicked) =>
      clicked.includes(JOIN_NOW) ? LOBBY_WORLD : clicked.includes(REJOIN) ? prejoinWithDefaults : DROPPED_WORLD, 600);
    check('test_rejoin_prejoin_gets_the_first_joins_settings: camera off, Computer audio, speaker on, all before Join now, which is still clicked once',
      r.clicked.join() === [REJOIN, CAMERA_ON, COMPUTER_AUDIO, SPEAKER_ON, JOIN_NOW].join()
        && r.clicked.filter((s) => s === JOIN_NOW).length === 1, true);
  }
  { // the name box: an empty one leaves Join now disabled, so it is filled (only when empty) before Join now
    const NAME_BOX = teamsNameInputSelectors.join(', ');
    const named = (nameValue: string) => (_t: number, _n: number, clicked: string[]): World =>
      clicked.includes(JOIN_NOW) ? LOBBY_WORLD : clicked.includes(REJOIN) ? { visible: [JOIN_NOW, NAME_BOX], tiles: 0, nameValue } : DROPPED_WORLD;
    let r = await watchDrop(named(''), 600, 'Neu Notetaker');
    check('test_rejoin_prejoin_gets_the_bot_name: an empty name box is filled with the bot name before Join now',
      r.clicked.join() === [REJOIN, 'fill:Neu Notetaker', JOIN_NOW].join(), true);
    r = await watchDrop(named('Neu Notetaker'), 600, 'Neu Notetaker');
    check('a name box that already holds a name is left alone', r.clicked.join() === [REJOIN, JOIN_NOW].join(), true);
    r = await watchDrop(afterRejoin, 600, 'Neu Notetaker');
    check('no name box on the page: nothing is filled, Join now is still pressed', r.clicked.join() === [REJOIN, JOIN_NOW].join(), true);
    r = await watchDrop(named(''), 600);
    check('no bot name given: the box is left as it is', r.clicked.join() === [REJOIN, JOIN_NOW].join(), true);
  }
  { // the dropped screen gives way to the pre-join page through a stretch with call controls still in the DOM: still rejoining
    let rejoinSeen: number | null = null;
    const r = await watchDrop((t, _n, clicked) => {
      if (clicked.includes(JOIN_NOW)) return LOBBY_WORLD;
      if (!clicked.includes(REJOIN)) return DROPPED_WORLD;
      rejoinSeen ??= t;
      return t - rejoinSeen < 40 ? { visible: [], tiles: 0, controls: 2 } : PREJOIN_WORLD;
    }, 600);
    check('test_rejoin_survives_leftover_call_controls: Join now is still pressed once the pre-join page shows, and the wait runs on',
      r.clicked.join() === [REJOIN, JOIN_NOW].join() && r.firedAt !== null, true);
  }
  { const r = await watchDrop(afterRejoin, 600);
    check('monitor: the Rejoin lands on the pre-join page: Join now is clicked once, after the Rejoin',
      r.clicked.join() === `${REJOIN},${JOIN_NOW}` && r.clicks[1] >= r.clicks[0], true);
    check('monitor: a lobby nobody admits the bot from ends the session at the admission bound after Join now, once, never before',
      r.firedAt !== null && r.firedAt >= r.clicks[1] + FAST.admissionMs && r.firedAt < r.clicks[1] + FAST.admissionMs + 100, true); }
  { const r = await watchDrop((t, n, clicked) => (t >= 200 && t < 300 ? { visible: [TOOLBAR], tiles: 2 } : t >= 300 ? DROPPED_WORLD : afterRejoin(t, n, clicked)), 600);
    check('monitor: admitted from the lobby, the session goes on; a later drop gets no second Rejoin or Join now, and ends after the grace',
      r.clicked.join() === `${REJOIN},${JOIN_NOW}` && r.firedAt !== null && r.firedAt >= 300 + FAST.graceMs && r.firedAt < 300 + FAST.graceMs + 100, true); }
  { const r = await watchDrop((t, n, clicked) => (t >= 200 ? { visible: [TOOLBAR], tiles: 2 } : afterRejoin(t, n, clicked)), 500);
    check('monitor: admitted from the lobby and staying: never ended', r.firedAt === null && r.clicked.length === 2, true); }
  { const r = await watchDrop((_t, _n, clicked) => (clicked.includes(REJOIN) ? { visible: [LOBBY], tiles: 0 } : DROPPED_WORLD), 600);
    check('monitor: Teams going straight to the lobby after the Rejoin: no Join now is pressed, the bound runs from the lobby',
      r.clicked.join() === REJOIN && r.firedAt !== null && r.firedAt >= r.clicks[0] + FAST.admissionMs, true); }
  { const r = await watchDrop((t) => (t < 30 ? DROPPED_WORLD : { visible: ['text=Removed from meeting'], tiles: 0 }), 200);
    check('monitor: the host removing the bot ends the call at once, drop or not', r.firedAt !== null && r.firedAt < FAST.graceMs, true); }
  { const r = await watchDrop(() => ({ visible: [DROPPED_TEXT, 'text=meeting has ended'], tiles: 0 }), 300);
    check('monitor: a call-ended screen still ends the call without waiting for the drop clock', r.firedAt !== null && r.firedAt < FAST.graceMs && r.clicks.length === 0, true); }

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();
