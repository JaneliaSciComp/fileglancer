import { expect, test } from '../fixtures/fileglancer-fixture';
import { ZARR_TEST_FILE_INFO } from '../mocks/zarrDirs';

// The test server's Neuroglancer is cross-origin, so the viewer cannot be
// edited here: the "Saved" status and Take snapshot are covered by unit tests.
test.describe('Scratch View link', () => {
  test.setTimeout(60_000);

  test('opening a dataset creates a scratch View whose link reopens in a fresh tab', async ({
    fileglancerPage: page,
    context
  }) => {
    await page
      .getByRole('link', { name: ZARR_TEST_FILE_INFO.v3_ome.dirname })
      .click();
    await expect(page.getByText('zarr.json')).toBeVisible();

    await page.getByAltText(/neuroglancer/i).click();
    const dialog = page.getByRole('dialog');
    const confirm = dialog.getByRole('button', {
      name: /continue/i
    });
    const tabPromise = context.waitForEvent('page');
    await expect(confirm).toBeVisible();
    await confirm.click();

    const first = await tabPromise;
    await first.waitForURL(/\/view\/[^/]+$/, { timeout: 20000 });
    const viewUrl = first.url();
    expect(viewUrl).not.toContain('/view/new');

    // A fresh tab at the same URL loads the View, not /ngviews.
    const second = await context.newPage();
    await second.goto(viewUrl, { waitUntil: 'domcontentloaded' });
    await expect(second).toHaveURL(viewUrl);
    await expect(
      second.getByRole('button', { name: /snapshots/i })
    ).toBeVisible({ timeout: 20000 });

    // The View is listed as scratch until a snapshot is taken.
    await page.goto('/ngviews', { waitUntil: 'domcontentloaded' });
    await page.getByRole('tab', { name: /^Scratch \(/ }).click();
    await expect(
      page.getByText(
        'Views with no snapshots. Fileglancer deletes each one 30 days after its last change. To keep a View, open it and take a snapshot.'
      )
    ).toBeVisible();
  });
});
