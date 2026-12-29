import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import type { Flow, TriggerFact, TriggerSummaries } from '../../src/contracts/browsing.js';

const tenant = '11111111-1111-1111-1111-111111111111';
const workflow = '22222222-2222-2222-2222-222222222222';
const secondEnvironment = '33333333-3333-3333-3333-333333333333';
const baseFlow: Flow = {
  id: workflow,
  workflowId: workflow,
  flowRpId: null,
  provider: 'dataverse',
  name: 'Approval',
  state: 'active',
  componentState: 0,
  modifiedOn: '2026-09-20T12:00:00Z',
  owner: 'Finance',
  ownerId: tenant,
  owned: null,
  managed: false,
};

const localeLabels = { ja: '日本語', th: 'ไทย', en: 'English' } as const;
async function selectLocale(page: Page, locale: keyof typeof localeLabels) {
  await page.locator('.account-avatar, .account-startup, .inspection').first().waitFor();
  if (await page.locator('.account-avatar').isVisible()) {
    await page.locator('.account-avatar').click();
    await page
      .locator('#account-surface')
      .getByRole('button', { name: localeLabels[locale], exact: true })
      .click();
    await page.keyboard.press('Escape');
    await expect(page.locator('#account-surface')).toBeHidden();
    return;
  }
  await page.locator('.language-trigger').click();
  await page.getByRole('button', { name: localeLabels[locale], exact: true }).click();
}

type SummaryRequest = { environmentId: string; flowIds: string[] };
const summarize = (flowIds: string[], kind: TriggerFact['kind']): TriggerSummaries['summaries'] =>
  flowIds.map((flowId) => ({ flowId, triggers: [{ kind }] }));

function rowLink(page: Page, name: RegExp) {
  return page.getByRole('link', { name }).and(page.locator('.browse-row-main'));
}

async function fixtures(
  page: Page,
  options: {
    configured?: boolean;
    flowCount?: number;
    flows?: Flow[];
    flowRpAvailable?: (environmentId: string) => boolean;
    metadata?: (environmentId: string) => Promise<unknown>;
    triggerSummaries?: (request: SummaryRequest) => Promise<TriggerSummaries['summaries']>;
  } = {},
) {
  let configured = options.configured ?? false;
  let signedIn = configured;
  let loginCount = 0;
  let name = 'person@example.test';
  const session = () => ({
    tenantId: configured ? tenant : null,
    account: signedIn && configured ? { tenantId: tenant, name } : null,
  });
  const external: string[] = [];
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1') {
      external.push(url.href);
      await route.abort();
      return;
    }
    if (!url.pathname.startsWith('/api/') || url.pathname === '/api/health') {
      await route.continue();
      return;
    }
    let body: unknown;
    switch (url.pathname) {
      case '/api/session/profile':
        body = {};
        break;
      case '/api/environments/creators':
        body = { creators: [] };
        break;
      case '/api/session':
        body = session();
        break;
      case '/api/setup/detect':
        signedIn = true;
        body = { tenantId: tenant, label: name };
        break;
      case '/api/setup/confirm':
        configured = true;
        body = session();
        break;
      case '/api/setup/email':
        body = { tenantId: tenant, label: 'example.test' };
        break;
      case '/api/session/logout':
        signedIn = false;
        body = { ok: true };
        break;
      case '/api/session/login':
        signedIn = true;
        loginCount += 1;
        name = `other${loginCount}@example.test`;
        body = session();
        break;
      case '/api/environments':
        body = {
          environments: [
            {
              id: tenant,
              name: 'Production',
              url: 'https://company.crm.dynamics.com',
              type: 'Production',
              geo: 'Japan',
              createdDateTime: '2025-01-10T00:00:00Z',
            },
            {
              id: secondEnvironment,
              name: 'Sandbox',
              url: 'https://sandbox.crm.dynamics.com',
              type: 'Sandbox',
              geo: 'Asia',
              createdDateTime: '2025-03-14T00:00:00Z',
            },
          ],
          excluded: 0,
        };
        break;
      case '/api/flows':
        body = options.flows
          ? { flows: options.flows, quarantined: 0 }
          : options.flowCount
            ? {
                flows: Array.from({ length: options.flowCount }, (_, index) => {
                  const id = `22222222-2222-2222-2222-${String(index + 1).padStart(12, '0')}`;
                  return {
                    ...baseFlow,
                    id,
                    workflowId: id,
                    name: `Approval ${String(index + 1).padStart(2, '0')}`,
                  };
                }),
                quarantined: 0,
              }
            : {
                flows: [
                  {
                    ...baseFlow,
                    name:
                      url.searchParams.get('environmentId') === secondEnvironment
                        ? 'Second flow'
                        : 'Approval',
                  },
                ],
                quarantined: 0,
              };
        if (options.flowRpAvailable) {
          body = {
            ...(body as object),
            flowRpAvailable: options.flowRpAvailable(url.searchParams.get('environmentId') ?? ''),
          };
        }
        break;
      case '/api/flows/metadata':
        body = options.metadata
          ? await options.metadata(url.searchParams.get('environmentId') ?? '')
          : {
              available: true,
              solutionsAvailable: true,
              currentUserId: tenant,
              solutions: [
                {
                  workflowId: workflow,
                  solutionId: secondEnvironment,
                  name: 'Business',
                  uniqueName: 'business',
                },
              ],
            };
        break;
      case '/api/document':
        body = {
          sessionId: workflow,
          pendingText: null,
          name: 'Approval',
          capability: 'writable',
          text: JSON.stringify({ $schema: 'test', contentVersion: '1', triggers: {}, actions: {} }),
        };
        break;
      case '/api/flows/trigger-summaries':
        try {
          const flowIds = url.searchParams.getAll('flowId');
          const environmentId = url.searchParams.get('environmentId') ?? '';
          body = {
            summaries: options.triggerSummaries
              ? await options.triggerSummaries({ environmentId, flowIds })
              : flowIds.map((flowId) => ({ flowId, triggers: [] })),
          };
        } catch {
          return route.fulfill({ status: 502, json: { error: 'MICROSOFT_UNAVAILABLE' } });
        }
        break;
      default:
        throw new Error(`Unexpected API request: ${url.pathname}`);
    }
    await route.fulfill({ json: body });
  });
  return external;
}

const labels = {
  ja: {
    detect: 'サインインして組織を検出',
    confirm: 'この組織を使用',
    favorite: 'お気に入り',
    search: 'フローを検索',
    productionType: '運用',
  },
  th: {
    detect: 'ลงชื่อเข้าใช้เพื่อตรวจหาองค์กร',
    confirm: 'ใช้องค์กรนี้',
    favorite: 'รายการโปรด',
    search: 'ค้นหาโฟลว์',
    productionType: 'การใช้งานจริง',
  },
  en: {
    detect: 'Sign in to detect organization',
    confirm: 'Use this organization',
    favorite: 'Favorite',
    search: 'Search flows',
    productionType: 'Production',
  },
};

