/**
 * Auth-session guard — pinned in the ACTUAL join path (#756) and locale-proof
 * (#757).
 *
 * joinGoogleMeeting's authenticated branch must:
 *   1. neu-meet patch: join as a GUEST (name typed, "Ask to join") when the
 *      lobby is a signed-out guest lobby (name input rendered), without
 *      clicking the signed-in CTA. Upstream throws the typed AuthSessionError
 *      here, which leaves every call of a deployment without a bot once its
 *      one stored session lapses;
 *   2. proceed (click the CTA / knock) when the account is signed in but not
 *      pre-admitted (no name input);
 *   3. do both on a NON-ENGLISH lobby, where every English-literal selector
 *      misses and only the structural (jsname/attribute) selectors match —
 *      the selectors.ts prod-failure class (ids 13951/13952/14018/14153).
 *
 * The test drives joinGoogleMeeting itself against a fabricated Playwright-Page
 * stand-in (no browser, no live meeting, no Google) — so deleting the guard
 * call inside the join path turns this suite RED offline, which no other suite
 * did (#756).
 *
 * Run: npx tsx src/googlemeet/session.test.ts
 */

import { joinGoogleMeeting, isGoogleSignedOutLobby, isGoogleSignInUrl, guestFallback } from './join';
import { googleAuthJoinCtaSelectors, googleSignedOutLobbyProbeSelectors, googleJoinRefusedIndicators, googleContinueAsGuestSelectors, googleNameInputSelectors, googleJoinButtonSelectors } from './selectors';
import { AdmissionError } from '../shared/admission';
import { GoogleJoinRefusedError } from './refusal';
import { joinMeeting } from '../index';
import { meetingReached } from '../_host';

// Structural (locale-agnostic) vs English-literal selector split, derived from
// the exported arrays so the fixtures track the shipped selectors.
const isEnglishLiteral = (sel: string) => /has-text|text\(\)=|aria-label="Your name"/.test(sel);
const CTA_STRUCTURAL = googleAuthJoinCtaSelectors.filter(s => !isEnglishLiteral(s));
const CTA_ENGLISH = googleAuthJoinCtaSelectors.filter(isEnglishLiteral);
const PROBE_STRUCTURAL = googleSignedOutLobbyProbeSelectors.filter(s => !isEnglishLiteral(s));
const PROBE_ENGLISH = googleSignedOutLobbyProbeSelectors.filter(isEnglishLiteral);

/**
 * Fabricated Playwright-Page stand-in covering exactly the surface
 * joinGoogleMeeting's authenticated branch touches. `visible` = the selectors
 * that resolve on this page; every click on a resolved handle is recorded in
 * `clicks` (keyed by the selector that produced the handle).
 */
function mockPage(visible: string[], url = 'https://meet.google.com/abc-defg-hij') {
  const clicks: string[] = [];
  const fills: string[] = [];
  const handle = (sel: string) => ({
    click: async () => { clicks.push(sel); },
    isVisible: async () => true,
  });
  const page: any = {
    clicks,
    fills,
    goto: async () => {},
    reload: async () => { page.reloads++; },
    reloads: 0,
    cookiesCleared: 0,
    context: () => ({ clearCookies: async () => { page.cookiesCleared++; } }),
    bringToFront: async () => {},
    screenshot: async () => {},
    waitForTimeout: async () => {},
    fill: async (_sel: string, text: string) => { fills.push(text); },
    mouse: { move: async () => {} },
    url: () => url,
    // The lobby-CTA resolvers read the observed locale for the failure
    // diagnostic and run the structural scan through evaluateHandle; neither
    // resolves anything on this fixture, which is driven purely by `visible`.
    evaluate: async () => ({ lang: 'en', nav: 'en-US' }),
    evaluateHandle: async () => ({
      getProperty: async (k: string) => ({
        jsonValue: async () => (k === 'labels' ? [] : null),
        asElement: () => null,
      }),
      dispose: async () => {},
    }),
    waitForSelector: (sel: string, _opts?: any) =>
      visible.includes(sel)
        ? Promise.resolve(handle(sel))
        : Promise.reject(new Error(`mock: ${sel} not on page`)),
    $: async (sel: string) => (visible.includes(sel) ? handle(sel) : null),
    locator: (sel: string) => ({
      first: () => ({
        isVisible: async () => visible.includes(sel),
        elementHandle: async () => (visible.includes(sel) ? handle(sel) : null),
      }),
    }),
  };
  return page;
}

