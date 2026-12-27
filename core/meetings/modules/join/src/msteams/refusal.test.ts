/**
 * neu-meet patch: Teams refusing the join (refusal.ts). A host's denial is final; Teams or the network failing the
 * knock is knocked on again, up to TEAMS_JOIN_MAX_KNOCKS times within the lobby budget; copy nobody listed is final.
 * Fabricated pages (visible selectors) and a fake knock; no browser.
 *
 * Run: npx tsx src/msteams/refusal.test.ts
 */
import {
  classifyTeamsRefusal, knockUntilTeamsAccepts, TeamsJoinRefusedError, TEAMS_JOIN_MAX_KNOCKS, TEAMS_JOIN_REFUSED,
} from './refusal';
import { rejoinTeams } from './join';
import { waitForTeamsMeetingAdmission } from './admission';
import { AdmissionError } from '../shared/admission';
import { resetEscalation } from '../shared/escalation';
import { teamsHostDenialIndicators, teamsTransientFailureIndicators } from './selectors';

let passed = 0, failed = 0;
function check(name: string, ok: boolean, detail?: string) {
  if (ok) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name}${detail ? ` (${detail})` : ''}`); failed++; }
}

/** A page whose world is the set of currently-visible selectors. */
function pageWith(visible: (sel: string) => boolean): any {
  const locator = (sel: string): any => ({
    first: () => locator(sel),
    isVisible: async () => visible(sel),
    click: async () => {},
    getByRole: () => locator(`role:${sel}`),
  });
  return { locator, waitForTimeout: async () => {}, getByRole: () => locator('role') };
}
const showing = (...sels: string[]) => pageWith((s) => sels.includes(s));
const DENIED = 'text=Sorry, but you were denied';
const UNABLE = 'text=Unable to join';
const refused = () => new TeamsJoinRefusedError('Teams showed "Unable to join"');
const page: any = {};

async function outcomeOf(run: Promise<unknown>): Promise<string> {
  try { await run; return 'resolved'; }
  catch (e: any) { return e instanceof TeamsJoinRefusedError ? 'TeamsJoinRefusedError' : e instanceof AdmissionError ? `AdmissionError:${e.outcome}` : `Error:${e.message}`; }
}

(async () => {
  console.log('\n=== what the page shows ===');
  check('host denial text -> denial', (await classifyTeamsRefusal(showing(DENIED)))?.kind === 'denial');
  for (const sel of teamsHostDenialIndicators) {
    check(`every host-denial indicator is a denial: ${sel}`, (await classifyTeamsRefusal(showing(sel)))?.kind === 'denial');
  }
  for (const sel of teamsTransientFailureIndicators) {
    check(`every transient indicator is transient: ${sel}`, (await classifyTeamsRefusal(showing(sel)))?.kind === 'transient');
  }
  check('both showing -> the denial wins (never knock on a possible host denial)',
    (await classifyTeamsRefusal(showing(UNABLE, DENIED)))?.kind === 'denial');
  check('test_unknown_text_is_final: copy nobody listed is not read as transient',
    (await classifyTeamsRefusal(showing('text=Something we have never seen', '[role="dialog"]:has-text("sorry")'))) === null);
  check('nothing showing -> null', (await classifyTeamsRefusal(showing())) === null);
  const ev = (await classifyTeamsRefusal(showing(UNABLE)))?.evidence;
  check('the evidence quotes the words Teams showed', ev === 'Teams showed "Unable to join"', String(ev));

  console.log('\n=== knockUntilTeamsAccepts ===');
  {
    let knocks = 0;
    const got = await knockUntilTeamsAccepts(60_000, async () => { knocks++; if (knocks < 3) throw refused(); return true; });
    check('refused twice, then admitted -> admitted on knock 3', got === true && knocks === 3, `got=${got} knocks=${knocks}`);
  }
  {
    let knocks = 0;
    const attempts: number[] = [];
    const err = await knockUntilTeamsAccepts(60_000, async (_r, attempt) => { knocks++; attempts.push(attempt); throw refused(); }).catch((e) => e);
    check(`test_transient_failure_is_retried_up_to_three_times: stops after ${TEAMS_JOIN_MAX_KNOCKS}`,
      knocks === TEAMS_JOIN_MAX_KNOCKS && attempts.join() === '1,2,3', `knocks=${knocks}`);
    check('... then a typed denial', err instanceof TeamsJoinRefusedError && err.outcome === 'denial', String(err));
    check('... whose message names the refusal and the knock count',
      err?.message?.startsWith(`${TEAMS_JOIN_REFUSED}: Microsoft Teams refused the join on 3 of 3 knocks`)
      && err.message.includes('Teams showed "Unable to join"'), err?.message);
  }
  for (const [label, e] of [
    ['host denial', new AdmissionError('denial', 'Bot admission was rejected by meeting admin')],
    ['lobby timeout', new AdmissionError('lobby_timeout', 'still in the waiting room')],
    ['crash', new Error('Target page, context or browser has been closed')],
  ] as const) {
    let knocks = 0;
    const err = await knockUntilTeamsAccepts(60_000, async () => { knocks++; throw e; }).catch((x) => x);
    check(`test_host_denial_is_not_retried: ${label} -> one knock, error passed through unchanged`, knocks === 1 && err === e, `knocks=${knocks}`);
  }
  {
    let clock = 0;
    const budgets: number[] = [];
    const err = await knockUntilTeamsAccepts(30_000, async (remaining) => {
      budgets.push(remaining);
      clock += 20_000;
      throw refused();
    }, () => clock).catch((x) => x);
    check('test_retries_never_extend_the_lobby_budget: a re-knock gets what is left, not a fresh budget',
      budgets[0] === 30_000 && budgets[1] === 10_000, JSON.stringify(budgets));
    check('... and the loop stops when the budget is spent', budgets.length === 2 && err instanceof TeamsJoinRefusedError, `knocks=${budgets.length}`);
    check('... naming the knocks it made', /on 2 of 2 knocks/.test(err.message), err.message);
  }
  {
    let knocks = 0;
    const got = await knockUntilTeamsAccepts(60_000, async () => { knocks++; return true; });
    check('admitted on knock 1 -> one knock', got === true && knocks === 1, `knocks=${knocks}`);
  }

  console.log('\n=== the admission wait stops on a refusal ===');
  const cfg: any = {};
  {
    resetEscalation();
    // The pre-join "Join now" button is still up behind the failure, which reads as a lobby: the wait must not spin.
    const got = await outcomeOf(waitForTeamsMeetingAdmission(showing(UNABLE, 'button:has-text("Join now")'), 60_000, cfg));
    check('"Unable to join" over the pre-join -> TeamsJoinRefusedError (the knock loop re-knocks), not a lobby wait',
      got === 'TeamsJoinRefusedError', got);
  }
  {
    resetEscalation();
    let polls = 0;
    const lobby = 'Someone will let you in shortly';
    const p = pageWith((sel) => {
      const denied = polls > 6;
      if (sel.includes(lobby)) { polls++; return !denied; }
      return denied && sel === DENIED;
    });
    const got = await outcomeOf(waitForTeamsMeetingAdmission(p, 60_000, cfg));
    check('a host denial after the lobby -> AdmissionError:denial, not retried', got === 'AdmissionError:denial', got);
  }
  {
    resetEscalation();
    let polls = 0;
    const lobby = 'Someone will let you in shortly';
    const p = pageWith((sel) => {
      const failed = polls > 6;
      if (sel.includes(lobby)) { polls++; return !failed; }
      return failed && sel === UNABLE;
    });
    const got = await outcomeOf(waitForTeamsMeetingAdmission(p, 60_000, cfg));
    check('a transient failure once the lobby is gone -> TeamsJoinRefusedError', got === 'TeamsJoinRefusedError', got);
  }

  {
    resetEscalation();
    // An unrelated dialog with "failed" in it (a fake-device camera failure) while the lobby wait runs: it is no
    // refusal, so the wait ends the way a lobby ends (here: admitted, the lobby text gone) and nothing is knocked again.
    const FAILED_DIALOG = '[role="dialog"]:has-text("failed")';
    let knocks = 0, polls = 0;
    const p = pageWith((sel) => {
      if (sel.includes('Someone will let you in shortly')) return ++polls < 8;
      return sel.includes('has-text("failed")');
    });
    const got = await outcomeOf(knockUntilTeamsAccepts(60_000, async () => { knocks++; return waitForTeamsMeetingAdmission(p, 60_000, cfg); }));
    check('test_unrelated_failed_dialog_in_the_lobby_gives_no_rejoin: no refusal error, one knock',
      got === 'resolved' && knocks === 1, `${got} knocks=${knocks}`);
    check('... and a "failed" dialog is not a refusal of either kind', (await classifyTeamsRefusal(showing(FAILED_DIALOG))) === null);
  }

  console.log('\n=== rejoinTeams: the later knocks ===');
  {
    // The refusal text is still up and so is "Join now": every knock navigates again (as Meet's does) instead of
    // pressing Join now on the failed page, which would leave knocks 2 and 3 starting on the old refusal text.
    const clicks: string[] = [];
    const navigated: string[] = [];
    const locator = (sel: string): any => ({
      first: () => locator(sel),
      isVisible: async () => sel === UNABLE || sel.includes('Join now') || sel.startsWith('role'),
      click: async () => { clicks.push(sel); },
      waitFor: async () => { throw new Error('absent'); },
      getByRole: () => locator('role'),
    });
    const p: any = {
      locator, waitForTimeout: async () => {}, goto: async (u: string) => { navigated.push(u); },
      url: () => 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    };
    await rejoinTeams(p, 'https://teams.microsoft.com/meet/1', 'Bot', {} as any).catch(() => {});
    check('test_rejoin_navigates_again_while_the_refusal_is_still_up: navigated once, nothing pressed on the failed page',
      navigated.length === 1 && navigated[0].includes('teams.microsoft.com') && clicks.length === 0, JSON.stringify({ clicks, navigated }));
  }
  {
    // a host's denial on screen by the time of the re-knock: final, the page is not reloaded over it
    const clicks: string[] = [];
    const locator = (sel: string): any => ({
      first: () => locator(sel),
      isVisible: async () => sel === DENIED || sel.includes('Join now') || sel.startsWith('role'),
      click: async () => { clicks.push(sel); },
      getByRole: () => locator('role'),
    });
    const p: any = { locator, waitForTimeout: async () => {}, goto: async () => { clicks.push('goto'); }, url: () => 'https://x' };
    const got = await outcomeOf(rejoinTeams(p, 'https://teams.microsoft.com/meet/1', 'Bot', {} as any));
    check('rejoinTeams bails on a host denial before navigating or pressing anything',
      got === 'AdmissionError:denial' && clicks.length === 0, `${got} ${JSON.stringify(clicks)}`);
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