for (const locale of ['ja', 'th', 'en'] as const) {
  test(`setup, navigation, favorites, search and accessibility in ${locale}`, async ({ page }) => {
    const external = await fixtures(page);
    await page.goto('/');
    await selectLocale(page, locale);
    const detect = page.getByRole('button', { name: labels[locale].detect });
    await expect(detect).toBeVisible();
    await page.screenshot({ path: `test-results/setup-${locale}.png` });
    await detect.click();
    const confirm = page.getByRole('button', { name: labels[locale].confirm });
    await expect(confirm).toBeVisible();
    if (locale === 'ja') {
      await page.screenshot({ path: 'test-results/startup-proposal.png' });
    }
    await confirm.click();
    await expect(rowLink(page, /^Production(?:\s|$)/)).toBeVisible();
    await page.screenshot({ path: `test-results/environments-${locale}.png`, fullPage: true });
    await page.getByRole('button', { name: `${labels[locale].favorite}: Production` }).click();
    await expect(
      page.getByRole('button', { name: `${labels[locale].favorite}: Production` }),
    ).toHaveAttribute('aria-pressed', 'true');
    await rowLink(page, /^Production(?:\s|$)/).click();
    await expect(rowLink(page, /^Approval(?:\s|$)/)).toBeVisible();
    await expect(page.locator('.header-context-type')).toHaveText(labels[locale].productionType);
    await expect(page.locator('.header-context')).toHaveAttribute(
      'title',
      `Production · ${labels[locale].productionType}`,
    );
    await expect(page.locator('.row-context').filter({ hasText: /^Business$/ })).toBeVisible();
    await page.getByRole('searchbox', { name: labels[locale].search }).fill('no match');
    await expect(rowLink(page, /^Approval(?:\s|$)/)).toHaveCount(0);
    await page.getByRole('searchbox', { name: labels[locale].search }).fill('Approval');
    await expect(rowLink(page, /^Approval(?:\s|$)/).locator('mark')).toHaveText('Approval');
    const scan = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(scan.violations).toEqual([]);
    await page.screenshot({ path: `test-results/flows-${locale}.png`, fullPage: true });
    await rowLink(page, /^Approval(?:\s|$)/).click();
    await expect(page.getByRole('heading', { name: 'Approval' })).toBeVisible();
    await expect(page.locator('.language-trigger')).toHaveCount(0);
    await expect(page.locator('.editor-upload a[href*="make.powerautomate.com"]')).toHaveCount(0);
    await expect(page.locator('.editor-toolbar .editor-portal-link')).toHaveAttribute(
      'href',
      `https://make.powerautomate.com/environments/${tenant}/solutions/~preferred/flows/${workflow}/details`,
    );
    await selectLocale(page, locale === 'ja' ? 'th' : 'ja');
    await expect(page.getByRole('heading', { name: 'Approval' })).toBeVisible();
    expect(external).toEqual([]);
  });
}

test('partial inventory warns in all languages while preserving Dataverse flows', async ({
  page,
}) => {
  await fixtures(page, {
    configured: true,
    flowRpAvailable: (environmentId) => environmentId !== tenant,
  });
  await page.goto(`/#/environments/${tenant}`);
  await expect(rowLink(page, /^Approval(?:\s|$)/)).toBeVisible();
  const messages = {
    ja: 'ソリューション外のマイ フローを取得する権限がないため、Dataverse のフローのみを表示しています。',
    th: 'ไม่มีสิทธิ์เข้าถึงโฟลว์ของฉันนอกโซลูชัน จึงแสดงเฉพาะโฟลว์ใน Dataverse',
    en: 'Couldn’t access non-solution My flows due to permissions, so only Dataverse flows are shown.',
  };
  for (const [locale, message] of Object.entries(messages)) {
    await selectLocale(page, locale as keyof typeof localeLabels);
    await expect(page.getByRole('status').filter({ hasText: message })).toBeVisible();
  }
  await page.goto(`/#/environments/${secondEnvironment}`);
  await expect(rowLink(page, /^Second flow(?:\s|$)/)).toBeVisible();
  await expect(page.getByText(messages.en, { exact: true })).toHaveCount(0);
});

test('late optional metadata does not block flows or replace the next environment', async ({
  page,
}) => {
  let finish: (() => void) | undefined;
  const wait = new Promise<void>((resolve) => {
    finish = resolve;
  });
  await fixtures(page, {
    configured: true,
    metadata: async (id) => {
      if (id === tenant) await wait;
      return { available: false, solutionsAvailable: false, currentUserId: '', solutions: [] };
    },
  });
  await page.goto('/');
  await rowLink(page, /^Production(?:\s|$)/).click();
  await expect(rowLink(page, /^Approval(?:\s|$)/)).toBeVisible();
  await page.getByRole('button', { name: '環境一覧へ戻る', exact: true }).click();
  await rowLink(page, /^Sandbox(?:\s|$)/).click();
  finish?.();
  await expect(rowLink(page, /^Second flow(?:\s|$)/)).toBeVisible();
  await expect(rowLink(page, /^Approval(?:\s|$)/)).toHaveCount(0);
  await expect(
    page.getByText('ソリューション情報を取得できなかったため、すべて表示しています。'),
  ).toBeVisible();
});

test('account switching clears read data and uses separate favorites', async ({ page }) => {
  await fixtures(page, { configured: true });
  let resolve!: () => void;
  const delayed = new Promise<void>((done) => {
    resolve = done;
  });
  await page.route('**/api/session/profile?**', async (route) => {
    await delayed;
    const first = new URL(route.request().url()).searchParams
      .get('account')
      ?.endsWith('person@example.test');
    await route.fulfill({
      json: first
        ? { displayName: '高橋 彩', mail: 'aya@company.test', photo: 'data:image/png;base64,AAAA' }
        : {},
    });
  });
  await page.route('**/api/environments/creators?**', async (route) => {
    await delayed;
    const first = new URL(route.request().url()).searchParams
      .get('account')
      ?.endsWith('person@example.test');
    if (!first) return route.fulfill({ status: 403, json: { error: 'AUTH_REQUIRED' } });
    return route.fulfill({ json: { creators: [{ id: tenant, name: '田中 一郎' }] } });
  });
  await page.goto('/');
  const favorite = page.getByRole('button', { name: 'お気に入り: Production' });
  await favorite.click();
  await expect(favorite).toHaveAttribute('aria-pressed', 'true');
  resolve();
  await expect(page.getByText('田中 一郎')).toBeVisible();
  const account = page.getByRole('button', {
    name: 'アカウント：person@example.test',
  });
  await expect(account).toContainText('高彩');
  await account.click();
  await expect(page.getByText('高橋 彩', { exact: true })).toBeVisible();
  await expect(page.getByText(/aya@company\.test$/)).toBeVisible();
  let releaseSwitch!: () => void;
  const switchGate = new Promise<void>((resolve) => {
    releaseSwitch = resolve;
  });
  await page.route('**/api/session/login', async (route) => {
    await switchGate;
    await route.fallback();
  });
  await page.getByRole('button', { name: 'アカウントを切り替え' }).click();
  await expect(
    page.getByText(
      '開いたブラウザーで Microsoft のサインインを完了してください。完了すると自動でこの画面へ戻ります。',
    ),
  ).toBeVisible();
  releaseSwitch();
  const switchedAccount = page.getByRole('button', {
    name: 'アカウント：other1@example.test',
  });
  await expect(switchedAccount).toBeVisible();
  await expect(favorite).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByText('田中 一郎')).toHaveCount(0);
  await switchedAccount.click();
  await expect(page.getByText('高橋 彩', { exact: true })).toHaveCount(0);
  await expect(page.getByText(/aya@company\.test$/)).toHaveCount(0);
  await page.getByRole('button', { name: 'サインアウト', exact: true }).click();
  await expect(page.getByRole('button', { name: 'サインイン', exact: true })).toBeVisible();
  await expect(rowLink(page, /^Production(?:\s|$)/)).toHaveCount(0);
});

test('startup names the loader and retries a failed local connection', async ({ page }) => {
  const external = await fixtures(page);
  let failSession: (() => void) | undefined;
  const waiting = new Promise<void>((resolve) => {
    failSession = resolve;
  });
  let attempts = 0;
  await page.route('**/api/session', async (route) => {
    attempts++;
    if (attempts !== 1) {
      await route.fallback();
      return;
    }
    await waiting;
    await route.abort();
  });
  await page.goto('/');
  const boot = page.getByRole('status', { name: 'FlowSlate を起動しています…' });
  await expect(boot).toBeVisible();
  await expect(page.getByRole('heading')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'FlowSlate ホーム', exact: true })).toHaveCount(0);
  await expect(page.locator('.language-trigger')).toBeVisible();
  await page.screenshot({ path: 'test-results/startup-boot.png' });
  failSession?.();
  const startup = page.getByRole('main');
  await expect(startup.getByRole('alert')).toContainText('FlowSlate');
  await expect(boot).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: 'test-results/startup-disconnected.png' });
  await startup.getByRole('button', { name: '再試行' }).click();
  await expect(startup.getByRole('button', { name: labels.ja.detect })).toBeVisible();
  const scan = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(scan.violations).toEqual([]);
  expect(attempts).toBe(2);
  expect(external).toEqual([]);
});

