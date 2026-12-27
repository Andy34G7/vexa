import { guestFallback, meetingReached } from '@vexa/join';

/**
 * neu-meet patch: a signed-in bot whose stored browser profile won't open joins as a guest instead of failing.
 *
 * Seen live on 2026-11-16: a profile saved by Chrome 156 (`make login` on a newer browser) crashed this image's
 * Chromium 141 at launch (SIGTRAP), so every bot exited before it reached the meeting. An empty profile opens; the
 * join's signed-out check (guest-when-signed-out) then types the bot's name and asks to join as a guest.
 */
export async function openProfile<T>(
  launch: (dataDir: string) => Promise<T>,
  restored: { dataDir: string; authenticated: boolean },
  freshDir: () => string,
  log: (m: string) => void = (m) => console.log(m),  // stdout, as join's own SIGNED OUT line: one grep finds both
): Promise<{ session: T; restored: boolean }> {
  try {
    return { session: await launch(restored.dataDir), restored: true };
  } catch (e) {
    if (!restored.authenticated) throw e;
    log(`[bot] ⚠️ SIGNED OUT: the stored session's browser profile would not open (${String(e).split('\n')[0]}). ` +
      'Joining as a guest. Run `make login` again with this bot image.');
    return { session: await launch(freshDir()), restored: false };
  }
}

/**
 * neu-meet patch: why this bot must not save its copy of the shared Google session at the end, or null when it may.
 * Its copy would replace the durable one for every later bot, so only a copy known to be good goes back.
 */
export function whyNotSaved(durableCopyChanged: () => boolean): string | null {
  // signed out, or the account already in the call, or refused. The fault may be this copy's alone (a restore that
  // came down incomplete), with the durable one still good
  if (guestFallback.joined) return 'this bot joined as a guest';
  // stopped on a page before the waiting room (a sign-in page, an error): nothing shows the session still works
  if (!meetingReached.yes) return 'this bot reached neither the waiting room nor the call';
  // only over the copy this bot restored. The bots of a deployment share the session, and one that has been in a call
  // for an hour would otherwise put its hour-old copy over what a bot that left since, or a fresh `make login`, stored
  if (durableCopyChanged()) return 'the durable copy changed since this bot restored it';
  return null;
}
