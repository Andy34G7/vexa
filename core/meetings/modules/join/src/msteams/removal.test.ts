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

import { checkForTeamsRemoval, startTeamsRemovalMonitor } from './removal';
import {
  teamsCallEndedIndicators, teamsConnectionBlipIndicators, teamsInCallToolbarIndicators, teamsRemovalIndicators,
  teamsRemovedIndicators,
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

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();