test('failed sign-in restores controls and email setup remains available', async ({ page }) => {
  await fixtures(page);
  let finish: (() => void) | undefined;
  const wait = new Promise<void>((resolve) => {
    finish = resolve;
  });
  await page.route('**/api/setup/detect', async (route) => {
    await wait;
    await route.fulfill({ status: 503, json: { error: 'CLI_FAILED' } });
  });
  await page.goto('/');
  const detect = page.getByRole('button', { name: labels.ja.detect });
  await detect.click();
  await expect(detect).toBeDisabled();
  await expect(page.getByRole('main').getByRole('status')).toContainText('Microsoft');
  finish?.();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('Microsoft');
  await page.screenshot({ path: 'test-results/startup-detect-failed.png' });
  await expect(detect).toBeEnabled();
  await page.getByRole('textbox', { name: '会社のメールアドレス' }).fill('person@example.test');
  await page.getByRole('button', { name: 'メールから組織を検出' }).click();
  await page.getByRole('button', { name: labels.ja.confirm }).click();
  const signIn = page.getByRole('button', { name: 'サインイン', exact: true });
  await expect(signIn).toBeVisible();
  let logins = 0;
  await page.route('**/api/session/login', async (route) => {
    logins++;
    if (logins === 1) {
      await route.fulfill({ status: 503, json: { error: 'CLI_FAILED' } });
      return;
    }
    await route.fallback();
  });
  await signIn.click();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('Microsoft');
  await page.screenshot({ path: 'test-results/startup-signin-failed.png' });
  await signIn.click();
  await expect(rowLink(page, /^Production(?:\s|$)/)).toBeVisible();
});

test('narrow Thai browsing keeps metadata and controls without page overflow', async ({ page }) => {
  await fixtures(page, { configured: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await selectLocale(page, 'th');
  await expect(rowLink(page, /^Production(?:\s|$)/)).toBeVisible();
  const environmentTools = await page.locator('.browse-tools').evaluate((element) => {
    const rect = (selector: string) => {
      const control = element.querySelector(selector);
      if (!control) throw Error(`Missing browsing control: ${selector}`);
      return control.getBoundingClientRect().toJSON();
    };
    return {
      favorite: rect('.browse-favorites'),
      refresh: rect('.browse-refresh'),
      count: rect('.browse-count'),
    };
  });
  expect(environmentTools.count.top).toBeGreaterThanOrEqual(
    Math.max(environmentTools.favorite.bottom, environmentTools.refresh.bottom),
  );
  await rowLink(page, /^Production(?:\s|$)/).click();
  await expect(rowLink(page, /^Approval(?:\s|$)/)).toBeVisible();
  const filters = page.getByRole('button', { name: 'ตัวกรองและการเรียงลำดับ' });
  await filters.click();
  await page.getByRole('combobox', { name: 'เรียงลำดับ', exact: true }).selectOption('name-asc');
  await page.keyboard.press('Escape');
  await expect(filters).toBeFocused();
  const controls = await page.locator('.browse-tools').evaluate((element) => {
    const find = (selector: string) => {
      const control = element.querySelector(selector);
      if (!control) throw Error(`Missing browsing control: ${selector}`);
      return control;
    };
    const label = find('.browse-filter-label');
    const text = document.createRange();
    text.selectNodeContents(label);
    return {
      favorite: find('.browse-favorites').getBoundingClientRect().toJSON(),
      filter: find('.browse-filter-trigger').getBoundingClientRect().toJSON(),
      icon: find('.browse-filter-trigger > svg').getBoundingClientRect().toJSON(),
      label: label.getBoundingClientRect().toJSON(),
      text: [...text.getClientRects()].map((rect) => rect.toJSON()),
      badge: find('.filter-count').getBoundingClientRect().toJSON(),
      refresh: find('.browse-refresh').getBoundingClientRect().toJSON(),
      count: find('.browse-count').getBoundingClientRect().toJSON(),
    };
  });
  for (const control of [controls.favorite, controls.filter, controls.refresh]) {
    expect(control.width).toBeGreaterThanOrEqual(44);
    expect(control.height).toBeGreaterThanOrEqual(44);
  }
  expect(controls.favorite.right).toBeLessThanOrEqual(controls.filter.left);
  expect(controls.filter.right).toBeLessThanOrEqual(controls.refresh.left);
  expect(controls.label.width).toBeGreaterThanOrEqual(160);
  expect(controls.label.left).toBeGreaterThanOrEqual(controls.icon.right);
  expect(controls.label.right).toBeLessThanOrEqual(controls.badge.left);
  expect(controls.text.length).toBeGreaterThan(0);
  expect(controls.text.length).toBeLessThanOrEqual(2);
  for (const line of controls.text) {
    expect(line.left).toBeGreaterThanOrEqual(controls.label.left - 1);
    expect(line.right).toBeLessThanOrEqual(controls.label.right + 1);
    expect(line.top).toBeGreaterThanOrEqual(controls.filter.top);
    expect(line.bottom).toBeLessThanOrEqual(controls.filter.bottom);
  }
  expect(controls.count.top).toBeGreaterThanOrEqual(
    Math.max(controls.favorite.bottom, controls.filter.bottom, controls.refresh.bottom),
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: 'test-results/flows-th-narrow.png', fullPage: true });
});

test('header search preserves parent history, filters, scroll and account isolation', async ({
  page,
}) => {
  await fixtures(page, { configured: true, flowCount: 70 });
  await page.setViewportSize({ width: 1100, height: 700 });
  await page.goto('/');
  await page.getByRole('searchbox', { name: '環境を検索' }).fill('Production');
  await rowLink(page, /^Production(?:\s|$)/).click();
  const search = page.getByRole('searchbox', { name: 'フローを検索' });
  const historyLength = await page.evaluate(() => history.length);
  await expect(page.getByRole('combobox', { name: '所有', exact: true })).toBeVisible();
  for (const order of ['query-first', 'facet-first'] as const) {
    // One DOM turn exposes render-captured URL updates losing the preceding control's edit.
    const value = order === 'query-first' ? 'Approval' : 'Approval ';
    const ownership = order === 'query-first' ? 'owned' : 'all';
    const params = await search.evaluate(
      (element, edit) => {
        const facet = document.querySelector('select[aria-label="所有"]');
        if (!(element instanceof HTMLInputElement) || !(facet instanceof HTMLSelectElement))
          throw Error('Expected the visible search and ownership controls');
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (!setValue) throw Error('Native input value setter unavailable');
        const changeQuery = () => {
          setValue.call(element, edit.value);
          element.dispatchEvent(new Event('input', { bubbles: true }));
        };
        const changeFacet = () => {
          facet.value = edit.ownership;
          facet.dispatchEvent(new Event('change', { bubbles: true }));
        };
        if (edit.order === 'query-first') {
          changeQuery();
          changeFacet();
        } else {
          changeFacet();
          changeQuery();
        }
        const query = new URLSearchParams(location.hash.split('?')[1]);
        return { query: query.get('q'), ownership: query.get('ownership') };
      },
      { order, value, ownership },
    );
    expect(params).toEqual({ query: value, ownership });
    await expect(search).toHaveValue(value);
    await expect(page.getByRole('combobox', { name: '所有', exact: true })).toHaveValue(ownership);
    expect(await page.evaluate(() => history.length)).toBe(historyLength);
  }
  await search.fill('Approval');
  await page.getByRole('combobox', { name: '所有', exact: true }).selectOption('owned');
  await expect(search).toHaveValue('Approval');
  expect(
    new URLSearchParams((await page.evaluate(() => location.hash)).split('?')[1]).get('q'),
  ).toBe('Approval');
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
  const row = rowLink(page, /^Approval 60(?:\s|$)/);
  await row.scrollIntoViewIfNeeded();
  const scrollTop = await page.locator('.table-scroll').evaluate((element) => element.scrollTop);
  expect(scrollTop).toBeGreaterThan(0);
  await page.getByRole('button', { name: '更新', exact: true }).click();
  await expect(page.getByRole('button', { name: '更新', exact: true })).toBeEnabled();
  await expect
    .poll(() => page.locator('.table-scroll').evaluate((element) => element.scrollTop))
    .toBe(scrollTop);
  await row.click();
  await expect(page.getByRole('searchbox', { name: 'JSON内を検索' })).toBeVisible();
  await page.getByRole('button', { name: 'フロー一覧へ戻る' }).click();
  await expect(search).toHaveValue('Approval');
  await expect(page.getByRole('combobox', { name: '所有', exact: true })).toHaveValue('owned');
  await expect
    .poll(() => page.locator('.table-scroll').evaluate((element) => element.scrollTop))
    .toBe(scrollTop);
  await row.focus();
  // Navigation can unmount the list before its queued native scroll event is delivered.
  const pendingScrollTop = await page.locator('.table-scroll').evaluate((element) => {
    element.addEventListener('scroll', (event) => event.stopImmediatePropagation(), true);
    element.scrollTop += 32;
    return element.scrollTop;
  });
  await page.keyboard.press('Enter');
  await expect(page.getByRole('searchbox', { name: 'JSON内を検索' })).toBeVisible();
  await page.getByRole('button', { name: 'フロー一覧へ戻る' }).click();
  await expect
    .poll(() => page.locator('.table-scroll').evaluate((element) => element.scrollTop))
    .toBe(pendingScrollTop);
  await page.getByRole('button', { name: '環境一覧へ戻る' }).click();
  await expect(page.getByRole('searchbox', { name: '環境を検索' })).toHaveValue('Production');
  const forward = page.getByRole('button', { name: '進む', exact: true });
  await expect(forward).toBeEnabled();
  await forward.click();
  await expect(search).toHaveValue('Approval');
  await page.getByRole('button', { name: '環境一覧へ戻る' }).click();
  await page.getByRole('searchbox', { name: '環境を検索' }).fill('');
  await rowLink(page, /^Sandbox(?:\s|$)/).click();
  await expect(search).toHaveValue('');
  await expect(forward).toBeDisabled();
});

test('visible browsing labels are included in their accessible names', async ({ page }) => {
  await fixtures(page, {
    configured: true,
    triggerSummaries: async ({ flowIds }) => summarize(flowIds, 'recurrence'),
  });
  await page.goto('/');
  const environment = rowLink(page, /^Production(?:\s|$)/);
  await expect(environment).toBeVisible();
  await expect(environment).toHaveAccessibleName(/Production.*日本.*2025/);
  await expect(environment).toHaveAccessibleDescription(/地域.*日本.*作成日時.*2025/);
  for (const locale of ['ja', 'th', 'en'] as const) {
    await selectLocale(page, locale);
    const environmentScan = await new AxeBuilder({ page })
      .withRules(['label-content-name-mismatch'])
      .analyze();
    expect(environmentScan.violations).toEqual([]);
  }
  await selectLocale(page, 'ja');
  await environment.click();
  const flow = rowLink(page, /^Approval(?:\s|$)/);
  await expect(flow).toBeVisible();
  await expect(flow).toHaveAccessibleName(/Approval.*定期実行.*Finance.*2026.*有効/);
  await expect(flow).toHaveAccessibleDescription(
    /トリガー.*定期実行.*所有者.*Finance.*更新日時.*2026/,
  );
  for (const locale of ['ja', 'th', 'en'] as const) {
    await selectLocale(page, locale);
    const flowScan = await new AxeBuilder({ page })
      .withRules(['label-content-name-mismatch'])
      .analyze();
    expect(flowScan.violations).toEqual([]);
  }
});

test('back and forward preserve a long flow list scroll position across browsing routes', async ({
  page,
}) => {
  await fixtures(page, { configured: true, flowCount: 70 });
  await page.setViewportSize({ width: 1100, height: 700 });
  await page.goto('/');
  await rowLink(page, /^Production(?:\s|$)/).click();
  const ownership = page.getByRole('combobox', { name: '所有', exact: true });
  await ownership.selectOption('all');
  const list = page.locator('.table-scroll');
  await expect(rowLink(page, /^Approval 60(?:\s|$)/)).toBeVisible();
  const scrollTop = await list.evaluate((element) => {
    element.scrollTop = Math.floor((element.scrollHeight - element.clientHeight) * 0.7);
    return element.scrollTop;
  });
  expect(scrollTop).toBeGreaterThan(1000);
  await page.getByRole('button', { name: '環境一覧へ戻る' }).click();
  const forward = page.getByRole('button', { name: '進む', exact: true });
  await expect(forward).toBeEnabled();
  await forward.focus();
  await page.keyboard.press('Enter');
  await expect(ownership).toHaveValue('all');
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(scrollTop);
  await page.getByRole('button', { name: '環境一覧へ戻る' }).click();
  await rowLink(page, /^Sandbox(?:\s|$)/).click();
  await expect(ownership).toHaveValue('automatic');
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBe(0);
});

test('pending inventory keeps parent navigation available and stale completion stays on its route', async ({
  page,
}) => {
  await fixtures(page, { configured: true });
  let finish: (() => void) | undefined;
  const waiting = new Promise<void>((resolve) => {
    finish = resolve;
  });
  await page.route('**/api/flows?**', async (route) => {
    await waiting;
    await route.fulfill({ json: { flows: [baseFlow], quarantined: 0 } });
  });
  await page.goto('/');
  await rowLink(page, /^Production(?:\s|$)/).click();
  await expect(page.getByRole('progressbar', { name: '読み込み中…' })).toBeAttached();
  await expect(page.locator('.browse-skeleton')).toBeVisible();
  await expect(rowLink(page, /^Production(?:\s|$)/)).toHaveCount(0);
  await page.screenshot({ path: 'test-results/browsing-loading-ja.png', fullPage: true });
  const back = page.getByRole('button', { name: '環境一覧へ戻る' });
  await expect(back).toBeEnabled();
  await back.click();
  finish?.();
  await expect(page.getByRole('searchbox', { name: '環境を検索' })).toBeVisible();
  await expect(rowLink(page, /^Approval(?:\s|$)/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: '進む', exact: true })).toBeEnabled();
});

