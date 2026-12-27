/**
 * neu-meet patch: Neu Notetaker's Teams behaviour (neu-teams.ts) against fabricated pages. No browser.
 * Run: npx tsx src/neu-teams.test.ts
 */
import type { Invocation } from './config.js';
import type { Page } from '@vexa/remote-browser';
import { consentMessage, logoBrowserArgs } from './neu-consent.js';
import {
  dismissTeamsPopups, keepTeamsCameraOn, postTeamsChat, remoteStreamsVeto, startTeamsEveryoneLeftMonitor, teamsCamera, teamsPresence,
  teamsHeadCount, teamsTilesDebug,
  TEAMS_CHAT_BOX, TEAMS_CHAT_BUTTON, TEAMS_CHAT_SEND, TEAMS_EVERYONE_LEFT_AFTER_COUNT_MS, TEAMS_EVERYONE_LEFT_MS,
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
  const fakeTeams = ({ chat = 'on' as 'on' | 'blocked', sendFails = false, sendButton = true, csp = false, unreadable = 0, ignoredSends = 0, panelClosesAfterFirstSend = false } = {}) => {
    const st = { open: false, value: '', sent: [] as string[], opens: 0, closes: 0, sendTries: 0, reads: 0 };
    const fail = (what: string) => Promise.reject(new Error(`timeout: ${what}`));
    // ignoredSends: the first N sends do nothing (Teams ignores the Send); unreadable: the first N reads of the page throw
    const doSend = () => {
      st.sendTries++;
      if (!sendFails && st.sendTries > ignoredSends) { st.sent.push(st.value); st.value = ''; }
      if (panelClosesAfterFirstSend && st.sendTries === 1) st.open = false;  // a re-render took the chat panel with it
    };
    const page = {
      waitForTimeout: async () => {},
      mouse: { move: async () => {} },
      // what Teams' content security policy does to a page.evaluate on Playwright's waitForFunction: it throws
      waitForFunction: async () => { throw new Error("EvalError: Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source"); },
      evaluate: async () => { if (csp || st.reads++ < unreadable) throw new Error('Execution context was destroyed'); return st.open && chat === 'on' ? (st.value ? 'full' : 'empty') : 'absent'; },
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
  t = fakeTeams({ unreadable: 1 });
  r = await quiet(() => postTeamsChat(t.page, 'hi'));
  check('test_unreadable_page_after_the_send_is_looked_at_again: the send went out, the second look confirms it, and it is not sent twice',
    r.out === 'posted' && t.st.sent.length === 1 && t.st.sendTries === 1, JSON.stringify({ out: r.out, ...t.st }));
  check('... and says it could not confirm the first time, once',
    r.lines.filter((l) => l.includes('could not confirm the Teams send')).length === 1, JSON.stringify(r.lines));
  t = fakeTeams({ unreadable: 1, ignoredSends: 1 });
  r = await quiet(() => postTeamsChat(t.page, 'hi'));
  check('test_ignored_send_then_unreadable_page_is_not_a_missing_notice: Teams ignored the Send and the page was unreadable, the second look sees the text still there and the next try posts it',
    r.out === 'posted' && t.st.sent.length === 1 && t.st.sendTries === 2, JSON.stringify({ out: r.out, ...t.st }));
  t = fakeTeams({ unreadable: 1, ignoredSends: 1, panelClosesAfterFirstSend: true });
  r = await quiet(() => postTeamsChat(t.page, 'hi'));
  check('test_recovered_page_without_the_compose_box_is_not_a_confirmed_send: Teams ignored the Send, the page was unreadable, then came back with the chat panel closed: no box is no proof, the next try sends it',
    r.out === 'posted' && t.st.sent.length === 1 && t.st.sendTries === 2, JSON.stringify({ out: r.out, ...t.st }));
  t = fakeTeams({ csp: true });
  r = await quiet(() => postTeamsChat(t.page, 'hi'));
  check('a page that never can be read: not confirmed, so it is sent again on each try (a duplicate is the lesser harm), then unavailable, never a throw',
    r.out === 'unavailable' && t.st.sendTries === 3 && t.st.sent.length === 3, JSON.stringify({ out: r.out, ...t.st }));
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
    waitForFunction: async () => { throw new Error('x'); }, evaluate: async () => { throw new Error('x'); },
    locator: () => ({ first: () => ({ getAttribute: async () => { throw new Error('x'); }, isVisible: async () => { throw new Error('x'); },
      click: async () => { throw new Error('x'); }, fill: async () => { throw new Error('x'); }, press: async () => { throw new Error('x'); } }) }) } as unknown as Page;
  r = await quiet(() => postTeamsChat(broken, 'hi'));
  check('a page that throws on everything: unavailable, never a rejection', r.out === 'unavailable');

  // ── 6.5e: leaving one minute after everyone else has left ─────────────────────────────────────────────
  type Tile = { name: string; type?: string; outline?: boolean };
  /** A Teams page with these participant tiles (the stream wrapper: the name in data-tid) and this text. */
  const setPage = (tiles: Tile[], text = '', roster?: string, inCall = true) => {
    (globalThis as unknown as { document: unknown }).document = {
      body: { innerText: text },
      querySelectorAll: (sel: string) => sel === '#hangup-button' ? (inCall ? [{ getAttribute: () => null }] : [])
        : sel === '#roster-button' ? (roster === undefined ? [] : [{ getAttribute: () => null, innerText: roster }])
        : (sel === '[data-stream-type][data-tid]' ? tiles.map((t) => ({
        getAttribute: (a: string) => (a === 'data-tid' ? t.name : a === 'data-stream-type' ? t.type ?? 'Video' : null),
        querySelector: (s: string) => (s === '[data-tid="voice-level-stream-outline"]' && t.outline ? {} : null),
      })) : []),
    };
  };
  const NAME = 'Neu Notetaker';
  const BOT: Tile = { name: NAME };
  const ANA: Tile = { name: 'Ana Real' };
  const presence = () => teamsPresence(NAME);
  const unknown = () => presence().startsWith('unknown');
  setPage([BOT, ANA]); check('presence: bot plus a guest -> others', presence() === 'others');
  setPage([BOT]); check('presence: only the bot -> alone', presence() === 'alone');
  setPage([BOT, { name: 'Ana Real', type: 'ScreenSharing' }]);
  check('presence: a shared screen with no person tile beside the bot is unknown (someone is presenting)',
    presence() === 'unknown: screen share');
  setPage([BOT, { name: 'Ana Real', type: 'ScreenSharing' }, ANA]);
  check('presence: the sharer\'s own tile is still someone', presence() === 'others');
  setPage([BOT, { name: 'Backgrounds and effects' }]); check('presence: the effects preview tile is not a person', presence() === 'alone');
  setPage([BOT, { name: 'Self-view' }]); check('presence: the self-view preview tile is not a person', presence() === 'alone');
  setPage([BOT, { name: 'Previews Pat' }]); check('presence: a person whose name starts like a preview is someone', presence() === 'others');
  setPage([BOT, { name: 'video-stream-2' }]); check('presence: an unrecognised tile counts as someone (never leaves early)', presence() === 'others');
  setPage([{ name: `${NAME} (Guest)` }, ANA]); check('presence: a "(Guest)" suffix on the bot name is still the bot', presence() === 'others');
  setPage([{ name: `${NAME} (Guest)` }]); check('presence: ... and alone with nobody else', presence() === 'alone');
  setPage([]); check('presence: a layout with no tiles is unknown', unknown());
  setPage([{ name: 'Ana', type: 'ScreenSharing' }]); check('presence: only a shared screen is unknown', unknown());
  setPage([ANA, { name: 'Bo' }]); check("presence: the bot's tile not found is unknown", unknown());
  setPage([BOT, { name: NAME }]); check('presence: two tiles with the bot name is unknown (never leaves early)', unknown());
  setPage([BOT, { name: `${NAME} (Guest)` }]); check('presence: ... also with a suffix', unknown());
  setPage([BOT]); check('presence: no bot name given is unknown', teamsPresence('').startsWith('unknown'));
  setPage([BOT], 'Ana is waiting in the lobby'); check('presence: lobby banner is unknown', unknown());
  setPage([BOT], 'Waiting to be admitted'); check('presence: waiting-to-be-admitted text is unknown', unknown());
  setPage([BOT], 'Breakout rooms are open'); check('presence: breakout rooms are unknown', unknown());
  // the live guest page (2026-11-15): the tiles are named by kind, and the toolbar says "3 People"
  // nobody has seen "1 People" with the bot alone (alone it showed just "People"): a 1 is somebody, never alone
  setPage([], '', '1 People'); check('test_roster_count_of_one_is_others: no tiles at all, the People button says 1', presence() === 'others');
  setPage([], '', '3 People'); check('presence: the People button says 3 -> others, with no tiles', presence() === 'others');
  setPage([{ name: 'participant-avatar' }, { name: 'voice-level-stream-outline' }], '', '3\nPeople');
  check('presence: tiles named by their kind are not needed when the count is there', presence() === 'others');
  setPage([], '', 'People'); check('test_people_button_without_a_number_is_alone: Teams drops the number when you are the only one in the call',
    presence() === 'alone: People button without a count');
  setPage([ANA], '', 'People'); check('presence: ... even with a tile on the page (the toolbar is the head count)',
    presence() === 'alone: People button without a count');
  setPage([], '', '0 People'); check('presence: any number is others, even a 0 (only no number at all means alone)', presence() === 'others');
  setPage([BOT], '', '1 People'); check('presence: a 1 on the button is others even with only the bot\'s tile on the page', presence() === 'others');
  // shortened big counts must not read as their first digits
  for (const label of ['1K+ People', '1.2K People', '1K People', '1,2K People', '1.5k People', '2M People', '1+ People', '1\nK+\nPeople', 'People 1K+', '1 000+ People']) {
    setPage([], '', label); check(`test_roster_abbreviated_count: "${label.replace(/\n/g, '\\n')}" is others, not a 1`, presence() === 'others');
  }
  // thousands separators: a plain digit match read "1,234" as 1 and a large call as alone
  for (const label of ['1,234 People', '1,234\nPeople', 'People 1,234', '1.234 People', '1\u00a0234 People', '1\u202f234 People', '10,000 People', '12345 People', '2,000']) {
    setPage([], '', label); check(`test_roster_thousands_separators: "${label.replace(/\n/g, '\\n')}" is a large call, others`, presence() === 'others');
  }
  setPage([], '', '1 People'); check('presence: ... and a plain 1 is still others', presence() === 'others');
  setPage([], '', '12 People'); check('presence: 12 is others', presence() === 'others');
  setPage([], '', '999 People'); check('presence: 999 is others', presence() === 'others');
  // the number the monitor remembers: 2 or more means the call had people, and a shortened count is a big one
  const headCount = (label?: string) => { setPage([], '', label); return teamsHeadCount(); };
  check('head count: "3 People" is 3, "1 People" is 1, "12345 People" is 12345',
    headCount('3 People') === 3 && headCount('1 People') === 1 && headCount('12345 People') === 12345);
  check('head count: "People" with no number, and no People button at all, are null', headCount('People') === null && headCount(undefined) === null);
  check('head count: shortened or grouped counts are big, never their first digit',
    ['1K+ People', '1.2K People', '2M People', '1,234 People', '1\u00a0234 People', '1 000+ People'].every((l) => (headCount(l) ?? 0) >= 1000));
  // "1 234" with a regular space is a count of 1234, not 1; "12 m" is no million
  check('test_head_count_space_groups: "1 234 People" is 1234, "1 000" is 1000, "12 345 People" is 12345, "2 100+" is big',
    headCount('1 234 People') === 1234 && headCount('1 000') === 1000 && headCount('12 345 People') === 12345 && (headCount('2 100+ People') ?? 0) >= 2100);
  check('test_head_count_not_misread: "12 m" is 12, "12 members" is 12, "1 2 People" is 1 (not 12), "3 People" stays 3',
    headCount('12 m') === 12 && headCount('12 members') === 12 && headCount('1 2 People') === 1 && headCount('3 People') === 3);
  check('head count: digits of other scripts are taken for a big count, never null', ['٣ People', '１２ People', '३ People'].every((l) => (headCount(l) ?? 0) >= 1000));
  // the label must be a number or say People, in any script
  for (const label of ['٣ People', '１２ People', '३ People', '٣', '１ People', '١٢٣ People']) {
    setPage([], '', label); check(`test_roster_non_ascii_digits: "${label}" is others, never alone`, presence() === 'others');
  }
  for (const label of ['', '   ', 'Participants', 'Show roster', 'Personen']) {
    setPage([], '', label); check(`test_roster_label_must_say_people: "${label}" is not alone (no tiles: unknown)`, unknown());
  }
  setPage([BOT], '', ''); check('test_roster_label_must_say_people: ... and falls back to the tiles, which say alone with only the bot', presence() === 'alone');
  setPage([BOT, ANA], '', 'Participants'); check('... and others when a tile is there', presence() === 'others');
  setPage([], '', 'people'); check('presence: "people" in lower case, with the Leave button, is still the no-number rule', presence() === 'alone: People button without a count');
  setPage([], '', 'People', false); check('presence: a People button off the in-call toolbar (no Leave button) falls back to the tiles: unknown', unknown());
  setPage([BOT], '', 'People', false); check('presence: ... and to the bot-only tile -> alone', presence() === 'alone');
  setPage([], 'Ana is waiting in the lobby', '1 People'); check('presence: a lobby banner beats the count', unknown());
  setPage([], 'Breakout rooms are open', '1 People'); check('presence: breakout rooms beat the count', unknown());
  setPage([BOT, { name: 'Ana Real', outline: true }]);
  const dump = teamsTilesDebug(NAME);
  check("tile log: no participant's name, only the shape", !dump.includes('Ana') && JSON.parse(dump).tiles.map((t: { named: boolean }) => t.named).join() === 'true,false'
    && JSON.parse(dump).tiles[1].outline === true, dump);
  delete (globalThis as unknown as { document?: unknown }).document;

  /** The monitor over a page whose presence the test sets; heardAt is the last remote audio. */
  const NO_STREAMS = () => ({ connected: 0, observedAt: Date.now(), presentAt: undefined as number | undefined });
  const runMonitor = async (states: string[], stepMs: number, heardAt?: () => number | undefined,
    streams: (() => { connected?: number; observedAt?: number; presentAt?: number } | undefined) = NO_STREAMS,
    counts: Array<number | null> = []) => {   // counts[i]: what the People button's number is while states[i] shows
    let cur = states[0];
    let count: number | null = null;
    const page = { evaluate: async (fn: unknown) => {
      if (fn === teamsHeadCount) return count;
      if (cur === 'error') throw new Error('closed');
      return cur;
    } } as unknown as Page;
    let fired = false;
    const stop = startTeamsEveryoneLeftMonitor(page, () => { fired = true; },
      { aloneMs: 100, afterCountMs: 400, pollMs: 10, lastHeardAt: heardAt, remoteStreams: streams });
    for (const [i, s] of states.entries()) { cur = s; count = counts[i] ?? null; await sleep(stepMs); }
    stop();
    return fired;
  };
  const mon = (name: string, cond: boolean) => check(name, cond);
  mon('monitor: someone else stays, no leave', !(await runMonitor(['others'], 250)));
  mon('test_one_minute_rule: others, then only the bot for the window, leaves', await runMonitor(['others', 'alone'], 200));
  mon('test_someone_else_never_joined: only the bot from the start, no leave', !(await runMonitor(['alone'], 300)));
  mon('monitor: unknown after others, no leave', !(await runMonitor(['others', 'unknown: x'], 200)));
  {  // neu-meet patch (0025): tells the bot when someone else is in the call (its silence rule waits longer)
    let cur = 'alone', seen = 0;
    const page = { evaluate: async (fn: unknown) => (fn === teamsHeadCount ? null : cur) } as unknown as Page;
    const stop = startTeamsEveryoneLeftMonitor(page, () => {}, { aloneMs: 100, pollMs: 10, remoteStreams: NO_STREAMS, onOthers: () => { seen++; } });
    await sleep(50); const whileAlone = seen; cur = 'others'; await sleep(50); const withOthers = seen;
    cur = 'unknown: lobby'; await sleep(50); stop();
    mon('monitor: onOthers called only while others are in the call (not alone, not unknown)', whileAlone === 0 && withOthers > 0 && seen === withOthers);
  }
  mon('monitor: page errors, no leave', !(await runMonitor(['others', 'error'], 200)));
  mon('monitor: someone rejoins mid-window, no leave', !(await runMonitor(['others', 'alone', 'others', 'alone'], 60)));
  mon('test_audio_veto: heard someone within the window, no leave', !(await runMonitor(['others', 'alone'], 150, () => Date.now() - 20)));
  mon('test_audio_veto: no audio reading (capture down), no leave', !(await runMonitor(['others', 'alone'], 200, () => undefined)));
  mon('monitor: heard long ago, leaves', await runMonitor(['others', 'alone'], 200, () => Date.now() - 10_000));
  mon('monitor: stopped before the window ends, no leave', !(await runMonitor(['others', 'alone'], 30)));
  mon('test_remote_streams_veto: only the bot tile, but remote streams still connected: no leave',
    !(await runMonitor(['others', 'alone'], 200, undefined, () => ({ connected: 2, observedAt: Date.now(), presentAt: Date.now() }))));
  mon('test_remote_streams_veto: no stream reading (the lane never reports it): no leave',
    !(await runMonitor(['others', 'alone'], 200, undefined, () => undefined)));
  mon('test_remote_streams_veto: a stale stream reading: no leave',
    !(await runMonitor(['others', 'alone'], 200, undefined, () => ({ connected: 0, observedAt: Date.now() - 120_000 }))));
  mon('test_remote_streams_veto: streams connected within the window (a talk-spurt gap): no leave',
    !(await runMonitor(['others', 'alone'], 200, undefined, () => ({ connected: 0, observedAt: Date.now(), presentAt: Date.now() - 20 }))));
  mon('test_remote_streams_veto: zero streams, none for longer than the window: leaves',
    await runMonitor(['others', 'alone'], 200, undefined, () => ({ connected: 0, observedAt: Date.now(), presentAt: Date.now() - 10_000 })));
  // Teams' one server-side mix track stays live in an empty call, so the streams can never say "nobody": the People
  // button without a count is the verdict that skips that veto (the quiet window and the audio window still apply)
  mon('test_no_count_alone_leaves_with_the_mix_track_still_live: the People button without a count, one stream "connected"',
    await runMonitor(['others', 'alone: People button without a count'], 200, undefined, () => ({ connected: 1, observedAt: Date.now(), presentAt: Date.now() })));
  mon('test_no_count_alone_still_needs_the_quiet: heard someone within the window, no leave',
    !(await runMonitor(['others', 'alone: People button without a count'], 150, () => Date.now() - 20, () => ({ connected: 1, observedAt: Date.now(), presentAt: Date.now() }))));
  mon('test_no_count_alone_still_needs_someone_seen_first: only the bot from the start, no leave',
    !(await runMonitor(['alone: People button without a count'], 300, undefined, () => ({ connected: 1, observedAt: Date.now(), presentAt: Date.now() }))));
  mon('test_no_count_alone_still_needs_audio_reading: no audio reading (capture down), no leave',
    !(await runMonitor(['others', 'alone: People button without a count'], 200, () => undefined, () => ({ connected: 1, observedAt: Date.now(), presentAt: Date.now() }))));
  // rooms may be opening: a call that had a count of 2 or more, then no number, waits longer before it may end
  const NOCOUNT = 'alone: People button without a count';
  mon('test_no_number_after_a_count_waits_longer: a count of 3, then no number for 200 ms (past the 100 ms window, short of the 400): no leave',
    !(await runMonitor(['others', NOCOUNT], 200, undefined, undefined, [3, null])));
  mon('test_no_number_after_a_count_waits_longer: ... and it still leaves once the longer window has passed',
    await runMonitor(['others', NOCOUNT, NOCOUNT, NOCOUNT], 200, undefined, undefined, [3, null, null, null]));
  mon('test_no_number_after_a_count_waits_longer: a shortened count ("1.2K") was many too',
    !(await runMonitor(['others', NOCOUNT], 200, undefined, undefined, [1000, null])));
  mon('a count that never reached 2 (a 1:1, "1 People") keeps the short window: leaves',
    await runMonitor(['others', NOCOUNT], 200, undefined, undefined, [1, null]));
  mon('no count ever read (others from the tiles): keeps the short window: leaves',
    await runMonitor(['others', NOCOUNT], 200));
  mon('the tiles saying alone are not slowed by a past count: leaves at the short window',
    await runMonitor(['others', 'alone'], 200, undefined, undefined, [3, null]));
  mon('the longer wait still needs the quiet: heard someone 100 ms ago, no leave even after it',
    !(await runMonitor(['others', NOCOUNT, NOCOUNT, NOCOUNT], 200, () => Date.now() - 100, undefined, [3, null, null, null])));
  mon('the people come back: the long wait starts over from the next no-number',
    !(await runMonitor(['others', NOCOUNT, 'others', NOCOUNT], 150, undefined, undefined, [3, null, 3, null])));
  mon('a count that cannot be read (page error on that evaluate) is not many', await (async () => {
    let cur = 'others';
    const page = { evaluate: async (fn: unknown) => { if (fn === teamsHeadCount) throw new Error('closed'); return cur; } } as unknown as Page;
    let fired = false;
    const stop = startTeamsEveryoneLeftMonitor(page, () => { fired = true; }, { aloneMs: 100, afterCountMs: 400, pollMs: 10, remoteStreams: NO_STREAMS });
    await sleep(100); cur = NOCOUNT; await sleep(300); stop();
    return fired;
  })());
  mon('the wait after a count is its own constant, one minute like the default', TEAMS_EVERYONE_LEFT_AFTER_COUNT_MS === 60_000);
  mon('monitor: the default window is one minute, its own constant', TEAMS_EVERYONE_LEFT_MS === 60_000);
  const W = 60_000;
  check('veto: nothing to read -> stay', remoteStreamsVeto(undefined, 1_000_000, W) !== null
    && remoteStreamsVeto({}, 1_000_000, W) !== null);
  check('veto: fresh zero, never seen connected -> backs the verdict', remoteStreamsVeto({ connected: 0, observedAt: 999_000 }, 1_000_000, W) === null);
  check('veto: one stream connected -> stay', remoteStreamsVeto({ connected: 1, observedAt: 999_000, presentAt: 999_000 }, 1_000_000, W) !== null);
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (m: string) => { lines.push(String(m)); };
  await runMonitor(['alone', 'others'], 30);
  console.log = origLog;
  check('log: "nobody else seen yet" only before someone was seen', lines.some((l) => l.includes('alone (nobody else seen yet)'))
    && lines.some((l) => l.includes('everyone-left: others')) && !lines.some((l) => l.includes('others (nobody else seen yet)')));
  for (const rule of ['alone: People button without a count']) {
    lines.length = 0;
    console.log = (m: string) => { lines.push(String(m)); };
    await runMonitor(['others', rule], 200);
    console.log = origLog;
    check(`log: the leave line says which rule fired (${rule})`, lines.some((l) => l.includes('Only the bot has been in the Teams meeting') && l.includes(`(${rule}), leaving`)));
  }

  // ── 6.5g: the pop-up sweep ──────────────────────────────────────────────────────────────────────────
  type Dlg = { text: string; buttons: { name: string; stuck?: boolean }[] };
  /** A Teams page with these dialogs on screen. Every click is recorded as "<dialog's first words> > <button>". */
  const popupsPage = (dialogs: Dlg[], cam = { state: 'on' }) => {
    const clicks: string[] = [];
    type F = { has: RegExp[]; hasNot: RegExp[]; name?: RegExp };
    const matching = (f: F) => dialogs.filter((d) => f.has.every((r) => r.test(d.text)) && f.hasNot.every((r) => !r.test(d.text)));
    const loc = (f: F): unknown => ({
      filter: (o: { hasText?: RegExp; hasNotText?: RegExp }) => loc({ ...f, has: o.hasText ? [...f.has, o.hasText] : f.has,
        hasNot: o.hasNotText ? [...f.hasNot, o.hasNotText] : f.hasNot }),
      getByRole: (_role: string, o: { name: RegExp }) => loc({ ...f, name: o.name }),
      all: async () => matching(f).flatMap((d) => d.buttons.filter((b) => !f.name || f.name.test(b.name)).map((b) => ({
        click: async () => {
          if (b.stuck) throw new Error('covered');
          clicks.push(`${d.text} > ${b.name}`);
          dialogs.splice(dialogs.indexOf(d), 1);  // a closed dialog is gone
        },
      }))),
      count: async () => matching(f).length,
    });
    const page = {
      locator: () => loc({ has: [], hasNot: [] }),
      evaluate: async () => cam.state,
    } as unknown as Page;
    return { page, clicks, cam };
  };
  const AV: Dlg = { text: "Are you sure you don't want audio or video?", buttons: [{ name: 'Continue without audio or video' }, { name: 'Close' }] };
  const sweepFor = async (p: ReturnType<typeof popupsPage>, ms: number, watchCamera = false) => {
    const out: string[] = [];
    const orig = console.log;
    console.log = (m: string) => { out.push(String(m)); };
    const stop = dismissTeamsPopups(p.page, 10, watchCamera, 10_000);
    await sleep(ms);
    stop();
    console.log = orig;
    return out;
  };
  let pp = popupsPage([AV, { text: 'Recording has started. Close', buttons: [{ name: 'Close' }, { name: 'Dismiss' }] },
    { text: 'Ana invited you to move to a breakout room', buttons: [{ name: 'Got it' }, { name: 'Continue without audio or video' }] },
    { text: 'Rename yourself', buttons: [{ name: 'Got it' }] }]);
  let popLines = await sweepFor(pp, 60);
  check('test_only_allowlisted_dialogs_are_closed: the audio-video confirm is closed, by its named button',
    pp.clicks.includes(`${AV.text} > Continue without audio or video`), JSON.stringify(pp.clicks));
  check('... nothing else is clicked (its Close, a recording notice, a breakout move, an unlisted tip)',
    pp.clicks.every((c) => c === `${AV.text} > Continue without audio or video`), JSON.stringify(pp.clicks));
  check('... the unlisted dialogs are counted in the log, never quoted',
    popLines.some((l) => l.includes('3 dialog(s) on screen that are not on the allowlist')) && !popLines.some((l) => /Ana|Rename|breakout/i.test(l)),
    JSON.stringify(popLines));
  pp = popupsPage([{ text: "Recording. Are you sure you don't want audio or video?", buttons: [{ name: 'Continue without audio or video' }] }]);
  await sweepFor(pp, 60);
  check('test_only_allowlisted_dialogs_are_closed: a listed dialog that is also about recording is left alone', pp.clicks.length === 0, JSON.stringify(pp.clicks));
  pp = popupsPage([]);
  popLines = await sweepFor(pp, 40);
  check('no dialogs: nothing clicked, nothing logged', pp.clicks.length === 0 && popLines.length === 0, JSON.stringify(popLines));

  pp = popupsPage([{ text: AV.text, buttons: [{ name: 'Continue without audio or video', stuck: true }] },
    { text: AV.text + ' (2)', buttons: [{ name: 'Continue without audio or video' }] }]);
  await sweepFor(pp, 60);
  check("test_unclickable_button_does_not_block_the_rest: the next dialog's button is still pressed, the stuck one never recorded",
    pp.clicks.length >= 1 && pp.clicks.every((c) => c.includes('(2)')), JSON.stringify(pp.clicks));

  pp = popupsPage([AV]);
  const stopIt = dismissTeamsPopups(pp.page, 10, false, 10_000);
  await sleep(35);
  stopIt();
  const clicksAtStop = pp.clicks.length;
  await sleep(50);
  check('test_stops_when_capture_stops: no clicks after stop', clicksAtStop >= 1 && pp.clicks.length === clicksAtStop, `${clicksAtStop} -> ${pp.clicks.length}`);
  pp = popupsPage([AV]);
  const stoppedEarly = dismissTeamsPopups(pp.page, 10_000, false, 30);
  stoppedEarly();
  await sleep(60);
  check('test_stops_when_capture_stops: stopped before firstMs, no early sweep', pp.clicks.length === 0, JSON.stringify(pp.clicks));
  pp = popupsPage([AV]);
  const early = dismissTeamsPopups(pp.page, 10_000, false, 15);
  await sleep(60);
  early();
  check('an early sweep at firstMs, before the first 15 s tick', pp.clicks.length === 1, JSON.stringify(pp.clicks));

  // the camera: it goes off right after a close -> the sweep stops closing for the call
  pp = popupsPage([AV]);
  const popCam = pp.cam;
  const origClick = pp.clicks.push.bind(pp.clicks);
  pp.clicks.push = (...a: string[]) => { popCam.state = 'off'; return origClick(...a); };  // the close turns the camera off
  popLines = await sweepFor(pp, 150, true);
  check('test_stops_after_camera_drops_following_a_close: closed once, then left alone for the call',
    pp.clicks.length === 1 && popLines.some((l) => l.includes('leaving pop-ups alone for this call')), JSON.stringify({ clicks: pp.clicks, popLines }));
  pp = popupsPage([AV], { state: 'off' });
  await sweepFor(pp, 60, true);
  check('a camera that was already off before any close does not stop the sweep', pp.clicks.length >= 1, JSON.stringify(pp.clicks));
  pp = popupsPage([AV]);
  await sweepFor(pp, 60, false);
  check('with the logo off the camera is not watched', pp.clicks.length >= 1);
  {
    // a page that throws on everything: nothing escapes the sweep as a rejection, and the failure is logged once
    const errs: string[] = [];
    const escaped: unknown[] = [];
    const origErr = console.error;
    const onRejection = (e: unknown) => { escaped.push(e); };
    process.on('unhandledRejection', onRejection);
    console.error = (m: string) => { errs.push(String(m)); };
    const throwing = { locator: () => { throw new Error('page closed'); }, evaluate: async () => { throw new Error('page closed'); } } as unknown as Page;
    const stopThrowing = dismissTeamsPopups(throwing, 10, true, 10);
    await sleep(80);
    stopThrowing();
    await sleep(20);
    console.error = origErr;
    process.off('unhandledRejection', onRejection);
    check('a page that throws: no rejection escapes the sweep', escaped.length === 0, JSON.stringify(escaped.map(String)));
    check('... and the failure is logged once, not on every tick', errs.length === 1 && errs[0].includes('page closed'), JSON.stringify(errs));
  }

  if (failed) { console.error(`\n${failed} check(s) failed`); process.exit(1); }
  console.log('\nneu-teams: all checks passed');
})();