const authConfig = {
  platform: 'google_meet',
  authenticated: true,
  uiInteractionMode: 'synthetic', // no XTEST layer in the fabricated page
} as any;

const join = (page: any) =>
  joinGoogleMeeting(page, 'https://meet.google.com/abc-defg-hij', 'Vexa Bot', authConfig);

let passed = 0, failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name}${detail ? ` — ${detail}` : ''}`); failed++; }
}

(async () => {
  console.log('\n=== #756 — auth guard pinned in joinGoogleMeeting itself ===');

  // 1. Signed-out ENGLISH guest lobby → neu-meet patch: joins as a guest.
  {
    const page = mockPage([...CTA_ENGLISH, ...PROBE_ENGLISH]);
    const err = await join(page).then(() => null, (e: unknown) => e);
    check('signed-out English lobby → joins as a guest (no error)', err === null, String(err));
    check('…its name typed', page.fills.length === 1 && page.fills[0] === 'Vexa Bot', `fills: ${page.fills}`);
    check('…and asked to join once, by the guest button', page.clicks.length === 1
      && googleJoinButtonSelectors.includes(page.clicks[0]), `clicks: ${page.clicks}`);
    check('…and it is on record, so this copy of the session is not saved back', guestFallback.joined === true);
    guestFallback.joined = false;
  }

  // 2. Signed in but not pre-admitted (no name input) → knock proceeds. (neu-meet patch: without "Switch here",
  //    which a lobby only shows when the account is already in the call; that has its own rows below.)
  {
    const page = mockPage(CTA_ENGLISH.filter((s) => !s.includes('Switch here')));
    const err = await join(page).then(() => null, (e: unknown) => e);
    check('signed-in, not pre-admitted → join proceeds (no error)', err === null, String(err));
    check('…as itself, not as a guest', guestFallback.joined === false);
    check('…and the CTA was clicked exactly once', page.clicks.length === 1, `clicks: ${page.clicks}`);
  }

  // neu-meet patch: the account is already in this call (another bot of the deployment). "Switch here" would take
  // the call over and drop that bot: this one drops its own copy of the session and joins as a guest.
  {
    const SWITCH = googleAuthJoinCtaSelectors.find((s) => s.includes('Switch here'))!;
    // a name input the signed-out probe doesn't look for, so the row reaches the "Switch here" branch
    const page = mockPage([SWITCH, googleNameInputSelectors[1], googleJoinButtonSelectors[0]]);
    const err = await join(page).then(() => null, (e: unknown) => e);
    check('account already in the call → joins as a guest (no error)', err === null, String(err));
    check('…"Switch here" NOT clicked', !page.clicks.includes(SWITCH), `clicks: ${page.clicks}`);
    check('…its copy of the session dropped, lobby reloaded', page.cookiesCleared === 1 && page.reloads === 1);
    check('…name typed, asked to join by the guest button', page.fills[0] === 'Vexa Bot' && page.clicks.length === 1
      && page.clicks[0] === googleJoinButtonSelectors[0], `fills: ${page.fills} clicks: ${page.clicks}`);
    check('…and on record, so the session is not saved back', guestFallback.joined === true);
    guestFallback.joined = false;
  }
  // …also when the CTA resolved through another selector while "Switch here" is on the page
  {
    const SWITCH = googleAuthJoinCtaSelectors.find((s) => s.includes('Switch here'))!;
    const page = mockPage([...CTA_STRUCTURAL, googleNameInputSelectors[1], googleJoinButtonSelectors[0]]);
    const locator = page.locator;
    page.locator = (sel: string) => (sel === SWITCH ? { first: () => ({ isVisible: async () => true }) } : locator(sel));
    const err = await join(page).then(() => null, (e: unknown) => e);
    check('"Switch here" on the page, CTA found by the structural selector → still a guest', err === null
      && page.cookiesCleared === 1 && guestFallback.joined === true && !page.clicks.includes(CTA_STRUCTURAL[0]),
      `err ${err} clicks: ${page.clicks}`);
    guestFallback.joined = false;
  }

  // neu-meet patch: Google challenged the stored session and sent the bot to accounts.google.com, whose buttons the
  // structural CTA selector matches. The bot drops its copy of the session, goes back to the call, joins as a guest.
  {
    const SIGN_IN = 'https://accounts.google.com/v3/signin/confirmidentifier?continue=https://meet.google.com/abc-defg-hij';
    const LOBBY = 'https://meet.google.com/abc-defg-hij?hl=en';
    // what each page shows: Google's sign-in page only a button the structural CTA selector matches; the guest lobby
    // the name input and the guest's join button
    const onSignIn = [...CTA_STRUCTURAL];
    const onLobby = [googleNameInputSelectors[1], googleJoinButtonSelectors[0]];
    // `land` says where each visit ends up (Google redirects the first one, or every one)
    const challenged = (land: (visit: number) => string) => {
      const visible: string[] = [];
      const page = mockPage(visible);
      let url = '';
      const gotos: string[] = [];
      const show = (u: string) => { url = u; visible.splice(0, visible.length, ...(u.startsWith('https://accounts.google.com') ? onSignIn : onLobby)); };
      page.url = () => url;
      page.goto = async (u: string) => { gotos.push(u); show(land(gotos.length)); };
      return { page, gotos, show };
    };
    const asGuestRows = (label: string, page: any, gotos: string[], err: unknown) => {
      check(`${label} → joins as a guest (no error)`, err === null, String(err));
      check('…no button on the sign-in page clicked', !page.clicks.includes(CTA_STRUCTURAL[0]), `clicks: ${page.clicks}`);
      check('…its copy of the session dropped, back to the call', page.cookiesCleared === 1 && gotos.length === 2
        && gotos[1].startsWith('https://meet.google.com/abc-defg-hij'), `gotos: ${gotos}`);
      check('…name typed, asked to join by the guest button', page.fills[0] === 'Vexa Bot'
        && page.clicks.length === 1 && page.clicks[0] === googleJoinButtonSelectors[0], `fills: ${page.fills} clicks: ${page.clicks}`);
      check('…and on record, so the session is not saved back', guestFallback.joined === true);
      guestFallback.joined = false;
    };

    let t = challenged((visit) => (visit === 1 ? SIGN_IN : LOBBY));
    asGuestRows('sent to Google sign-in', t.page, t.gotos, await join(t.page).then(() => null, (e: unknown) => e));

    // the redirect comes after the lobby wait (the lobby showed first, the sign-in page by the time the CTA is found)
    t = challenged(() => LOBBY);
    const screenshot = t.page.screenshot;
    t.page.screenshot = async (o: any) => { if (String(o?.path).includes('auth-lobby') && t.gotos.length === 1) t.show(SIGN_IN); return screenshot(o); };
    asGuestRows('sent to Google sign-in after the lobby wait', t.page, t.gotos, await join(t.page).then(() => null, (e: unknown) => e));

    // sent to sign in again even with the session dropped: the join fails, Google's form is left alone
    t = challenged(() => SIGN_IN);
    let err = await join(t.page).then(() => null, (e: unknown) => e);
    check('sent to sign in again with no session → AdmissionError(join_failure)', err instanceof AdmissionError
      && err.outcome === 'join_failure', String(err));
    check('…nothing clicked or typed on the sign-in page', t.page.clicks.length === 0 && t.page.fills.length === 0,
      `fills: ${t.page.fills} clicks: ${t.page.clicks}`);
    check('…and on record, so the session is not saved back', guestFallback.joined === true);
    guestFallback.joined = false;

    // the way back to the call fails: still on record, so the cleared copy is not saved back
    t = challenged((visit) => (visit === 1 ? SIGN_IN : LOBBY));
    t.page.goto = async (u: string) => { t.gotos.push(u); if (t.gotos.length === 1) t.show(SIGN_IN); else throw new Error('net::ERR_ABORTED'); };
    err = await join(t.page).then(() => null, (e: unknown) => e);
    check('navigation back to the call fails → the join fails, and the session is not saved back',
      err !== null && guestFallback.joined === true, String(err));
    guestFallback.joined = false;
  }
  check('isGoogleSignInUrl: sign-in page yes, Meet lobby and junk no',
    isGoogleSignInUrl('https://accounts.google.com/v3/signin/confirmidentifier?x=1')
    && !isGoogleSignInUrl('https://meet.google.com/abc-defg-hij') && !isGoogleSignInUrl('not a url'));

  console.log('\n=== #757 — detection is structural: non-English lobby fixtures ===');
  console.log(`  (structural CTA selectors: ${CTA_STRUCTURAL.length}, structural probe selectors: ${PROBE_STRUCTURAL.length})`);
  // #856 reorder: exact English text leads (correct by construction once the UI
  // locale is pinned); the structural backstop is retained but LAST. The array
  // must still CONTAIN a structural selector so signed-out detection never fails
  // open on a lobby whose CTA the English literals miss.
  check('the CTA array retains a structural backstop, placed LAST (#856 order)',
    CTA_STRUCTURAL.length > 0
    && isEnglishLiteral(googleAuthJoinCtaSelectors[0])
    && !isEnglishLiteral(googleAuthJoinCtaSelectors[googleAuthJoinCtaSelectors.length - 1]));
  check('the probe array leads with structural selectors', PROBE_STRUCTURAL.length > 0 && !isEnglishLiteral(googleSignedOutLobbyProbeSelectors[0]));

  // 3. Signed-out NON-ENGLISH lobby: every English-literal selector misses;
  //    only structural selectors resolve. It is still seen as signed out, and (neu-meet patch) joins as a guest.
  {
    const page = mockPage([...CTA_STRUCTURAL, ...PROBE_STRUCTURAL]);
    const err = await join(page).then(() => null, (e: unknown) => e);
    check('signed-out non-English lobby → joins as a guest (no error)', err === null, String(err));
    check('…its name typed, asked to join once', page.fills[0] === 'Vexa Bot' && page.clicks.length === 1, `fills: ${page.fills} clicks: ${page.clicks}`);
    guestFallback.joined = false;
  }

  // 4. Signed-in non-English lobby, not pre-admitted → knock proceeds.
  {
    const page = mockPage([...CTA_STRUCTURAL]);
    const err = await join(page).then(() => null, (e: unknown) => e);
    check('signed-in non-English lobby → join proceeds', err === null, String(err));
    check('…and the CTA was clicked exactly once', page.clicks.length === 1, `clicks: ${page.clicks}`);
  }

  console.log('\n=== isGoogleSignedOutLobby unit rows ===');
  check('structural name input alone → signed-out', await isGoogleSignedOutLobby(mockPage(PROBE_STRUCTURAL)));
  check('English name input alone → signed-out', await isGoogleSignedOutLobby(mockPage(PROBE_ENGLISH)));
  check('no name input → NOT signed-out', !(await isGoogleSignedOutLobby(mockPage(CTA_STRUCTURAL))));

  // neu-meet patch: a guest Meet refuses (a 403 at join) ends the name-input wait with that reason, and the bot
  // never types its name into Meet's home page (seen live: its meeting-code box passed for the name field)
  console.log('\n=== neu-meet: guest join refused by Meet ===');
  {
    const guest = { platform: 'google_meet', authenticated: false, uiInteractionMode: 'synthetic' } as any;
    const lobby = 'https://meet.google.com/meet/abc-defg-hij?hl=en';
    const guestJoin = (page: any) => joinGoogleMeeting(page, 'https://meet.google.com/abc-defg-hij', 'Vexa Bot', guest)
      .then(() => null, (e: unknown) => e);
    let page = mockPage([googleJoinRefusedIndicators[0]], lobby);
    let err = await guestJoin(page);
    check("\"can't join this video call\" page → a refusal, which is knocked on again; name not typed",
      err instanceof GoogleJoinRefusedError && page.fills.length === 0, String(err));
    const [, source, flags] = googleJoinRefusedIndicators[0].match(/^text=\/(.*)\/(\w*)$/)!;
    const refusal = new RegExp(source, flags);
    check("the refusal selector matches both of Meet's wordings",
      ["You can't join this video call", 'You can’t join this call'].every((t) => refusal.test(t))
      && !refusal.test('Ready to join?'));
    page = mockPage([googleNameInputSelectors[1]], 'https://meet.google.com/landing?hl=en');
    err = await guestJoin(page);
    check("Meet's home page (no meeting code) → AdmissionError(join_failure), name not typed",
      err instanceof AdmissionError && err.outcome === 'join_failure' && page.fills.length === 0, String(err));
    page = mockPage([googleNameInputSelectors[0], googleJoinButtonSelectors[0]], lobby);
    err = await guestJoin(page);
    check('the guest lobby → name typed, asked to join', err === null && page.fills[0] === 'Vexa Bot'
      && page.clicks.includes(googleJoinButtonSelectors[0]), String(err));
  }

  // neu-meet patch: "Continue as guest" comes before the name field. Only the press brings the lobby.
  console.log('\n=== neu-meet: the "Continue as guest" step ===');
  {
    const STEP = googleContinueAsGuestSelectors[0];
    // the structural join selector matches the step's button too
    const guestStep = () => {
      const visible = [STEP, ...CTA_STRUCTURAL];
      const page = mockPage(visible);
      const locator = page.locator;
      page.locator = (sel: string) => {
        const first = locator(sel).first();
        return { first: () => ({ ...first, elementHandle: async () => {
          const h = await first.elementHandle();
          return h && { ...h, click: async () => {
            await h.click();
            if (sel === STEP) visible.splice(0, visible.length, googleNameInputSelectors[0], googleJoinButtonSelectors[0]);
          } };
        } }) };
      };
      return page;
    };
    for (const authenticated of [false, true]) {
      const page = guestStep();
      const err = await joinGoogleMeeting(page, 'https://meet.google.com/abc-defg-hij', 'Vexa Bot', { ...authConfig, authenticated })
        .then(() => null, (e: unknown) => e);
      const who = authenticated ? 'a signed-in bot whose session lapsed' : 'a guest bot';
      check(`${who} presses it once, types its name, asks to join`, err === null && page.fills[0] === 'Vexa Bot'
        && page.clicks.join() === [STEP, googleJoinButtonSelectors[0]].join(), `${err} fills: ${page.fills} clicks: ${page.clicks}`);
      check('…on record as a guest only when it was meant to be signed in', guestFallback.joined === authenticated);
      guestFallback.joined = false;
    }
  }

  // neu-meet patch: Meet refuses the account every time and lets a guest in. Driven through joinMeeting, knocks and all.
  console.log('\n=== neu-meet: a refused account knocks as a guest ===');
  {
    const REFUSED = googleJoinRefusedIndicators[0];
    const IN_CALL = 'button[aria-label*="Share screen"]';
    // `refuses(knock, signedIn)`: what Meet does with each visit; otherwise it shows a guest lobby that lets the bot in
    const meet = (refuses: (knock: number, signedIn: boolean) => boolean) => {
      const visible: string[] = [];
      const page = mockPage(visible);
      const knocks: boolean[] = [];
      page.goto = async () => {
        const signedIn = page.cookiesCleared === 0;
        knocks.push(signedIn);
        visible.splice(0, visible.length, ...(refuses(knocks.length, signedIn) ? [REFUSED]
          : [...(signedIn ? [] : [googleNameInputSelectors[0]]), googleJoinButtonSelectors[1], IN_CALL]));
      };
      const locator = page.locator;
      page.locator = (sel: string) => ({ count: async () => 0, first: () => ({ ...locator(sel).first(), getAttribute: async () => null }) });
      page.knocks = knocks;
      return page;
    };
    const run = async (page: any, authenticated = true) => {
      guestFallback.joined = false;
      meetingReached.yes = false;
      const got = await joinMeeting(page, { meetingUrl: 'https://meet.google.com/abc-defg-hij', botName: 'Vexa Bot', authenticated,
        uiInteractionMode: 'synthetic', waitingRoomTimeoutMs: 60_000 }).catch((e) => e);
      return { got, knocks: page.knocks.map((s: boolean) => (s ? 'account' : 'guest')).join(), guest: guestFallback.joined, reached: meetingReached.yes };
    };
    let r = await run(meet((_, signedIn) => signedIn));
    check('the account always refused → in as a guest on knock 3', r.got.admitted === true && r.knocks === 'account,account,guest', JSON.stringify(r));
    check('…on record, so the session is not saved back', r.guest === true && r.reached === true);
    r = await run(meet((knock) => knock === 1));
    check('the account refused once → in as itself on knock 2', r.got.admitted === true && r.knocks === 'account,account' && !r.guest, JSON.stringify(r));
    r = await run(meet(() => true));
    check('everyone refused → two knocks each, then the refusal', r.got instanceof GoogleJoinRefusedError
      && r.knocks === 'account,account,guest,guest' && !r.reached, `${r.got} ${r.knocks}`);
    const guest = meet(() => true);
    r = await run(guest, false);
    check('a guest bot refused → three knocks, as before', r.got instanceof GoogleJoinRefusedError && guest.knocks.length === 3 && !r.guest, `${r.got}`);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