test('environment sorting is localized, counted, and isolated from flow sorting', async ({
  page,
}) => {
  await fixtures(page, { configured: true });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await selectLocale(page, 'en');
  const names = page.locator('.browse-list > .browse-row .browse-row-main');
  const sort = page.getByRole('combobox', { name: 'Sort', exact: true });
  await expect(sort).toHaveValue('name-asc');
  await expect(names.first().locator('.browse-row-title strong')).toHaveText('Production');
  await sort.selectOption('name-desc');
  await expect(names.first().locator('.browse-row-title strong')).toHaveText('Sandbox');
  await sort.selectOption('created-desc');
  await expect(names.first().locator('.browse-row-title strong')).toHaveText('Sandbox');
  await sort.selectOption('created-asc');
  await expect(names.first().locator('.browse-row-title strong')).toHaveText('Production');
  await expect(sort.locator('option[value="created-asc"]')).toHaveText('Created: oldest first');
  await selectLocale(page, 'ja');
  await expect(
    page.getByRole('combobox', { name: '並べ替え' }).locator('option[value="created-asc"]'),
  ).toHaveText('作成日時：古い順');
  await selectLocale(page, 'th');
  await expect(
    page.getByRole('combobox', { name: 'เรียงลำดับ' }).locator('option[value="created-asc"]'),
  ).toHaveText('สร้างเก่าสุดก่อน');
  await selectLocale(page, 'en');
  await rowLink(page, /^Production(?:\s|$)/).click();
  await expect(page.getByRole('combobox', { name: 'Sort', exact: true })).toHaveValue(
    'modified-desc',
  );
  await page.getByRole('combobox', { name: 'Sort', exact: true }).selectOption('name-desc');
  await page.getByRole('button', { name: 'Back to environments', exact: true }).click();
  await expect(sort).toHaveValue('created-asc');
  await page.setViewportSize({ width: 390, height: 844 });
  const filters = page.getByRole('button', { name: /^Filters 1$/ });
  await expect(filters).toBeVisible();
  await filters.click();
  await expect(sort).toHaveValue('created-asc');
  await sort.selectOption('name-asc');
  await expect(page.getByRole('button', { name: 'Filters', exact: true })).toBeVisible();
});

