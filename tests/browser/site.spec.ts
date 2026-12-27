import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { buildSite } from '../../scripts/build-site.mjs';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};

const LOCALE_EXPECTATIONS = [
  { route: '/', lang: 'ja', stageWidth: 836 },
  { route: '/th/', lang: 'th', stageWidth: 1010 },
  { route: '/en/', lang: 'en', stageWidth: 1010 },
] as const;

let tempDir = '';
let server: Server | undefined;
let siteOrigin = '';

async function blockExternalRequests(page: Page) {
  const external: string[] = [];
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== siteOrigin) {
      external.push(url.href);
      await route.abort();
    } else {
      await route.continue();
    }
  });
  return external;
}

async function waitForImagesAndAnimations(page: Page) {
  await page.waitForFunction(() =>
    Array.from(document.images).every((img) => img.complete && img.naturalWidth > 0),
  );
  await page.evaluate(async () => {
    await Promise.allSettled(document.getAnimations().map((animation) => animation.finished));
  });
}

async function measureHorizontalOverflow(page: Page) {
  return page.evaluate(() =>
    Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
  );
}

test.beforeAll(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), 'flowslate-site-browser-'));
  await buildSite(process.cwd(), { outDir: tempDir });

  server = createServer(async (req, res) => {
    try {
      const requestPath = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
      const relative = requestPath.endsWith('/') ? `${requestPath}index.html` : requestPath;
      const resolved = path.resolve(tempDir, `.${relative}`);
      if (!resolved.startsWith(tempDir + path.sep)) {
        res.writeHead(403).end();
        return;
      }
      const body = await readFile(resolved);
      const ext = path.extname(resolved).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
        'Content-Length': body.length,
      });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as AddressInfo;
  siteOrigin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  if (server) {
    server.closeAllConnections();
    server.close();
  }
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
  }
});

for (const { route, lang, stageWidth } of LOCALE_EXPECTATIONS) {
  test(`static site layout, assets, responsiveness, and WCAG 2.1 AA in ${lang}`, async ({
    page,
  }) => {
    const external = await blockExternalRequests(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${siteOrigin}${route}`);
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    await waitForImagesAndAnimations(page);

    const decodedCount = await page.evaluate(
      () =>
        Array.from(document.images).filter((img) => img.complete && img.naturalWidth > 0).length,
    );
    const totalImages = await page.locator('img').count();
    expect(totalImages).toBeGreaterThan(0);
    expect(decodedCount).toBe(totalImages);

    expect(await measureHorizontalOverflow(page)).toBe(0);

    const stageBox = await page.locator('.stage').boundingBox();
    const dlBox = await page.locator('.download').boundingBox();
    expect(stageBox).not.toBeNull();
    expect(dlBox).not.toBeNull();
    if (stageBox && dlBox) {
      expect(Math.round(stageBox.width)).toBe(stageWidth);
      expect(Math.round(dlBox.width)).toBe(372);
      const stageCenter = stageBox.x + stageBox.width / 2;
      const dlCenter = dlBox.x + dlBox.width / 2;
      expect(Math.abs(stageCenter - dlCenter)).toBeLessThanOrEqual(1);
    }

    const scan = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(scan.violations).toEqual([]);

    await page.setViewportSize({ width: 390, height: 844 });
    expect(await measureHorizontalOverflow(page)).toBe(0);

    await page.setViewportSize({ width: 360, height: 800 });
    expect(await measureHorizontalOverflow(page)).toBe(0);

    expect(external).toEqual([]);
  });
}

test('language switcher, screenshot tabs, zoom lightbox, and IT disclosure remain accessible', async ({
  page,
}) => {
  const external = await blockExternalRequests(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${siteOrigin}/`);
  await waitForImagesAndAnimations(page);

  await expect(page.locator('.lang [aria-current="page"]')).toHaveText('日本語');

  await page.locator('.lang a[lang="th"]').click();
  await expect(page).toHaveURL(`${siteOrigin}/th/`);
  await expect(page.locator('html')).toHaveAttribute('lang', 'th');
  await expect(page.locator('.lang [aria-current="page"]')).toHaveText('ไทย');

  await page.locator('.lang a[lang="en"]').click();
  await expect(page).toHaveURL(`${siteOrigin}/en/`);
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('.lang [aria-current="page"]')).toHaveText('English');

  await page.locator('.lang a[lang="ja"]').click();
  await expect(page).toHaveURL(`${siteOrigin}/`);
  await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
  await waitForImagesAndAnimations(page);

  const tab0 = page.locator('#shottab0');
  const tab1 = page.locator('#shottab1');
  const panel0 = page.locator('#shot0');
  const panel1 = page.locator('#shot1');

  await expect(tab0).toHaveAttribute('aria-selected', 'true');
  await expect(panel0).toBeVisible();
  await expect(panel1).toBeHidden();

  await tab1.click();
  await expect(tab1).toHaveAttribute('aria-selected', 'true');
  await expect(panel1).toBeVisible();
  await expect(panel0).toBeHidden();

  await tab1.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(tab0).toBeFocused();
  await expect(tab0).toHaveAttribute('aria-selected', 'true');
  await expect(panel0).toBeVisible();
  await expect(panel1).toBeHidden();

  await page.locator('#shot0 a.zoom').click();
  const lightbox = page.locator('#lightbox');
  await expect(lightbox).toHaveAttribute('open', '');
  await lightbox.evaluate(async (dialog) => {
    await Promise.allSettled(
      dialog.getAnimations({ subtree: true }).map((animation) => animation.finished),
    );
  });

  const dialogScan = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(dialogScan.violations).toEqual([]);

  await page.keyboard.press('Escape');
  await expect(lightbox).not.toHaveAttribute('open');

  const spec = page.locator('#spec');
  const specSummary = spec.locator('summary');
  await specSummary.click();
  await expect(spec).toHaveAttribute('open', '');
  await waitForImagesAndAnimations(page);

  const specScan = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(specScan.violations).toEqual([]);

  await specSummary.click();
  await expect(spec).not.toHaveAttribute('open');
  expect(external).toEqual([]);
});

test('reduced motion disables entrance animations, button lift transforms, and tab WAAPI slides', async ({
  page,
}) => {
  const external = await blockExternalRequests(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${siteOrigin}/`);

  const animationNames = await page.evaluate(() =>
    ['.hero .stage', '.hero .download', '.hero .meta', '#start'].map(
      (selector) => getComputedStyle(document.querySelector(selector) as Element).animationName,
    ),
  );
  expect(animationNames).toEqual(['none', 'none', 'none', 'none']);

  await page.locator('.download').hover();
  const hoverTransform = await page
    .locator('.download img')
    .evaluate((el) => getComputedStyle(el).transform);
  expect(hoverTransform).toBe('none');

  await page.locator('#shottab1').click();
  const tabAnimationCount = await page
    .locator('#shot1')
    .evaluate((el) => el.getAnimations({ subtree: true }).length);
  expect(tabAnimationCount).toBe(0);

  expect(external).toEqual([]);
});
