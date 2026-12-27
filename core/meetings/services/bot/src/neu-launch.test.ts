/**
 * neu-meet patch: a stored profile that won't open costs the call nothing, and only a session known to work is saved
 * over the shared one (see neu-launch.ts). No browser.
 * Run: npx tsx src/neu-launch.test.ts
 */
import { guestFallback, meetingReached } from '@vexa/join';
import { openProfile, whyNotSaved } from './neu-launch.js';

let failed = 0;
const check = (name: string, cond: boolean, detail = '') => {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond ? '' : '  — ' + detail}`);
  if (!cond) failed++;
};
const crash = new Error('browserType.launchPersistentContext: Target page, context or browser has been closed\nBrowser logs: …');

async function main() {
  let dirs: string[] = [], logs: string[] = [];
  const launch = (fails: string[]) => async (dir: string) => {
    dirs.push(dir);
    if (fails.includes(dir)) throw crash;
    return `session@${dir}`;
  };
  const log = (m: string) => logs.push(m);

  let r = await openProfile(launch([]), { dataDir: '/restored', authenticated: true }, () => '/fresh', log);
  check('opens: the restored profile, once', r.restored && r.session === 'session@/restored' && dirs.join() === '/restored', dirs.join());

  dirs = []; logs = [];
  r = await openProfile(launch(['/restored']), { dataDir: '/restored', authenticated: true }, () => '/fresh', log);
  check('crashes: opens an empty profile instead', !r.restored && r.session === 'session@/fresh' && dirs.join() === '/restored,/fresh', dirs.join());
  check('crashes: says so, in one line, as SIGNED OUT', logs.length === 1 && logs[0].includes('SIGNED OUT') && !logs[0].includes('\n'), logs.join('|'));

  dirs = [];
  let thrown: unknown = null;
  await openProfile(launch(['/p']), { dataDir: '/p', authenticated: false }, () => '/fresh', log).catch((e) => { thrown = e; });
  check('a guest bot: the crash stays a failure (nothing to fall back to)', thrown === crash && dirs.join() === '/p', dirs.join());

  thrown = null;
  await openProfile(launch(['/restored', '/fresh']), { dataDir: '/restored', authenticated: true }, () => '/fresh', log)
    .catch((e) => { thrown = e; });
  check('the empty profile crashing too: a failure', thrown === crash);

  const saved = (reached: boolean, guest: boolean, changed = false) => {
    meetingReached.yes = reached;
    guestFallback.joined = guest;
    return whyNotSaved(() => changed);
  };
  check('in the waiting room or the call, signed in: saved', saved(true, false) === null);
  check('never got there (a sign-in page, an error): not saved', /reached neither/.test(saved(false, false) ?? ''));
  check('in the call as a guest after all: not saved', /guest/.test(saved(true, true) ?? ''));
  check('the durable copy changed meanwhile: not saved', /changed/.test(saved(true, false, true) ?? ''));

  console.log(failed ? `\n${failed} FAILED` : '\nall passed');
  process.exit(failed ? 1 : 0);
}
main();
