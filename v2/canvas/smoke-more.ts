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

/** Opens the full list of states. */
export async function chooseStates(page: Page) {
  await page.getByRole('button', { name: /^Task state:/ }).click();
  await page.getByRole('button', { name: 'Choose states…' }).click();
  await page.locator('.state-overlay').waitFor();
}

/** Opens Manage in the open space menu and uses something in it. */
export async function manage(page: Page, name: string) {
  await page.getByRole('button', { name: 'Manage', exact: true }).click();
  await page.getByRole('dialog', { name: 'Manage spaces' }).getByRole('button', { name, exact: true }).click();
}