test('environment filters compose, survive navigation, and keep rows during a failed refresh', async ({
  page,
}) => {
  await fixtures(page, { configured: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await selectLocale(page, 'th');
  const filters = page.getByRole('button', { name: /^ตัวกรอง(?: [0-9]+)?$/ });
  await filters.click();
  const type = page.getByRole('combobox', { name: 'ประเภท', exact: true });
  const region = page.getByRole('combobox', { name: 'ภูมิภาค', exact: true });
  await type.selectOption('type:Production');
  await expect(region.locator('option[value="region:Asia"]')).toHaveText('เอเชีย (0)');
  await region.selectOption('region:Asia');
  await expect(rowLink(page, /^Production(?:\s|$)/)).toHaveCount(0);
  await expect(type).toHaveValue('type:Production');
  await region.selectOption('region:Japan');
  await page.screenshot({
    path: 'test-results/browsing-environments-th-filters.png',
    fullPage: true,
  });
  await region.press('Escape');
  await expect(filters).toBeFocused();
  const portal = page.getByRole('link', { name: /เปิด Production ใน Power Automate/ });
  await expect(portal).toHaveAttribute(
    'href',
    `https://make.powerautomate.com/environments/${tenant}/flows`,
  );
  await expect(portal).toHaveAttribute('target', '_blank');
  await rowLink(page, /^Production(?:\s|$)/).click();
  await page.goBack();
  await expect(rowLink(page, /^Production(?:\s|$)/)).toBeVisible();
  await filters.click();
  await expect(type).toHaveValue('type:Production');
  await expect(region).toHaveValue('region:Japan');
  await region.press('Escape');
  await page.screenshot({ path: 'test-results/browsing-environments-th.png', fullPage: true });

  let fail = true;
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/environments?**', async (route) => {
    if (!fail) return route.fallback();
    await delayed;
    await route.fulfill({ status: 502, json: { error: 'REMOTE_REQUEST_FAILED' } });
  });
  const refresh = page.locator('.browse-refresh');
  await refresh.click();
  await expect(refresh).toBeDisabled();
  await expect(rowLink(page, /^Production(?:\s|$)/)).toBeVisible();
  release();
  await expect(page.getByRole('alert')).toBeVisible();
  fail = false;
  await refresh.click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(rowLink(page, /^Production(?:\s|$)/)).toBeVisible();
});

test('trigger summaries read visible rows in one batch and never leak across or block the next environment', async ({
  page,
}) => {
  const calls: SummaryRequest[] = [];
  let release!: () => void;
  const delay = new Promise<void>((resolve) => {
    release = resolve;
  });
  await fixtures(page, {
    configured: true,
    flowCount: 30,
    triggerSummaries: async (request) => {
      calls.push(request);
      if (request.environmentId === tenant) await delay;
      return summarize(request.flowIds, request.environmentId === tenant ? 'recurrence' : 'manual');
    },
  });
  await page.goto('/');
  await rowLink(page, /^Production(?:\s|$)/).click();
  const first = rowLink(page, /^Approval 01(?:\s|$)/);
  await expect(first).toBeVisible();
  const ownerBefore = await first.locator('[id$="-owner"]').boundingBox();
  const modifiedBefore = await first.locator('[id$="-modified"]').boundingBox();
  await expect.poll(() => calls.length).toBe(1);
  const onScreen = await page.locator('[data-browse-id]').evaluateAll((rows) => {
    const bottom = rows[0]?.closest('.table-scroll')?.getBoundingClientRect().bottom ?? 0;
    return rows
      .filter((row) => row.getBoundingClientRect().top < bottom)
      .map((row) => row.getAttribute('data-browse-id'));
  });
  expect(onScreen.length).toBeGreaterThan(2);
  expect(calls[0]?.flowIds).toEqual(expect.arrayContaining(onScreen));
  const lastId = '22222222-2222-2222-2222-000000000030';
  expect(calls[0]?.flowIds).not.toContain(lastId);
  await expect(page.getByRole('link', { name: /Approval 01 を Power Automate/ })).toHaveAttribute(
    'href',
    `https://make.powerautomate.com/environments/${tenant}/solutions/~preferred/flows/22222222-2222-2222-2222-000000000001/details`,
  );
  await page.getByRole('button', { name: '環境一覧へ戻る' }).click();
  await rowLink(page, /^Sandbox(?:\s|$)/).click();
  await expect(first.getByText('手動', { exact: true })).toBeVisible();
  const readsOf = (id: string) =>
    calls.filter((call) => call.environmentId === id).flatMap((call) => call.flowIds);
  const oldReads = readsOf(tenant);
  expect(oldReads).toEqual(calls[0]?.flowIds);
  expect(readsOf(secondEnvironment)).not.toContain(lastId);
  const oldAnswer = page.waitForResponse(
    (response) =>
      response.url().includes('/trigger-summaries?') &&
      response.url().includes(`environmentId=${tenant}`),
  );
  release();
  await (await oldAnswer).finished();
  const ownerAfter = await first.locator('[id$="-owner"]').boundingBox();
  const modifiedAfter = await first.locator('[id$="-modified"]').boundingBox();
  expect(Math.abs((ownerBefore?.x ?? 0) - (ownerAfter?.x ?? -999))).toBeLessThanOrEqual(1);
  expect(Math.abs((modifiedBefore?.x ?? 0) - (modifiedAfter?.x ?? -999))).toBeLessThanOrEqual(1);
  await expect(page.getByText('定期実行', { exact: true })).toHaveCount(0);
  await page.screenshot({ path: 'test-results/browsing-flows-ja-triggers.png', fullPage: true });
  const last = rowLink(page, /^Approval 30(?:\s|$)/);
  await last.scrollIntoViewIfNeeded();
  await expect(last.getByText('手動', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '環境一覧へ戻る' }).click();
  await rowLink(page, /^Production(?:\s|$)/).click();
  await expect(first.getByText('定期実行', { exact: true })).toBeVisible();
  expect(readsOf(tenant).filter((id) => id === oldReads[0])).toHaveLength(1);
});

test('Refresh retries a trigger label that failed to load', async ({ page }) => {
  const [readable, broken] = [1, 2].map((n) => `22222222-2222-2222-2222-00000000000${n}`);
  let state: 'down' | 'partial' | 'up' = 'down';
  const calls: string[][] = [];
  await fixtures(page, {
    configured: true,
    flowCount: 2,
    triggerSummaries: async ({ flowIds }) => {
      calls.push(flowIds);
      if (state === 'down') throw Error('throttled');
      return summarize(flowIds, 'recurrence').map((summary) =>
        state === 'partial' && summary.flowId === broken ? { ...summary, triggers: null } : summary,
      );
    },
  });
  await page.goto('/');
  const failed = page.waitForResponse('**/api/flows/trigger-summaries?**');
  await rowLink(page, /^Production(?:\s|$)/).click();
  await failed;
  await expect(page.locator('[data-trigger-state="ready"]')).toHaveCount(0);
  const refresh = page.getByRole('button', { name: '更新', exact: true });
  state = 'partial';
  await refresh.click();
  await expect(rowLink(page, /^Approval 01(?:\s|$)/).getByText('定期実行')).toBeVisible();
  await expect(page.locator('[data-trigger-state="ready"]')).toHaveCount(1);
  state = 'up';
  await expect(refresh).toBeEnabled();
  await refresh.click();
  await expect(page.locator('[data-trigger-state="ready"]')).toHaveCount(2);
  expect(calls).toEqual([[readable, broken], [readable, broken], [broken]]);
});

test('stars that storage refuses stay for this visit', async ({ page }) => {
  await page.addInitScript(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException('full', 'QuotaExceededError');
    };
  });
  await fixtures(page, { configured: true });
  await page.goto('/');
  const star = (name: string) => page.getByRole('button', { name: `お気に入り: ${name}` });
  await star('Production').click();
  await star('Sandbox').click();
  await expect(star('Production')).toHaveAttribute('aria-pressed', 'true');
  await expect(star('Sandbox')).toHaveAttribute('aria-pressed', 'true');
});

test('an unknown pasted address shows the not-found page', async ({ page }) => {
  await fixtures(page, { configured: true });
  await page.goto('/');
  await expect(rowLink(page, /^Production(?:\s|$)/)).toBeVisible();
  for (const hash of ['//evil.example/x', '/\\evil', 'missing']) {
    await page.evaluate((value) => {
      window.location.hash = value;
    }, hash);
    await expect(page.getByRole('alert')).toBeVisible();
    await page.goBack();
    await expect(rowLink(page, /^Production(?:\s|$)/)).toBeVisible();
  }
});

