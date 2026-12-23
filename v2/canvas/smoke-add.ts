import type { Page } from 'playwright';

/** Types in the box of the open task and picks a choice, on a desktop or a phone. */
export async function add(page: Page, text: string, choice: string | RegExp) {
  const box = page.getByRole('combobox', { name: 'Add to this task' });
  const place = page.locator('#add-anything');
  await place.waitFor();
  if (!await box.count()) await place.click();
  await box.fill(text);
  await page.getByRole('listbox', { name: 'What to add' }).getByRole('option').filter({ hasText: choice }).first().click();
  const sheet = page.locator('.add-sheet');
  if (await sheet.count()) await sheet.getByRole('button', { name: 'Close' }).click();
}
