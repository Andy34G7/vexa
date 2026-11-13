/**
 * neu-meet patch: Neu Notetaker's Teams behaviour (neu-teams.ts) against fabricated pages. No browser.
 * Run: npx tsx src/neu-teams.test.ts
 */
import type { Invocation } from './config.js';
import type { Page } from '@vexa/remote-browser';
import { consentMessage, logoBrowserArgs } from './neu-consent.js';
import {
  keepTeamsCameraOn, postTeamsChat, teamsCamera, TEAMS_CHAT_BOX, TEAMS_CHAT_BUTTON, TEAMS_CHAT_SEND,
} from './neu-teams.js';

let failed = 0;
const check = (name: string, cond: boolean, detail = '') => {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond ? '' : '  - ' + detail}`);
  if (!cond) failed++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const inv = (platform: string) => ({ platform }) as Invocation;
const all = () => true;
const ENV = { VEXA_BOT_LOGO_FILE: '/app/neu-logo.y4m' };

void (async () => {
  // ── 6.5b: the logo camera ──────────────────────────────────────────────────────────────────────────
  check('test_teams_gets_no_logo_camera: Teams gets no fake camera, however the logo env is set (its media session failed 40-60 s after admission with it)',
    logoBrowserArgs(inv('teams'), ENV, all).length === 0);
  check('test_teams_gets_no_logo_camera: Meet unchanged', logoBrowserArgs(inv('google_meet'), ENV, all).length === 3);
  check('test_teams_gets_no_logo_camera: zoom and jitsi get none',
    logoBrowserArgs(inv('zoom'), ENV, all).length === 0 && logoBrowserArgs(inv('jitsi'), ENV, all).length === 0);
  check('test_missing_files_mean_no_fake_device: a missing logo file, no args',
    logoBrowserArgs(inv('google_meet'), ENV, (p) => p !== '/app/neu-logo.y4m').length === 0);
  check('test_missing_files_mean_no_fake_device: a missing silence file, no args (no beeping fake mic)',
    logoBrowserArgs(inv('google_meet'), ENV, (p) => p !== '/app/silence.wav').length === 0);
  check('test_missing_files_mean_no_fake_device: unset env, no args', logoBrowserArgs(inv('google_meet'), {}, all).length === 0);

  /** A Teams page with these toolbar buttons (aria-label, optional aria-pressed, disabled). */
  type Btn = { label: string; pressed?: string; disabled?: boolean };
  const setToolbar = (buttons: Btn[]) => {
    const presses: string[] = [];
    (globalThis as unknown as { document: unknown }).document = {
      querySelectorAll: (sel: string) => (sel === 'button' ? buttons.map((b) => ({
        disabled: b.disabled,
        getAttribute: (a: string) => (a === 'aria-label' ? b.label : a === 'aria-pressed' ? b.pressed ?? null : null),
        click: () => { presses.push(b.label); },
      })) : []),
    };
    return presses;
  };
  const CHROME: Btn[] = [{ label: 'Chat' }, { label: 'Open video options' }, { label: 'Leave' }];
  setToolbar([...CHROME, { label: 'Turn camera off' }]);
  check('test_camera_state_read_from_aria_label_and_locked_left_alone: "Turn camera off" = on', teamsCamera(false) === 'on');
  setToolbar([...CHROME, { label: 'Turn off camera' }]);
  check('... the other word order, too', teamsCamera(false) === 'on');
  let pressed = setToolbar([...CHROME, { label: 'Turn camera on' }]);
  check('... "Turn camera on" = off, and a read presses nothing', teamsCamera(false) === 'off' && pressed.length === 0);
  check('... a click presses exactly that button', teamsCamera(true) === 'off' && pressed.join() === 'Turn camera on');
  pressed = setToolbar([...CHROME, { label: 'Turn camera on', disabled: true }]);
  check('... disabled (the host blocked video) = locked, left alone', teamsCamera(true) === 'locked' && pressed.length === 0);
  for (const pressedState of ['true', 'false']) {
    pressed = setToolbar([...CHROME, { label: 'Camera', pressed: pressedState }]);
    check(`... a bare "Camera" button (aria-pressed=${pressedState}) is not read or pressed: polarity is unknown`,
      teamsCamera(true) === 'none' && pressed.length === 0);
  }
  setToolbar([{ label: 'Camera' }]);
  check('... a "Camera" button with no pressed state is not guessed at', teamsCamera(false) === 'none');
  setToolbar([...CHROME]);
  check('... no camera button (the options button is not one) = none', teamsCamera(false) === 'none');
  setToolbar([{ label: 'Turn camera on' }, { label: 'Turn camera off' }]);
  check('... the first camera button decides', teamsCamera(false) === 'off');
  delete (globalThis as unknown as { document?: unknown }).document;

  // the sweep: a page whose camera the test drives; evaluate(teamsCamera, click) answers like the real one
  // takes: a press turns it on; slow: it shows "on" only from the read after next (past the settle)
  const cam = (start: string, takes = true, slow = false) => {
    const st = { state: start, presses: 0, takes, pending: 0 };
    const page = {
      evaluate: async (_fn: unknown, click: boolean) => {
        if (st.pending && --st.pending === 0) st.state = 'on';
        if (click && st.state === 'off') { st.presses++; if (st.takes) slow ? (st.pending = 2) : (st.state = 'on'); }
        return st.state;
      },
      waitForTimeout: async () => {},
    } as unknown as Page;
    return { st, page };
  };
  const run = async (c: ReturnType<typeof cam>, ms: number, during?: () => void, retryMs?: number) => {
    const stop = keepTeamsCameraOn(c.page, 10, 0, retryMs, 10_000);
    await sleep(ms / 2); during?.(); await sleep(ms / 2);
    stop();
  };
  let c = cam('off');
  await run(c, 80);
  check('sweep: found off, turned back on once', c.st.presses === 1 && c.st.state === 'on', JSON.stringify(c.st));
  c = cam('locked');
  await run(c, 80);
  check('sweep: locked by the host, left alone', c.st.presses === 0, JSON.stringify(c.st));
  c = cam('off', false);
  await run(c, 150);
  check("test_sweep_presses_at_most_three_times_then_backs_off: a press that doesn't take is tried 3 times, then left",
    c.st.presses === 3, JSON.stringify(c.st));
  c = cam('off');
  const offAgain = setInterval(() => { c.st.state = 'off'; }, 15);
  await run(c, 300);
  clearInterval(offAgain);
  check('test_sweep_presses_at_most_three_times_then_backs_off: someone who keeps turning it off wins after 3',
    c.st.presses === 3, JSON.stringify(c.st));
  c = cam('off', true, true);
  await run(c, 120);
  check('sweep: a turn-on slower than the settle still counts, no extra presses', c.st.presses === 1 && c.st.state === 'on', JSON.stringify(c.st));
  c = cam('off', false);
  await run(c, 200, () => { c.st.state = 'locked'; setTimeout(() => { c.st.state = 'off'; c.st.takes = true; }, 30); });
  check('sweep: failures, then a host lock and unlock: turned on again', c.st.state === 'on', JSON.stringify(c.st));
  c = cam('off', false);
  await run(c, 240, () => { c.st.takes = true; }, 40);
  // 3 quick presses, then one per 40 ms (every 10 ms would be ~12)
  check('test_sweep_presses_at_most_three_times_then_backs_off: after 3 failed presses it keeps trying, slowly',
    c.st.state === 'on' && c.st.presses >= 4 && c.st.presses <= 7, JSON.stringify(c.st));
  c = cam('on');
  await run(c, 40);
  const before = c.st.presses;
  c.st.state = 'off';
  await sleep(40);
  check('sweep: nothing pressed after stop', c.st.presses === before, JSON.stringify(c.st));
  {
    const errs: string[] = [];
    const origErr = console.error;
    console.error = (m: string) => { errs.push(String(m)); };
    const broken = { evaluate: async () => { throw new Error('page closed'); }, waitForTimeout: async () => {} } as unknown as Page;
    const stopBroken = keepTeamsCameraOn(broken, 10, 0, undefined, 10_000);
    await sleep(80);
    stopBroken();
    console.error = origErr;
    check('sweep: a failing page is logged once, not on every tick', errs.length === 1 && errs[0].includes('page closed'), JSON.stringify(errs));
  }
  c = cam('off');
  const stopEarly = keepTeamsCameraOn(c.page, 10_000, 0, undefined, 20);
  await sleep(60);
  stopEarly();
  check('sweep: an early sweep at firstMs, before the first 15 s tick', c.st.presses === 1, JSON.stringify(c.st));

  // ── 6.5c: the consent notice, best effort ──────────────────────────────────────────────────────────
  /** A Teams call: a chat button that toggles the panel, a compose box (absent for a guest chat is off for) and a
   *  send button. sendFails: Send does nothing, so the box stays full. */
  const fakeTeams = ({ chat = 'on' as 'on' | 'blocked', sendFails = false, sendButton = true } = {}) => {
    const st = { open: false, value: '', sent: [] as string[], opens: 0, closes: 0, sendTries: 0 };
    const fail = (what: string) => Promise.reject(new Error(`timeout: ${what}`));
    const doSend = () => { st.sendTries++; if (!sendFails) { st.sent.push(st.value); st.value = ''; } };
    const page = {
      waitForTimeout: async () => {},
      mouse: { move: async () => {} },
      waitForFunction: async () => (st.value ? fail('box still full') : undefined),
      locator: (sel: string) => ({
        first: () => sel === TEAMS_CHAT_BUTTON ? {
          getAttribute: async (a: string) => (a === 'aria-pressed' ? String(st.open) : null),
          click: async () => { st.open ? st.closes++ : st.opens++; st.open = !st.open; },
        } : sel === TEAMS_CHAT_BOX ? {
          isVisible: async () => st.open && chat === 'on',
          fill: async (t: string) => (st.open && chat === 'on' ? void (st.value = t) : fail('fill')),
          press: async () => doSend(),
        } : sel === TEAMS_CHAT_SEND ? {
          isVisible: async () => st.open && chat === 'on' && sendButton,
          click: async () => doSend(),
        } : { isVisible: async () => false },
      }),
    } as unknown as Page;
    return { page, st };
  };
  const quiet = async <T>(run: () => Promise<T>) => {  // the notice's own log lines are asserted, not shown
    const lines: string[] = [];
    const o = { log: console.log, error: console.error };
    console.log = (m: string) => { lines.push(String(m)); };
    console.error = (m: string) => { lines.push(String(m)); };
    try { return { out: await run(), lines }; } finally { console.log = o.log; console.error = o.error; }
  };
  let t = fakeTeams();
  let r = await quiet(() => postTeamsChat(t.page, 'hi'));
  check('test_posts_once_and_closes_the_panel', r.out === 'posted' && t.st.sent.length === 1 && t.st.sent[0] === 'hi'
    && !t.st.open && t.st.opens === 1 && t.st.closes === 1, JSON.stringify(t.st));
  t = fakeTeams({ sendButton: false });
  r = await quiet(() => postTeamsChat(t.page, 'hi'));
  check('posts with Enter when there is no send button', r.out === 'posted' && t.st.sent.length === 1, JSON.stringify(t.st));
  t = fakeTeams({ chat: 'blocked' });
  r = await quiet(() => postTeamsChat(t.page, 'hi'));
  check('test_guest_chat_blocked_returns_unavailable_without_throwing',
    r.out === 'unavailable' && !t.st.sent.length && !t.st.open, JSON.stringify({ out: r.out, ...t.st }));
  check('... and says so once, naming what stands in for the notice',
    r.lines.filter((l) => l.includes('chat unavailable on Teams; recording continues, the bot name is the notice')).length === 1,
    JSON.stringify(r.lines));
  t = fakeTeams({ sendFails: true });
  r = await quiet(() => postTeamsChat(t.page, 'hi'));
  check('test_send_failure_retries_three_times_then_unavailable', r.out === 'unavailable' && t.st.sendTries === 3 && !t.st.open,
    JSON.stringify({ out: r.out, ...t.st }));
  t = fakeTeams();
  t.st.open = true; // the panel was already open (the chat reader): leave it that way
  r = await quiet(() => postTeamsChat(t.page, 'hi'));
  check('test_already_open_panel_stays_open', r.out === 'posted' && t.st.open && t.st.opens === 0 && t.st.closes === 0, JSON.stringify(t.st));
  const sendsAfter = fakeTeams({ chat: 'blocked' });
  sendsAfter.st.open = true;
  r = await quiet(() => postTeamsChat(sendsAfter.page, 'hi'));
  check('... also when the notice could not be posted', r.out === 'unavailable' && sendsAfter.st.open && sendsAfter.st.closes === 0);
  check('test_consent_message_empty_env_means_off: Teams',
    consentMessage(inv('teams'), { VEXA_CONSENT_MESSAGE: '  ' }) === '' && consentMessage(inv('teams'), {}) === '');
  check('... set: the same env text as Meet, trimmed', consentMessage(inv('teams'), { VEXA_CONSENT_MESSAGE: ' Recording. ' }) === 'Recording.');
  check('... still off for Zoom and Jitsi', consentMessage(inv('zoom'), { VEXA_CONSENT_MESSAGE: 'x' }) === ''
    && consentMessage(inv('jitsi'), { VEXA_CONSENT_MESSAGE: 'x' }) === '');
  // a page that throws on everything: never rejects
  const broken = { waitForTimeout: async () => { throw new Error('x'); }, mouse: { move: async () => { throw new Error('x'); } },
    waitForFunction: async () => { throw new Error('x'); },
    locator: () => ({ first: () => ({ getAttribute: async () => { throw new Error('x'); }, isVisible: async () => { throw new Error('x'); },
      click: async () => { throw new Error('x'); }, fill: async () => { throw new Error('x'); }, press: async () => { throw new Error('x'); } }) }) } as unknown as Page;
  r = await quiet(() => postTeamsChat(broken, 'hi'));
  check('a page that throws on everything: unavailable, never a rejection', r.out === 'unavailable');

  if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nneu-teams: all checks passed');
})();
