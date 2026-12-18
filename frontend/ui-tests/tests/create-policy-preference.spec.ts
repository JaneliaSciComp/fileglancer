import { statSync } from 'fs';
import { join } from 'path';

import { expect, test } from '../fixtures/fileglancer-fixture';
import type { Page, Request } from '@playwright/test';

const LABEL = 'Make files and folders I create group-writable';
const HEADER = 'fileglancer-create-policy';

async function setSwitch(page: Page, on: boolean) {
  await page.goto('/preferences', { waitUntil: 'networkidle' });
  const groupWritable = page.getByLabel(LABEL);
  // Wait for the stored state to load before toggling.
  if (on) {
    await expect(groupWritable).not.toBeChecked();
  } else {
    await expect(groupWritable).toBeChecked();
  }
  await groupWritable.click();
  if (on) {
    await expect(groupWritable).toBeChecked();
  } else {
    await expect(groupWritable).not.toBeChecked();
  }
}

// Create a folder through the toolbar and return the request that created it.
async function createFolder(page: Page, name: string): Promise<Request> {
  await page.getByRole('button', { name: /new folder/i }).click();
  await page.getByRole('textbox', { name: /Create a new folder/i }).fill(name);
  const created = page.waitForRequest(
    request =>
      request.method() === 'POST' && request.url().includes('/api/files/')
  );
  await page
    .getByRole('button', { name: /submit/i })
    .filter({ hasNotText: /cancel/i })
    .click();
  const request = await created;
  await expect(page.getByText(name)).toBeVisible({ timeout: 10000 });
  return request;
}

test.describe('Create policy preference', () => {
  test('the switch decides whether new folders are group-writable', async ({
    fileglancerPage: page,
    testDir
  }) => {
    test.setTimeout(120_000);
    await expect(page.getByText('f1', { exact: true })).toBeVisible();
    const browseUrl = page.url();

    // The server runs with umask 022 (playwright.config.js), so group write
    // comes from the policy alone.
    const groupWrite = (name: string) =>
      statSync(join(global.testTempDir, 'scratch', testDir, name)).mode & 0o020;

    // Off by default: no header, no group write.
    const before = await createFolder(page, 'before');
    expect(before.headers()).not.toHaveProperty(HEADER);
    expect(groupWrite('before')).toBe(0);

    // On: the header is sent and the folder gets group write.
    await setSwitch(page, true);
    await page.goto(browseUrl);
    const shared = await createFolder(page, 'shared');
    expect(shared.headers()[HEADER]).toBe('group-writable');
    expect(groupWrite('shared')).toBe(0o020);

    // Off again: the next request carries no header.
    await setSwitch(page, false);
    await page.goto(browseUrl);
    const after = await createFolder(page, 'after');
    expect(after.headers()).not.toHaveProperty(HEADER);
    expect(groupWrite('after')).toBe(0);
  });
});