test('favorites from two tabs are both kept', async ({ context }) => {
  const [first, second] = [await context.newPage(), await context.newPage()];
  for (const page of [first, second]) {
    await fixtures(page, { configured: true });
    await page.goto('/');
    await expect(rowLink(page, /^Production(?:\s|$)/)).toBeVisible();
  }
  const star = (page: Page, name: string) =>
    page.getByRole('button', { name: `お気に入り: ${name}` });
  await star(first, 'Production').click();
  await star(second, 'Sandbox').click();
  await first.reload();
  await expect(star(first, 'Production')).toHaveAttribute('aria-pressed', 'true');
  await expect(star(first, 'Sandbox')).toHaveAttribute('aria-pressed', 'true');
});

test('Flow RP shared and personal rows keep zero-CLS trigger columns, display names, and portal links', async ({
  page,
}) => {
  const sharedRpId = '44444444-4444-4444-4444-444444444444';
  const personalRpId = '55555555-5555-5555-5555-555555555555';
  const requested: string[] = [];
  const rows: Flow[] = [
    {
      ...baseFlow,
      id: `flowrp~${sharedRpId}`,
      workflowId: null,
      flowRpId: sharedRpId,
      provider: 'flowrp',
      name: 'Shared Forms Flow',
      owner: '',
      ownerId: '',
      owned: true,
      shared: true,
    },
    {
      ...baseFlow,
      id: `flowrp~${personalRpId}`,
      workflowId: null,
      flowRpId: personalRpId,
      provider: 'flowrp',
      name: 'Personal Schedule Flow',
      owner: '',
      ownerId: '',
      owned: true,
    },
  ];
  await fixtures(page, {
    configured: true,
    flows: rows,
    triggerSummaries: async ({ flowIds }) => {
      requested.push(...flowIds);
      return flowIds.map((flowId) => ({
        flowId,
        triggers: [
          flowId === `flowrp~${sharedRpId}`
            ? {
                kind: 'connectorWebhook',
                connector: 'shared_microsoftforms',
                operationId: 'CreateFormWebhook',
              }
            : { kind: 'recurrence' },
        ],
      }));
    },
  });
  await page.route('**/api/session/profile?**', (route) =>
    route.fulfill({ json: { displayName: '高橋 彩', mail: 'aya@company.test' } }),
  );
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/#/environments/${tenant}`);
  const sharedRow = rowLink(page, /^Shared Forms Flow(?:\s|$)/);
  await expect(sharedRow).toBeVisible();
  await expect(sharedRow.locator('[id$="-owner"]')).toHaveText('高橋 彩');
  await expect(sharedRow.getByText('コネクターの Webhook', { exact: true })).toBeVisible();
  const personalRow = rowLink(page, /^Personal Schedule Flow(?:\s|$)/);
  await expect(personalRow.getByText('定期実行', { exact: true })).toBeVisible();
  expect(new Set(requested)).toEqual(new Set([`flowrp~${sharedRpId}`, `flowrp~${personalRpId}`]));
  await expect(
    page.getByRole('link', { name: /Shared Forms Flow を Power Automate/ }),
  ).toHaveAttribute(
    'href',
    `https://make.powerautomate.com/environments/${tenant}/flows/shared/${sharedRpId}/details`,
  );
  await expect(
    page.getByRole('link', { name: /Personal Schedule Flow を Power Automate/ }),
  ).toHaveAttribute(
    'href',
    `https://make.powerautomate.com/environments/${tenant}/flows/${personalRpId}/details`,
  );
});

test('account surface opens full 1-stage menu with SVG flags on hover, pins on click, and closes on Escape', async ({
  page,
}) => {
  await fixtures(page, { configured: true });
  await page.goto('/');
  const account = page.getByRole('button', { name: 'アカウント：person@example.test' });
  await account.hover();
  await expect(page.getByText('person@example.test', { exact: true })).toBeVisible();
  await expect(page.locator('#account-surface .locale-flag')).toHaveCount(3);
  await expect(page.getByRole('button', { name: 'サインアウト', exact: true })).toBeVisible();
  await account.click();
  await page.mouse.move(10, 400);
  await expect(page.getByRole('button', { name: 'サインアウト', exact: true })).toBeVisible();
  await account.press('Escape');
  await expect(account).toBeFocused();
  await expect(page.getByRole('button', { name: 'サインアウト', exact: true })).toHaveCount(0);
  await account.click();
  await expect(page.getByRole('button', { name: 'サインアウト', exact: true })).toBeVisible();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await account.press('Escape');
  await expect(page.getByRole('button', { name: 'サインアウト', exact: true })).toHaveCount(0);
  await expect(page.getByText('person@example.test', { exact: true })).toBeHidden();
});

test('header input does not consume IME composition and type-to-search respects owned controls', async ({
  page,
}) => {
  await fixtures(page, { configured: true });
  await page.goto('/');
  const search = page.getByRole('searchbox', { name: '環境を検索' });
  await search.fill('未確定');
  expect(
    await search.evaluate((element) => {
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      return element.dispatchEvent(event);
    }),
  ).toBe(true);
  expect(
    await search.evaluate((element) => {
      const event = new KeyboardEvent('keydown', {
        key: 'Escape',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      });
      return element.dispatchEvent(event);
    }),
  ).toBe(true);
  await expect(search).toHaveValue('未確定');
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await page.locator('body').click({ position: { x: 5, y: 500 } });
  await page.keyboard.press('P');
  await expect(search).toHaveValue('P');
  await expect(search).toBeFocused();
  await page.locator('.account-avatar').click();
  await page.keyboard.press('x');
  await page
    .locator('#account-surface')
    .getByRole('button', { name: 'English', exact: true })
    .click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('searchbox', { name: 'Search environments' })).toHaveValue('P');
});

