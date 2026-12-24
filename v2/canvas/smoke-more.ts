import type { Page } from 'playwright';

/** Uses something in More options. */
export async function more(page: Page, name: string | RegExp) {
  await page.getByRole('button', { name: 'More options' }).click();
  await page.locator('.overflow-overlay').getByRole('button', { name, exact: true }).click();
}

/** The number of this tab. A phone shows it in More options. */
export async function canvasNumber(page: Page) {
  const button = page.getByRole('button', { name: 'More options' });
  await button.waitFor();
  const phone = await page.locator('.phone-bar').count();
  if (phone) await button.click();
  const number = await page.locator('.canvas-number[data-number]').getAttribute('data-number');
  if (phone) {
    await page.keyboard.press('Escape');
    await page.locator('.overflow-overlay').waitFor({ state: 'detached' });
  }
  return number!;
}
