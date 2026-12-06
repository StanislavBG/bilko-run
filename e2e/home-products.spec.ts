/**
 * Home hero "Live now" block: the 4 live products sit on the first screen,
 * one button each, and lead the radar's project list.
 */
import { test, expect, type Page } from '@playwright/test';

const errors = new WeakMap<Page, string[]>();

test.beforeEach(({ page }) => {
  const list: string[] = [];
  errors.set(page, list);
  page.on('console', msg => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    // The dev server has no API/Clerk backend: failed resource loads are environmental, not page bugs.
    if (/Failed to load resource|\/api\/|clerk/i.test(text)) return;
    list.push(text);
  });
  page.on('pageerror', err => list.push(`pageerror: ${err.message}`));
});

test.afterEach(({ page }) => {
  expect(errors.get(page) ?? []).toEqual([]);
});

const PRODUCTS = [
  { name: 'Session Manager', href: '/products/session-manager', cta: 'Try it free', track: 'home-product-session-manager' },
  { name: 'Git Viewer', href: '/projects/git-viewer/', cta: 'Make your portfolio', track: 'home-product-git-viewer' },
  { name: 'Launch Kit', href: '/projects/launch-kit/', cta: 'Get the kit', track: 'home-product-launch-kit' },
  { name: 'Human For Hire', href: '/book', cta: 'Want to chat? Book a free consultation.', track: 'home-product-human-for-hire' },
];
const NO_PRICE = /\$|\d\s*\/\s*h|per hour|\bprice\b|\bpaid\b|\brate\b/i;

const H = 3600000;
const T = Date.now() + 3 * 24 * H;
async function mockSlots(page: Page) {
  await page.route('**/api/services/human-for-hire/slots', r => r.fulfill({
    status: 200,
    json: { timeZone: 'America/Los_Angeles', durationMinutes: 60, slots: [{ startMs: T, endMs: T + H }], taken: [] },
  }));
}

for (const vp of [{ width: 1280, height: 720 }, { width: 390, height: 844 }]) {
  test(`live products are on the first screen at ${vp.width}x${vp.height}`, async ({ page }) => {
    await page.setViewportSize(vp);
    await page.goto('/');
    const live = page.locator('section.hr-live[aria-label="Live products"]');
    const links = live.locator('a');
    await expect(links).toHaveCount(4);
    const heroBox = await page.locator('.hr-hero').boundingBox();
    expect(heroBox).not.toBeNull();
    for (const [i, p] of PRODUCTS.entries()) {
      const a = links.nth(i);
      await expect(a).toHaveText(p.cta);
      await expect(a).toHaveAttribute('href', p.href);
      await expect(a).toHaveAttribute('data-track', p.track);
      await expect(a).not.toHaveAttribute('data-home-flip', /.*/);
      await expect(live.locator('.hr-live-row').nth(i).locator('.hr-live-name')).toHaveText(p.name);
      await expect(a).toBeInViewport({ ratio: 1 });
      const b = await a.boundingBox();
      expect(b!.y + b!.height).toBeLessThanOrEqual(heroBox!.y + heroBox!.height);
    }
    await expect(live.locator('.hr-live-row').nth(3)).not.toHaveText(NO_PRICE);
    if (vp.width === 390) {
      for (const row of await live.locator('.hr-live-row').all()) {
        expect((await row.boundingBox())!.height).toBeLessThanOrEqual(88);
      }
      const ok = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      expect(ok).toBe(true);
    }
  });
}

test('projects sector lists the live products first', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/');
  await page.locator('a[data-track="home-sector-projects"]').hover();
  await expect(page.locator('.hr-readout-name')).toHaveText('Projects');
  const names = page.locator('.hr-item .hr-item-name');
  await expect(names.nth(3)).toBeVisible();
  expect((await names.allTextContents()).slice(0, 4)).toEqual(['Session Manager', 'Git Viewer', 'Launch Kit', 'Human For Hire']);
});

test('Session Manager button lands on its product page', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/');
  await page.locator('a[data-track="home-product-session-manager"]').click();
  await expect(page).toHaveURL(/\/products\/session-manager$/);
});

test('Human For Hire button lands on /book', async ({ page }) => {
  await mockSlots(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.locator('a[data-track="home-product-human-for-hire"]').click();
  await expect(page).toHaveURL(/\/book$/);
});