test('independent facets preserve explicit choice and recover from failed metadata refresh', async ({
  page,
}) => {
  const sharedId = '44444444-4444-4444-4444-444444444444';
  const secondSolution = '55555555-5555-5555-5555-555555555555';
  const rows: Flow[] = [
    { ...baseFlow, name: 'Review 2', createdBy: 'Creator', modifiedBy: '編集者', state: 'draft' },
    {
      ...baseFlow,
      id: sharedId,
      workflowId: sharedId,
      ownerId: sharedId,
      name: 'Review 10',
      modifiedOn: '2026-09-21T12:00:00Z',
      modifiedBy: 'ผู้แก้ไข',
    },
  ];
  await fixtures(page, { configured: true, flows: rows });
  let release: () => void = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  let waitForMetadata = pending;
  let mode: 'pending' | 'failed' | 'ready' = 'pending';
  let calls = 0;
  const documents: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/document')) documents.push(request.url());
  });
  await page.route('**/api/flows/metadata?*', async (route) => {
    calls += 1;
    if (mode === 'pending') await waitForMetadata;
    if (mode === 'failed') {
      await route.fulfill({ status: 503, json: { error: 'MICROSOFT_UNAVAILABLE' } });
      return;
    }
    await route.fulfill({
      json: {
        available: true,
        solutionsAvailable: true,
        currentUserId: tenant,
        solutions: [
          {
            workflowId: workflow,
            solutionId: secondEnvironment,
            name: 'Finance',
            uniqueName: 'finance_a',
          },
          {
            workflowId: sharedId,
            solutionId: secondSolution,
            name: 'Finance',
            uniqueName: 'finance_b',
          },
        ],
      },
    });
  });
  await page.goto('/');
  await rowLink(page, /^Production(?:\s|$)/).click();
  await expect(rowLink(page, /^Review 10(?:\s|$)/)).toBeVisible();
  await expect(rowLink(page, /^Review 2(?:\s|$)/)).toBeVisible();
  const ownership = page.getByRole('combobox', { name: '所有', exact: true });
  await ownership.selectOption('all');
  mode = 'ready';
  release();
  await expect(page.getByRole('combobox', { name: 'ソリューション', exact: true })).toBeEnabled();
  await expect(ownership).toHaveValue('all');
  const automatic = ownership.locator('option[value="automatic"]');
  await expect(automatic).toHaveText('自動: 自分が所有');
  expect(await page.evaluate(() => location.hash)).toContain('ownership=all');
  const solution = page.getByRole('combobox', { name: 'ソリューション', exact: true });
  await expect(
    solution.getByRole('option', { name: 'Finance (finance_a) (1)', exact: true }),
  ).toHaveCount(1);
  await expect(
    solution.getByRole('option', { name: 'Finance (finance_b) (1)', exact: true }),
  ).toHaveCount(1);
  await solution.selectOption(secondSolution);
  await ownership.selectOption('owned');
  await expect(rowLink(page, /^Review 10(?:\s|$)/)).toHaveCount(0);
  await expect(ownership).toHaveValue('owned');
  await expect(automatic).toHaveText('自動: 表示可能なすべて');
  await ownership.selectOption('all');
  await expect(rowLink(page, /^Review 10(?:\s|$)/)).toBeVisible();
  await page.getByRole('combobox', { name: '並べ替え', exact: true }).selectOption('name-desc');
  mode = 'failed';
  await page.getByRole('button', { name: '更新', exact: true }).click();
  await expect(solution).toBeDisabled();
  await expect(
    page.getByText('ソリューション情報を取得できなかったため、すべて表示しています。'),
  ).toBeVisible();
  await expect(rowLink(page, /^Review 2(?:\s|$)/)).toBeVisible();
  expect(await page.evaluate(() => location.hash)).toContain(`solution=${secondSolution}`);
  mode = 'pending';
  const beforeRecovery = calls;
  waitForMetadata = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.getByRole('button', { name: '更新', exact: true }).click();
  await expect.poll(() => calls).toBe(beforeRecovery + 1);
  await expect(solution).toBeDisabled();
  await expect(rowLink(page, /^Review 2(?:\s|$)/)).toBeVisible();
  mode = 'ready';
  release();
  await expect(solution).toBeEnabled();
  await expect(solution).toHaveValue(secondSolution);
  await expect(rowLink(page, /^Review 2(?:\s|$)/)).toHaveCount(0);
  await solution.selectOption('all');
  await page.getByRole('combobox', { name: '状態', exact: true }).selectOption('draft');
  await expect(rowLink(page, /^Review 2(?:\s|$)/)).toBeVisible();
  await expect(rowLink(page, /^Review 10(?:\s|$)/)).toHaveCount(0);
  expect(documents).toEqual([]);
  expect(calls).toBeGreaterThanOrEqual(3);
});

