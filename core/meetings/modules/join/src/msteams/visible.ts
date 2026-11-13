import { Page } from "playwright";

// neu-meet patch: the first of these selectors that is visible, or null. Shared by the Teams removal and refusal
// checks. An unreadable selector is not evidence: it is skipped and the others still run.
export async function firstVisible(page: Page, selectors: string[]): Promise<string | null> {
  for (const selector of selectors) {
    try {
      if (await page.locator(selector).first().isVisible()) return selector;
    } catch (e) {
      continue;
    }
  }
  return null;
}
