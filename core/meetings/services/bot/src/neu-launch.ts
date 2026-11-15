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
