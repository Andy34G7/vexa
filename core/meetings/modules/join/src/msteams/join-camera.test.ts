/**
 * neu-meet patch: the Teams pre-join camera. It is turned off as upstream does; setTeamsPrejoinCamera(keepOn) can
 * leave it on for the logo frame (VEXA_BOT_LOGO_FILE), but teamsPrejoinKeepsCamera says no on Teams for now (its
 * media session failed with the camera on), and nothing ever presses a "turn off" button when it is kept on. Fabricated page: it records every click by the selector it was aimed at.
 *
 * Run: npx tsx src/msteams/join-camera.test.ts
 */
import { setTeamsPrejoinCamera, teamsPrejoinKeepsCamera } from './join';
import { teamsCameraButtonSelectors, teamsCameraTurnOnSelectors } from './selectors';

let passed = 0, failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name}${detail ? ` - ${detail}` : ''}`); failed++; }
}

/** A pre-join page whose camera is on or off. Only the button that matches the camera's state exists. */
function fakePrejoin(cameraOn: boolean) {
  const clicks: string[] = [];
  const turnOnSel = teamsCameraTurnOnSelectors.join(', ');
  const exists = (sel: string) => (cameraOn ? sel === teamsCameraButtonSelectors[0] : sel === turnOnSel);
  const locator = (sel: string): any => ({
    first: () => locator(sel),
    waitFor: async () => { if (!exists(sel)) throw new Error('timeout'); },
    click: async () => { clicks.push(sel); },
  });
  return { page: { locator } as any, clicks };
}

(async () => {
  console.log('\n=== Teams pre-join camera ===');
  const offStyle = (sel: string) => /Turn (off|camera off|video off)/.test(sel);

  let p = fakePrejoin(true);
  await setTeamsPrejoinCamera(p.page, false);
  check('no logo: a camera that is on is turned off (upstream behaviour)',
    p.clicks.length === 1 && p.clicks[0] === teamsCameraButtonSelectors[0], JSON.stringify(p.clicks));

  p = fakePrejoin(true);
  await setTeamsPrejoinCamera(p.page, true);
  check('test_prejoin_keeps_camera_on_when_logo_set: camera on, nothing pressed', p.clicks.length === 0, JSON.stringify(p.clicks));

  p = fakePrejoin(false);
  await setTeamsPrejoinCamera(p.page, true);
  check('logo: camera found off is turned on, never a turn-off button',
    p.clicks.length === 1 && !offStyle(p.clicks[0]), JSON.stringify(p.clicks));

  check('test_teams_prejoin_camera_off_even_with_the_logo_env: the logo env does not keep the Teams camera on',
    !teamsPrejoinKeepsCamera({ VEXA_BOT_LOGO_FILE: '/app/neu-logo.y4m' }) && !teamsPrejoinKeepsCamera({}));

  check('the turn-on selectors name only turn-on labels', teamsCameraTurnOnSelectors.every((s) => !offStyle(s)));

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed) process.exit(1);
})();