test('Quick Jump mirrors filtered order and preserves keyboard focus with reduced motion', async ({
  page,
}) => {
  const rows = Array.from({ length: 24 }, (_, index): Flow => {
    const id = `22222222-2222-2222-2222-${String(index + 1).padStart(12, '0')}`;
    return {
      ...baseFlow,
      id,
      workflowId: id,
      name: index === 19 || index === 20 ? 'Duplicate' : `Review ${index + 1}`,
      modifiedBy: 'ผู้แก้ไขชื่อยาวสำหรับตรวจสอบหน้าจอ',
    };
  });
  const documentCalls: string[] = [];
  await fixtures(page, { configured: true, flows: rows });
  page.on('request', (request) => {
    if (request.url().includes('/api/document')) documentCalls.push(request.url());
  });
  await page.setViewportSize({ width: 1200, height: 650 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await rowLink(page, /^Production(?:\s|$)/).click();
  await page.getByRole('combobox', { name: '並べ替え', exact: true }).selectOption('name-desc');
  const rail = page.locator('.quick-jump');
  await expect(rail).toHaveAccessibleName('クイックジャンプ');
  await expect(rail).toBeVisible();
  const positions = await page.locator('.browse-content').evaluate((content) => ({
    railRight: content.querySelector('.quick-jump')?.getBoundingClientRect().right,
    listLeft: content.querySelector('.table-scroll')?.getBoundingClientRect().left,
  }));
  expect(positions.railRight).toBeLessThan(positions.listLeft ?? 0);
  await expect(page.getByRole('combobox', { name: 'ソリューション', exact: true })).toBeEnabled();
  expect(await rail.getByRole('button').allTextContents()).toEqual(
    await page.locator('.browse-list .browse-row-title strong').allTextContents(),
  );
  const first = rail.getByRole('button', { name: 'Duplicate へ移動（2件中1件目）', exact: true });
  const second = rail.getByRole('button', { name: 'Duplicate へ移動（2件中2件目）', exact: true });
  await first.focus();
  await page.keyboard.press('Enter');
  await expect(first).toBeFocused();
  await expect(
    page.locator('[data-browse-id="22222222-2222-2222-2222-000000000020"]'),
  ).toHaveAttribute('data-jump-arrival', 'true');
  await second.focus();
  await page.keyboard.press('Space');
  await expect(second).toBeFocused();
  await expect(
    page.locator('[data-browse-id="22222222-2222-2222-2222-000000000021"]'),
  ).toHaveAttribute('data-jump-arrival', 'true');
  await expect(
    page.locator('[data-browse-id="22222222-2222-2222-2222-000000000020"]'),
  ).not.toHaveAttribute('data-jump-arrival', 'true');
  await page.getByRole('searchbox', { name: 'フローを検索' }).fill('Review 24');
  await expect(rail.getByRole('button')).toHaveCount(1);
  await expect(page.locator('[data-jump-arrival]')).toHaveCount(0);
  await rail.getByRole('button').focus();
  const beforeNarrow = await page.locator('.table-scroll').evaluate((element) => element.scrollTop);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(rowLink(page, /^Review 24(?:\s|$)/)).toBeFocused();
  expect(await page.locator('.table-scroll').evaluate((element) => element.scrollTop)).toBe(
    beforeNarrow,
  );
  await selectLocale(page, 'th');
  await expect(rail).toBeHidden();
  const filters = page.getByRole('button', { name: 'ตัวกรองและการเรียงลำดับ' });
  await filters.click();
  await page.locator('#browse-options').click({ position: { x: 8, y: 8 } });
  await page.keyboard.press('x');
  await expect(page.getByRole('searchbox', { name: 'ค้นหาโฟลว์' })).toHaveValue('Review 24');
  await expect(page.getByRole('combobox', { name: 'เรียงลำดับ', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(filters).toBeFocused();
  await expect(page.getByText('ผู้แก้ไขชื่อยาวสำหรับตรวจสอบหน้าจอ', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const scan = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(scan.violations).toEqual([]);
  await page.screenshot({ path: 'test-results/browsing-th-facets-narrow.png', fullPage: true });
  expect(documentCalls).toEqual([]);
});

for (const deepLink of ['flows', 'editor'] as const) {
  test(`native history restores ancestors of a fresh ${deepLink} link`, async ({ page }) => {
    await fixtures(page, { configured: true });
    await page.route('**/outside', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<main>Previous document</main>' }),
    );
    const environment = `/#/environments/${tenant}`;
    const target = deepLink === 'editor' ? `${environment}/flows/${workflow}` : environment;
    await page.goto('/outside');
    await page.goto(target);
    await expect(
      page.getByRole('searchbox', {
        name: deepLink === 'editor' ? 'JSON内を検索' : 'フローを検索',
      }),
    ).toBeVisible();
    if (deepLink === 'editor') {
      await page.goBack();
      await expect(rowLink(page, /^Approval(?:\s|$)/)).toBeVisible();
    }
    await page.goBack();
    await expect(rowLink(page, /^Production(?:\s|$)/)).toBeVisible();
    await page.goBack();
    await expect(page.getByText('Previous document')).toBeVisible();
    await page.goForward();
    await expect(rowLink(page, /^Production(?:\s|$)/)).toBeVisible();
    const forward = page.getByRole('button', { name: '進む', exact: true });
    await expect(forward).toBeEnabled();
    await page.reload();
    await expect(forward).toBeEnabled();
    await forward.click();
    await expect(rowLink(page, /^Approval(?:\s|$)/)).toBeVisible();
    if (deepLink === 'editor') {
      await forward.click();
      await expect(page.getByRole('searchbox', { name: 'JSON内を検索' })).toBeVisible();
    }
    await expect(page).toHaveURL(target);
  });
}

test('switching accounts retires existing browser forward destinations', async ({ page }) => {
  await fixtures(page, { configured: true });
  await page.goto('/');
  await rowLink(page, /^Production(?:\s|$)/).click();
  await page.getByRole('searchbox', { name: 'フローを検索' }).fill('Approval');
  await page.goBack();
  const forward = page.getByRole('button', { name: '進む', exact: true });
  await expect(forward).toBeEnabled();
  await page.getByRole('button', { name: 'アカウント：person@example.test' }).click();
  await page.getByRole('button', { name: 'アカウントを切り替え' }).click();
  await expect(page.getByRole('button', { name: 'アカウント：other1@example.test' })).toBeVisible();
  await expect(forward).toBeDisabled();
  let resume!: () => void;
  const pending = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route('**/api/session', async (route) => {
    await pending;
    await route.fallback();
  });
  const started = page.waitForRequest('**/api/session');
  await page.reload();
  await started;
  await page.goForward();
  await expect(page).toHaveURL('/#/');
  resume();
  await expect(forward).toBeDisabled();
  await expect(page.getByRole('searchbox', { name: '環境を検索' })).toHaveValue('');
});

test('three-screen navigation uses directional view transitions while same-screen updates and reduced motion skip them', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const original = document.startViewTransition?.bind(document);
    const recorded: Array<{ direction: string | null; hash: string }> = [];
    (
      window as Window & { __viewTransitions?: Array<{ direction: string | null; hash: string }> }
    ).__viewTransitions = recorded;
    if (!original) return;
    document.startViewTransition = ((update: () => Promise<void> | void) =>
      original(async () => {
        await update();
        recorded.push({
          direction: document.documentElement.getAttribute('data-page-direction'),
          hash: location.hash,
        });
      })) as Document['startViewTransition'];
  });
  const transitions = () =>
    page.evaluate(
      () =>
        (
          window as Window & {
            __viewTransitions?: Array<{ direction: string | null; hash: string }>;
          }
        ).__viewTransitions ?? [],
    );
  const transitionCount = async () => (await transitions()).length;
  await fixtures(page, { configured: true });
  await page.goto('/');
  await rowLink(page, /^Production(?:\s|$)/).click();
  await expect(rowLink(page, /^Approval(?:\s|$)/)).toBeVisible();
  await expect.poll(transitionCount).toBe(1);
  expect((await transitions())[0]?.direction).toBe('forward');

  // Filtering, searching, favoriting, and refreshing on the same screen do not slide.
  await page.getByRole('searchbox', { name: 'フローを検索' }).fill('Approval');
  await page.getByRole('searchbox', { name: 'フローを検索' }).fill('');
  await page.getByRole('combobox', { name: '並べ替え', exact: true }).selectOption('name-asc');
  await page.getByRole('button', { name: 'お気に入りのみ', exact: true }).click();
  await page.getByRole('button', { name: 'お気に入りのみ', exact: true }).click();
  await page.getByRole('button', { name: '更新', exact: true }).click();
  await expect(page.getByRole('button', { name: '更新', exact: true })).toBeEnabled();
  expect(await transitions()).toHaveLength(1);

  await rowLink(page, /^Approval(?:\s|$)/).click();
  await expect(page.getByRole('heading', { name: 'Approval' })).toBeVisible();
  await expect.poll(transitionCount).toBe(2);
  expect((await transitions())[1]?.direction).toBe('forward');

  await page.getByRole('button', { name: 'フロー一覧へ戻る', exact: true }).click();
  await expect(rowLink(page, /^Approval(?:\s|$)/)).toBeVisible();
  await expect.poll(transitionCount).toBe(3);
  expect((await transitions())[2]?.direction).toBe('backward');

  await page.getByRole('button', { name: '環境一覧へ戻る', exact: true }).click();
  await expect(rowLink(page, /^Production(?:\s|$)/)).toBeVisible();
  await expect.poll(transitionCount).toBe(4);
  expect((await transitions())[3]?.direction).toBe('backward');

  await page.getByRole('button', { name: '進む', exact: true }).click();
  await expect(rowLink(page, /^Approval(?:\s|$)/)).toBeVisible();
  await expect.poll(transitionCount).toBe(5);
  expect((await transitions())[4]?.direction).toBe('forward');

  await page.getByRole('button', { name: '環境一覧へ戻る', exact: true }).click();
  await expect(rowLink(page, /^Production(?:\s|$)/)).toBeVisible();
  await expect.poll(transitionCount).toBe(6);
  expect((await transitions())[5]?.direction).toBe('backward');
});

test('reduced motion skips directional view transitions across screens', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    const original = document.startViewTransition?.bind(document);
    let calls = 0;
    (window as Window & { __viewTransitionCalls?: () => number }).__viewTransitionCalls = () =>
      calls;
    if (!original) return;
    document.startViewTransition = ((update: () => Promise<void> | void) => {
      calls += 1;
      return original(update);
    }) as Document['startViewTransition'];
  });
  await fixtures(page, { configured: true });
  await page.goto('/');
  await rowLink(page, /^Production(?:\s|$)/).click();
  await expect(rowLink(page, /^Approval(?:\s|$)/)).toBeVisible();
  await rowLink(page, /^Approval(?:\s|$)/).click();
  await expect(page.getByRole('heading', { name: 'Approval' })).toBeVisible();
  await page.getByRole('button', { name: 'フロー一覧へ戻る', exact: true }).click();
  await expect(rowLink(page, /^Approval(?:\s|$)/)).toBeVisible();
  await page.getByRole('button', { name: '環境一覧へ戻る', exact: true }).click();
  await expect(rowLink(page, /^Production(?:\s|$)/)).toBeVisible();
  expect(
    await page.evaluate(
      () =>
        (window as Window & { __viewTransitionCalls?: () => number }).__viewTransitionCalls?.() ??
        0,
    ),
  ).toBe(0);
});

test('flow status lamp renders iconographic state and silent metadata loading avoids placeholder text', async ({
  page,
}) => {
  let releaseMetadata!: () => void;
  const pendingMetadata = new Promise<void>((resolve) => {
    releaseMetadata = resolve;
  });
  await fixtures(page, {
    configured: true,
    metadata: async () => {
      await pendingMetadata;
      return {
        available: true,
        solutionsAvailable: true,
        currentUserId: tenant,
        solutions: [
          {
            workflowId: workflow,
            solutionId: secondEnvironment,
            name: 'Business',
            uniqueName: 'business',
          },
        ],
      };
    },
  });
  await page.goto('/');
  await rowLink(page, /^Production(?:\s|$)/).click();
  await expect(rowLink(page, /^Approval(?:\s|$)/)).toBeVisible();

  const solution = page.getByRole('combobox', { name: 'ソリューション', exact: true });
  const ownership = page.getByRole('combobox', { name: '所有', exact: true });
  await expect(solution).toBeDisabled();
  await expect(ownership).toBeEnabled();
  await expect(
    page.locator('.browse-facet:has(select[aria-label="ソリューション"]) .browse-facet-shimmer'),
  ).toBeVisible();
  await expect(page.getByText('ソリューションを取得中…')).toHaveCount(0);
  await expect(page.getByText('所有者情報を確認中…')).toHaveCount(0);

  releaseMetadata();
  await expect(solution).toBeEnabled();

  const flowRow = rowLink(page, /^Approval(?:\s|$)/);
  await expect(flowRow).toHaveAccessibleName(/Approval.*有効/);
  const lamp = flowRow.locator('.state-lamp');
  await expect(lamp).toHaveAttribute('data-flow-state', 'active');
  await expect(lamp.locator('svg')).toBeVisible();
  const visibleStatusText = await flowRow.locator('.browse-row-title').evaluate((title) =>
    Array.from(title.querySelectorAll('*'))
      .filter((el) => !el.classList.contains('visually-hidden'))
      .map((el) => el.textContent ?? '')
      .join(' '),
  );
  expect(visibleStatusText).not.toContain('有効');

  await lamp.hover();
  await expect(page.getByRole('tooltip', { name: '有効' })).toBeVisible();
});
