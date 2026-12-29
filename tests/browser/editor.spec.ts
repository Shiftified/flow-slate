import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import type { UploadRejection } from '../../src/contracts/editor.js';
import { headerPoint, observeGraphs, verifyRenderedGraphs } from './graph-observation.js';

const tenant = '11111111-1111-1111-1111-111111111111';
const id = '22222222-2222-2222-2222-222222222222';
const initial = {
  $schema:
    'https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#',
  contentVersion: '1.0.0.0',
  triggers: {},
  actions: { Before: { type: 'Compose', inputs: 'original' } },
  extra: { unknown: 'preserve' },
};
const text = JSON.stringify(initial, null, 2);
const hash = createHash('sha256').update(JSON.stringify(initial)).digest('hex');
const answer = JSON.stringify({
  baseSha256: hash,
  summary: 'Rename consistently',
  patch: [
    { op: 'add', path: '/actions/After', value: { type: 'Compose', inputs: 'changed' } },
    { op: 'remove', path: '/actions/Before' },
  ],
});
type Hooks = {
  prompt: string;
  opened: string[];
  closed: number;
  failCopy: boolean;
  failPaste: boolean;
  delayCopy: boolean;
  finishCopy: (() => void) | null;
  delayPaste: boolean;
  finishPaste: (() => void) | null;
};
declare global {
  interface Window {
    testEditor: Hooks;
  }
}

const localeLabels = { ja: '日本語', th: 'ไทย', en: 'English' } as const;
async function selectLocale(page: Page, locale: keyof typeof localeLabels) {
  await page.locator('.account-avatar').click();
  await page
    .locator('#account-surface')
    .getByRole('button', { name: localeLabels[locale], exact: true })
    .click();
  await page.keyboard.press('Escape');
  await expect(page.locator('#account-surface')).toBeHidden();
}

async function fixture(
  page: Page,
  capability = 'writable',
  unknown = false,
  initialText = text,
  options: {
    name?: string;
    beforeDocument?: () => Promise<void>;
    beforeUpload?: () => Promise<void>;
    provider?: 'flowrp';
    shared?: boolean;
    pendingText?: string;
    rejection?: UploadRejection;
    uploadIssue?: 'drift' | 'conflict' | 'backup' | 'expired';
    backups?: {
      id: string;
      savedAt: string;
      size: number;
      text: string;
      flowMismatch?: boolean;
    }[];
    flows?: Record<string, unknown>[];
    donorActionsByFlow?: Record<
      string,
      {
        actions: {
          id: string;
          actionName: string;
          connector: string;
          apiId: string;
          operationId: string;
          parameters?: Record<string, unknown>;
        }[];
      }
    >;
    connectionReferences?: { connectionName: string; connector: string }[];
  } = {},
) {
  const flowName = options.name ?? 'Approval';
  const external: string[] = [];
  const writes: string[] = [];
  const reconciliations: unknown[] = [];
  let flowReads = 0;
  let backupReads = 0;
  let current = initialText;
  let currentFlows = options.flows ?? [];
  let currentConnectionReferences = options.connectionReferences;
  await page.addInitScript(() => {
    window.testEditor = {
      prompt: '',
      opened: [],
      closed: 0,
      failCopy: false,
      failPaste: false,
      delayCopy: false,
      finishCopy: null,
      delayPaste: false,
      finishPaste: null,
    };
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (value: string) => {
          if (window.testEditor.failCopy) throw Error('permission denied');
          if (window.testEditor.delayCopy)
            await new Promise<void>((resolve) => {
              window.testEditor.finishCopy = resolve;
            });
          window.testEditor.prompt = value;
        },
        readText: async () => {
          if (window.testEditor.failPaste) throw Error('permission denied');
          if (window.testEditor.delayPaste)
            await new Promise<void>((resolve) => {
              window.testEditor.finishPaste = resolve;
            });
          return window.testEditor.prompt;
        },
      },
    });
    window.open = ((url: string) => {
      window.testEditor.opened.push(String(url));
      return null;
    }) as typeof window.open;
    window.close = () => {
      window.testEditor.closed += 1;
    };
  });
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
      case '/api/session':
        body = { tenantId: tenant, account: { tenantId: tenant, name: 'person@example.test' } };
        break;
      case '/api/environments':
        body = {
          environments: [
            {
              id: tenant,
              name: 'Production',
              url: 'https://company.crm.dynamics.com',
              type: 'Production',
            },
          ],
          excluded: 0,
        };
        break;
      case '/api/flows':
        flowReads += 1;
        body = { flows: currentFlows, quarantined: 0 };
        break;
      case '/api/flows/trigger-summaries':
        body = {
          summaries: url.searchParams.getAll('flowId').map((flowId) => ({ flowId, triggers: [] })),
        };
        break;
      case '/api/flows/donor-actions': {
        const requestedFlowId = url.searchParams.get('flowId') ?? '';
        body = options.donorActionsByFlow?.[requestedFlowId] ?? { actions: [] };
        break;
      }
      case '/api/flows/metadata':
        body = { available: true, solutionsAvailable: true, currentUserId: '', solutions: [] };
        break;
      case '/api/document':
        await options.beforeDocument?.();
        body = {
          sessionId: id,
          name: flowName,
          state: 'active',
          modifiedOn: '2026-11-19T03:42:10Z',
          ...(currentConnectionReferences !== undefined
            ? { connectionReferences: currentConnectionReferences }
            : {}),
          text: current,
          pendingText: options.pendingText ?? null,
          capability,
          provider: options.provider,
          ...(options.shared ? { shared: true } : {}),
        };
        break;
      case '/api/document/backups':
        backupReads += 1;
        body = {
          backups: (options.backups ?? []).map(({ id: backupId, savedAt, size }) => ({
            id: backupId,
            savedAt,
            size,
          })),
        };
        break;
      case '/api/document/backup': {
        const requestedId = url.searchParams.get('backupId') ?? '';
        const match = (options.backups ?? []).find((item) => item.id === requestedId);
        if (!match) {
          await route.fulfill({
            status: 404,
            json: { error: 'NOT_FOUND' },
            headers: { 'X-FlowSlate-Instance': 'local-1' },
          });
          return;
        }
        if (match.flowMismatch) {
          await route.fulfill({
            status: 409,
            json: { error: 'BACKUP_FLOW_MISMATCH' },
            headers: { 'X-FlowSlate-Instance': 'local-1' },
          });
          return;
        }
        body = { text: match.text };
        break;
      }
      case '/api/document/upload': {
        const submitted = route.request().postDataJSON();
        writes.push(submitted.text);
        await options.beforeUpload?.();
        if (options.uploadIssue === 'expired') {
          await route.fulfill({ status: 409, json: { error: 'DOCUMENT_EXPIRED' } });
          return;
        }
        if (options.uploadIssue === 'backup') {
          await route.fulfill({ status: 500, json: { error: 'BACKUP_FAILED' } });
          return;
        }
        if (options.uploadIssue === 'drift') {
          await route.fulfill({ status: 409, json: { error: 'REMOTE_DRIFT' } });
          return;
        }
        if (options.uploadIssue === 'conflict') {
          body = { outcome: 'conflict', document: null };
          break;
        }
        if (options.rejection) {
          body = {
            outcome: unknown ? 'unknown' : 'unchanged',
            document: null,
            rejection: options.rejection,
          };
          break;
        }
        current = submitted.text;
        body = unknown
          ? { outcome: 'unknown', document: null }
          : {
              outcome: 'verified',
              document: {
                sessionId: id,
                name: flowName,
                state: 'inactive',
                modifiedOn: '2026-11-19T04:50:00Z',
                ...(currentConnectionReferences !== undefined
                  ? { connectionReferences: currentConnectionReferences }
                  : {}),
                text: current,
                pendingText: null,
                capability,
                provider: options.provider,
              },
            };
        break;
      }
      case '/api/document/reconcile':
        reconciliations.push(route.request().postDataJSON());
        if (options.pendingText && options.rejection) {
          body = { outcome: 'unchanged', document: null, rejection: options.rejection };
          break;
        }
        if (options.pendingText) {
          body = {
            outcome: route.request().postDataJSON().acknowledgeUnchanged ? 'unchanged' : 'unknown',
            document: null,
          };
          break;
        }
        body = {
          outcome: 'verified',
          document: {
            sessionId: id,
            name: flowName,
            ...(currentConnectionReferences !== undefined
              ? { connectionReferences: currentConnectionReferences }
              : {}),
            text: current,
            pendingText: null,
            capability,
          },
        };
        break;
      default:
        throw Error(`Unexpected API ${url.pathname}`);
    }
    await route.fulfill({ json: body, headers: { 'X-FlowSlate-Instance': 'local-1' } });
  });
  const flowId = options.provider === 'flowrp' ? `flowrp~${id}` : id;
  await page.goto(`/#/environments/${tenant}/flows/${flowId}`);
  await expect(page.getByRole('heading', { name: flowName })).toBeVisible();
  await expect(page.locator('.monaco-diff-editor')).toBeVisible();
  return {
    external,
    writes,
    reconciliations,
    flowReads: () => flowReads,
    backupReads: () => backupReads,
    setFlows: (nextFlows: Record<string, unknown>[]) => {
      currentFlows = nextFlows;
    },
    setCurrent: (nextText: string) => {
      current = nextText;
    },
    setConnectionReferences: (next?: { connectionName: string; connector: string }[]) => {
      currentConnectionReferences = next;
    },
    setUploadIssue: (nextIssue?: 'drift' | 'conflict' | 'backup' | 'expired') => {
      options.uploadIssue = nextIssue;
    },
  };
}
const workflow = (page: Page) => page.locator('.editor-workflow');
const step = (page: Page, number: number) => workflow(page).locator(`[data-step="${number}"]`);

async function expectProgress(page: Page, current: number | null, complete: number[]) {
  const steps = current === 5 ? [1, 2, 3, 4, 5] : [1, 2, 3, 4];
  await expect
    .poll(() =>
      workflow(page)
        .locator('[data-step]:visible')
        .evaluateAll((sections) =>
          sections.map((section) => ({
            number: Number(section.getAttribute('data-step')),
            current: section.getAttribute('aria-current') === 'step',
            complete: section.getAttribute('data-complete') === 'true',
          })),
        ),
    )
    .toEqual(
      steps.map((number) => ({
        number,
        current: current === number,
        complete: complete.includes(number),
      })),
    );
}

async function sectionPositions(page: Page) {
  return workflow(page).evaluate((pane) => {
    const top = pane.getBoundingClientRect().top;
    return Array.from(pane.querySelectorAll('[data-step]'), (section) =>
      Math.round(section.getBoundingClientRect().top - top),
    );
  });
}

async function edit(page: Page, value: string) {
  const area = page.getByRole('textbox', { name: '編集後の定義', exact: true });
  await area.focus();
  await page.keyboard.press('Control+a');
  await area.evaluate((element, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    element.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  }, value);
}
async function exported(page: Page) {
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: /^(JSONを保存|Save JSON|บันทึก JSON)$/ }).click();
  const item = await download;
  return readFile((await item.path()) as string, 'utf8');
}
async function manualAnswer(page: Page) {
  const field = page.getByRole('textbox', { name: 'チャットの回答', exact: true });
  if (!(await field.isVisible())) {
    await page.getByRole('button', { name: '手動で貼り付け', exact: true }).click();
  }
  return field;
}
async function uploadEdits(page: Page) {
  await page.getByRole('button', { name: '変更をアップロード', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Approval', exact: true });
  await expect(dialog).toContainText('Production');
  await dialog.getByRole('button', { name: 'アップロード', exact: true }).click();
}

test('request and copy controls stay reachable below Monaco in narrow editor layouts', async ({
  page,
}) => {
  await fixture(page);
  const monaco = page.locator('.monaco-host');
  const request = step(page, 1).getByRole('textbox', { name: '変更したい内容を入力' });
  const copy = step(page, 2).getByRole('button', { name: 'コピーしてチャットを開く' });

  for (const [width, height] of [
    [390, 844],
    [640, 900],
    [768, 1024],
    [900, 800],
  ]) {
    await page.setViewportSize({ width, height });
    const monacoBottom = await monaco.evaluate((element) => element.getBoundingClientRect().bottom);
    for (const control of [request, copy]) {
      const top = await control.evaluate((element) => element.getBoundingClientRect().top);
      expect(top, `${width}x${height}`).toBeGreaterThanOrEqual(monacoBottom);
    }
  }
  for (const width of [901, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    const monacoRight = await monaco.evaluate((element) => element.getBoundingClientRect().right);
    for (const control of [request, copy]) {
      const left = await control.evaluate((element) => element.getBoundingClientRect().left);
      expect(left, `${width}x800`).toBeGreaterThanOrEqual(monacoRight);
    }
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await request.click();
  await request.fill('Rename the action');
  await copy.click();
  await expect.poll(() => page.evaluate(() => window.testEditor.opened)).toHaveLength(1);
  await page.screenshot({ path: 'test-results/editor-workflow-390x844.png', fullPage: true });
});

test('Tab and Shift+Tab leave the editable JSON pane without changing Modified', async ({
  page,
}) => {
  await fixture(page);
  const modified = page.getByRole('textbox', { name: '編集後の定義', exact: true });
  const original = page.getByRole('textbox', { name: '元の定義（読み取り専用）', exact: true });
  const settings = page.getByRole('button', { name: '表示設定', exact: true });

  await modified.focus();
  await page.keyboard.press('Tab');
  await expect(workflow(page).locator(':focus')).toBeFocused();

  await modified.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(original).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(settings).toBeFocused();
  expect(await exported(page)).toBe(text);

  await modified.focus();
  await page.keyboard.press('Control+m');
  await page.keyboard.press('Tab');
  await expect(modified).toBeFocused();
  expect(await exported(page)).not.toBe(text);

  await modified.focus();
  await page.keyboard.press('Control+m');
  await page.keyboard.press('Tab');
  await expect(workflow(page).locator(':focus')).toBeFocused();
});

test('real Monaco patch is one undo transaction, preserves locale and verifies upload', async ({
  page,
}) => {
  const f = await fixture(page);
  const upload = page.getByRole('button', { name: '変更をアップロード' });
  await expectProgress(page, 1, []);
  await expect(upload).toBeDisabled();
  await expect(upload).toBeInViewport({ ratio: 1 });
  await page.screenshot({ animations: 'disabled', path: 'test-results/workflow-initial-ja.png' });
  await (await manualAnswer(page)).fill(answer);
  await page.getByRole('button', { name: '変更を確認', exact: true }).click();
  await page
    .getByRole('dialog', { name: '変更を確認' })
    .getByRole('button', { name: 'エディターに適用', exact: true })
    .click();
  await expect(upload).toBeEnabled();
  await expectProgress(page, 4, [3]);
  await expect(upload).toBeInViewport({ ratio: 1 });
  const applied = page.getByRole('navigation', { name: '適用した変更' });
  const next = applied.getByRole('button', { name: '次の変更' });
  const previous = applied.getByRole('button', { name: '前の変更' });
  const modified = page.getByRole('textbox', { name: '編集後の定義', exact: true });
  const selected = () =>
    modified.evaluate((element) => {
      const { text, selectionStart, selectionEnd } = (
        element as HTMLElement & {
          editContext: { text: string; selectionStart: number; selectionEnd: number };
        }
      ).editContext;
      return text.slice(selectionStart, selectionEnd);
    });
  await expect(previous).toBeDisabled();
  await applied.getByRole('button', { name: '削除 /actions/Before' }).click();
  await expect.poll(selected).toBe('"actions"');
  await next.focus();
  await next.press('Enter');
  await expect(next).toBeFocused();
  await expect(next).toBeDisabled();
  await applied.getByRole('button', { name: '追加 /actions/After' }).click();
  await expect.poll(selected).toBe('"After"');
  const navRight = () => applied.evaluate((el) => el.getBoundingClientRect().right);
  const editorRight = () =>
    page.locator('.monaco-host').evaluate((el) => el.getBoundingClientRect().right);
  expect(await navRight()).toBeCloseTo(await editorRight(), 0);
  await page.screenshot({ path: 'test-results/editor-applied-navigation-ja.png', fullPage: true });
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 844 });
  await applied.scrollIntoViewIfNeeded();
  expect(await navRight()).toBeCloseTo(await editorRight(), 0);
  await expect(applied.getByRole('button', { name: '追加 /actions/After' })).toBeInViewport();
  await applied.screenshot({ path: 'test-results/editor-applied-navigation-narrow-ja.png' });
  if (desktop) await page.setViewportSize(desktop);
  await previous.click();
  await expect(applied.getByRole('button', { name: '削除 /actions/Before' })).toBeVisible();
  const patched = JSON.parse(await exported(page));
  expect(patched.actions.After.inputs).toBe('changed');
  expect(patched.actions.Before).toBeUndefined();
  expect(patched.extra).toEqual(initial.extra);
  await page.getByRole('button', { name: '元に戻す', exact: true }).click();
  await expect(upload).toBeVisible();
  await expect(upload).toBeDisabled();
  await expect(applied).toHaveCount(0);
  expect(JSON.parse(await exported(page))).toEqual(initial);
  await page.getByRole('button', { name: 'やり直す', exact: true }).click();
  await expect(upload).toBeEnabled();
  await expectProgress(page, 4, []);
  await selectLocale(page, 'th');
  expect(JSON.parse(await exported(page))).toEqual(patched);
  await page.screenshot({ path: 'test-results/editor-th.png', fullPage: true });
  await selectLocale(page, 'ja');
  await uploadEdits(page);
  await expect(step(page, 4).getByRole('status')).toHaveText('保存済み · 送信した内容と一致');
  await step(page, 4).screenshot({ path: 'test-results/editor-upload-verified-ja.png' });
  expect(f.writes).toHaveLength(1);
  expect(JSON.parse(f.writes[0] as string)).toEqual(patched);
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-save-success-ja.png' });
  await expectProgress(page, null, [4]);
  await expect(step(page, 5)).toHaveCount(0);
  await expect(upload).toHaveCount(0);
  expect(f.external).toEqual([]);
});

test('review compares with current Modified and requires confirmation before one local edit', async ({
  page,
}) => {
  const original = {
    ...initial,
    parameters: { $connections: { defaultValue: { primary: { id: 'old-connection' } } } },
  };
  const modified = {
    ...original,
    actions: { Before: { ...initial.actions.Before, inputs: 'manual-only-edit' } },
  };
  const modifiedText = JSON.stringify(modified, null, 2);
  const reviewedParameters = {
    $connections: { defaultValue: { primary: { id: 'new-connection' } } },
  };
  const reply = JSON.stringify({
    baseSha256: createHash('sha256').update(JSON.stringify(modified)).digest('hex'),
    summary: 'Change the connection',
    patch: [{ op: 'replace', path: '/parameters', value: reviewedParameters }],
  });
  const f = await fixture(page, 'writable', false, JSON.stringify(original, null, 2));
  await edit(page, modifiedText);
  const answerField = await manualAnswer(page);
  await answerField.fill(reply);
  const prepare = page.getByRole('button', { name: '変更を確認', exact: true });
  await prepare.click();
  const review = page.getByRole('dialog', { name: '変更を確認' });
  await expect(review).toBeVisible();
  const cancelReview = review.getByRole('button', { name: 'キャンセル', exact: true });
  await expect(cancelReview).toBeFocused();
  await expect(
    review.getByText('/parameters/$connections/defaultValue/primary/id', { exact: true }),
  ).toBeVisible();
  await expect(review.getByText('接続参照', { exact: true }).first()).toBeVisible();
  await expect(review.getByText('primary の接続先')).toBeVisible();
  await expect(review.locator('mark')).toHaveText(['old', 'new']);
  await expect(review).toContainText('old-connection');
  await expect(review).toContainText('new-connection');
  await expect(review).not.toContainText('manual-only-edit');
  await expect(page.locator('.editor-layout .monaco-diff-editor')).toContainText('old-connection');
  await expect(page.locator('.editor-layout .monaco-diff-editor')).not.toContainText(
    'new-connection',
  );
  expect(f.writes).toEqual([]);
  await page.screenshot({ path: 'test-results/editor-patch-review-ja.png', fullPage: true });
  await review.screenshot({ path: 'test-results/editor-patch-review-dialog-ja.png' });
  await cancelReview.click();
  await expect(review).toBeHidden();
  await expect(prepare).toBeFocused();
  await page.evaluate(() => {
    window.testEditor.prompt = 'overwritten';
  });
  await page.getByRole('button', { name: '変更内容をもう一度確認' }).click();
  await expect(review).toContainText('new-connection');
  await cancelReview.click();
  expect(await exported(page)).toBe(modifiedText);

  await page.evaluate((value) => {
    window.testEditor.prompt = value;
  }, reply);
  await page.getByRole('button', { name: '回答を貼り付けて確認', exact: true }).click();
  await expect(review).toBeVisible();
  await review.getByRole('button', { name: 'エディターに適用', exact: true }).click();
  await expect(review).toBeHidden();
  expect(JSON.parse(await exported(page))).toEqual({ ...modified, parameters: reviewedParameters });
  await page.getByRole('button', { name: '元に戻す', exact: true }).click();
  expect(await exported(page)).toBe(modifiedText);
  expect(f.writes).toEqual([]);
  expect(f.external).toEqual([]);
});

test('editing during a delayed clipboard read cannot prepare a review for the old version', async ({
  page,
}) => {
  const f = await fixture(page);
  await page.evaluate((value) => {
    window.testEditor.prompt = value;
    window.testEditor.delayPaste = true;
  }, answer);
  await page.getByRole('button', { name: '回答を貼り付けて確認', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.testEditor.finishPaste !== null)).toBe(true);
  const edited = JSON.stringify({ ...initial, contentVersion: '2' }, null, 2);
  await edit(page, edited);
  await page.evaluate(() => window.testEditor.finishPaste?.());
  await expect(page.locator('.editor-workflow [role="alert"]')).toBeVisible();
  await expect(page.getByRole('dialog', { name: '変更を確認' })).toHaveCount(0);
  expect(await exported(page)).toBe(edited);
  expect(f.writes).toEqual([]);
});

test('invalid and wrong-base answers do not change Monaco; invalid JSON can be exported', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let lastCopy: string | undefined;
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        readText: async () => lastCopy,
        writeText: async (value: string) => {
          if (lastCopy !== undefined) throw new DOMException('Denied', 'NotAllowedError');
          lastCopy = value;
        },
      },
    });
  });
  const f = await fixture(page, 'writable', false, text, { name: '経費 / Review: draft?' });
  for (const value of ['[]', answer.replace(hash, 'b'.repeat(64))]) {
    await (await manualAnswer(page)).fill(value);
    await page.getByRole('button', { name: '変更を確認', exact: true }).click();
    await expect(page.locator('.editor-workflow [role="alert"]')).toBeVisible();
    expect(JSON.parse(await exported(page))).toEqual(initial);
  }
  await edit(page, '{ invalid');
  await expect(page.getByRole('button', { name: '変更をアップロード' })).toBeDisabled();
  expect(await exported(page)).toBe('{ invalid');
  const trigger = page.getByRole('button', { name: 'JSONをプレビュー', exact: true });
  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'JSONをプレビュー' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  const preview = dialog.getByRole('textbox', { name: '編集後の定義' });
  await expect(preview).toHaveValue('{ invalid');
  const copy = dialog.getByRole('button', { name: 'JSONをコピー', exact: true });
  await copy.focus();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await expect(preview).toHaveValue('{ invalid');
  await copy.click();
  await expect(dialog.getByRole('status')).toHaveText('JSONをコピーしました。');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('{ invalid');
  await copy.click();
  await expect(dialog.getByRole('status')).toContainText('選択中のテキストを手動でコピー');
  await expect(preview).toBeFocused();
  expect(
    await preview.evaluate((el) => {
      const area = el as HTMLTextAreaElement;
      return area.value.slice(area.selectionStart, area.selectionEnd);
    }),
  ).toBe('{ invalid');
  const downloaded = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'JSONを保存', exact: true }).click();
  const file = await downloaded;
  expect(file.suggestedFilename()).toBe('FlowSlate-経費 _ Review_ draft_.json');
  expect(await readFile((await file.path()) as string, 'utf8')).toBe('{ invalid');
  await page.screenshot({ path: 'test-results/editor-json-export-ja.png', animations: 'disabled' });
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  expect(f.writes).toEqual([]);
  await expect(page.locator('.squiggly-error').first()).toBeVisible();
  await expect(
    page.getByText(
      'JSONの構文や構造に誤りがあります。修正するまで適用やアップロードはできません。',
    ),
  ).toBeVisible();
});
test('clipboard success precedes chat opening, denial has manual fallback, stale copy opens no chat', async ({
  page,
}) => {
  await fixture(page);
  await page
    .getByRole('textbox', { name: '変更したい内容を入力', exact: true })
    .fill('Rename appropriately');
  const copy = page.getByRole('button', { name: 'コピーしてチャットを開く', exact: true }).first();
  await page.evaluate(() => {
    window.testEditor.failCopy = true;
  });
  await copy.click();
  await expect(page.getByRole('textbox', { name: 'プロンプト全文' })).toBeVisible();
  expect(await page.evaluate(() => window.testEditor.opened)).toEqual([]);
  await page.evaluate(() => {
    window.testEditor.failCopy = false;
    window.testEditor.delayCopy = true;
  });
  await copy.click();
  await expect(copy).toBeDisabled();
  await expect.poll(() => page.evaluate(() => window.testEditor.finishCopy !== null)).toBe(true);
  await edit(page, JSON.stringify({ ...initial, extra: { changed: true } }, null, 2));
  await page.evaluate(() => window.testEditor.finishCopy?.());
  await expect(
    page.getByText('処理中に編集内容が変わりました。現在の内容でもう一度お試しください。'),
  ).toBeVisible();
  expect(await page.evaluate(() => window.testEditor.opened)).toEqual([]);
  await page.evaluate(() => {
    window.testEditor.delayCopy = false;
  });
  await copy.click();
  await expect(
    page.getByRole('button', { name: '回答を貼り付けて確認', exact: true }),
  ).toBeEnabled();
  const hooks = await page.evaluate(() => ({
    prompt: window.testEditor.prompt,
    opened: window.testEditor.opened,
  }));
  expect(hooks.opened).toHaveLength(1);
  expect(hooks.prompt).toContain('CURRENT_DEFINITION_JSON');
  expect(hooks.prompt).toContain('````json');
});
test('formatting-only edits are protected from discard without enabling an upload', async ({
  page,
}) => {
  const f = await fixture(page);
  const formatted = JSON.stringify(initial);
  await edit(page, formatted);
  await expect(page.getByRole('button', { name: '変更をアップロード' })).toBeDisabled();

  await page.getByRole('button', { name: '再読み込み', exact: true }).click();
  const reloadDialog = page.locator('dialog.leave-dialog[open]');
  await expect(reloadDialog).toBeVisible();
  await reloadDialog.getByRole('button', { name: '編集を続ける', exact: true }).click();
  await expect(reloadDialog).toBeHidden();
  expect(await exported(page)).toBe(formatted);

  await page.getByRole('button', { name: 'フロー一覧へ戻る', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '編集画面を離れますか？' })).toBeVisible();
  await page.getByRole('button', { name: '編集を続ける', exact: true }).click();
  expect(await exported(page)).toBe(formatted);
  expect(f.writes).toEqual([]);
});

test('a pasted or bookmarked FlowSlate link asks before leaving unsaved edits', async ({
  page,
}) => {
  await fixture(page);
  await edit(page, JSON.stringify({ ...initial, actions: {} }));
  const flowUrl = page.url();
  const dialog = page.locator('dialog.leave-dialog');
  const paste = () =>
    page.evaluate((path) => {
      window.location.hash = path;
    }, `#/environments/${tenant}`);
  await paste();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button').first().click();
  await expect(dialog).toBeHidden();
  expect(page.url()).toBe(flowUrl);
  expect(JSON.parse(await exported(page)).actions).toEqual({});

  await paste();
  await dialog.getByRole('button').last().click();
  await expect(page).toHaveURL(new RegExp(`#/environments/${tenant}$`));
  await page.goBack();
  await expect(page).toHaveURL(flowUrl);
  await expect(page.locator('.monaco-diff-editor')).toBeVisible();
  await expect(dialog).toBeHidden();
  await edit(page, JSON.stringify({ ...initial, actions: {} }));
  await page.goForward();
  await expect(dialog).toBeVisible();
});

test('dirty navigation can be canceled and unknown upload is reconciled without retry', async ({
  page,
}) => {
  let completeUpload!: () => void;
  const responseGate = new Promise<void>((resolve) => {
    completeUpload = resolve;
  });
  const f = await fixture(page, 'writable', true, text, { beforeUpload: () => responseGate });
  await edit(page, JSON.stringify({ ...initial, contentVersion: '2' }, null, 2));
  await expectProgress(page, 4, []);
  await page.screenshot({
    animations: 'disabled',
    path: 'test-results/workflow-manual-edit-ja.png',
  });
  await page.getByRole('button', { name: 'フロー一覧へ戻る', exact: true }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: '編集を続ける', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Approval' })).toBeVisible();
  await uploadEdits(page);
  await expect(step(page, 4).getByRole('status')).toContainText('アップロード中…');
  await expect(step(page, 5)).toHaveCount(0);
  await step(page, 4).screenshot({ path: 'test-results/editor-upload-pending-ja.png' });
  completeUpload();
  await expect(step(page, 5).getByRole('heading')).toHaveText(/アップロード結果を確認/);
  const reconcile = step(page, 5).getByRole('button', {
    name: 'アップロード結果を確認',
    exact: true,
  });
  await expect(reconcile).toBeVisible();
  await expectProgress(page, 5, []);
  await workflow(page).screenshot({
    animations: 'disabled',
    path: 'test-results/workflow-unknown-pane-ja.png',
  });
  await expect(
    page.getByRole('status').filter({ hasText: 'アップロード結果をまだ確認できていません。' }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: '再読み込み', exact: true })).toBeDisabled();
  await page
    .locator('.editor-upload')
    .screenshot({ path: 'test-results/editor-upload-unknown-ja.png' });
  await expect(page.getByRole('button', { name: '変更をアップロード' })).toHaveCount(0);
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-save-unknown-ja.png' });
  await reconcile.click();
  await expect(page.getByText('保存済み · 送信した内容と一致')).toBeVisible();
  await expect(step(page, 5)).toHaveCount(0);
  await expect(step(page, 4)).toHaveAttribute('data-complete', 'true');
  expect(f.writes).toHaveLength(1);
});
test('upload failure before sending shows the cause and keeps the local edits', async ({
  page,
}) => {
  const f = await fixture(page, 'writable', false, text, { uploadIssue: 'backup' });
  const edited = JSON.stringify({ ...initial, contentVersion: '2' }, null, 2);
  await edit(page, edited);
  const upload = page.getByRole('button', { name: '変更をアップロード' });
  await uploadEdits(page);
  await expect(page.locator('.editor-upload').getByRole('alert')).toContainText('バックアップ');
  await expectProgress(page, 5, []);
  await expect(page.getByRole('button', { name: 'アップロード結果を確認' })).toHaveCount(0);
  await expect(upload).toBeEnabled();
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-save-backup-ja.png' });
  expect(await exported(page)).toBe(edited);
  expect(f.writes).toEqual([edited]);
});
for (const uploadIssue of ['drift', 'conflict'] as const) {
  test(`upload ${uploadIssue} offers export and reload while preserving local edits`, async ({
    page,
  }) => {
    const f = await fixture(page, 'writable', false, text, { uploadIssue });
    const edited = JSON.stringify({ ...initial, contentVersion: '2' }, null, 2);
    await edit(page, edited);
    const upload = page.getByRole('button', { name: '変更をアップロード' });
    await uploadEdits(page);
    const recovery = page.locator('.editor-upload');
    const message =
      uploadIssue === 'drift'
        ? 'Power Automate 側で別の変更が見つかったため、アップロードを中止しました。'
        : 'Power Automate 上の内容が、送信した内容と異なります。';
    await expect(step(page, 4).getByRole('status')).toHaveText(message);
    await expect(step(page, 5).getByRole('heading')).toHaveText(/元の定義と編集内容を比較/);
    await step(page, 5).getByRole('button', { name: '元の定義と編集内容を比較' }).click();
    await expect(page.locator('.original-in-monaco-diff-editor .view-lines')).toBeVisible();
    await expectProgress(page, 5, []);
    await expect(upload).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'アップロード結果を確認' })).toHaveCount(0);
    expect(await exported(page)).toBe(edited);
    const reload = recovery.getByRole('button', { name: '再読み込み', exact: true });
    await page.screenshot({ path: `test-results/e-save-${uploadIssue}-ja.png` });
    if (uploadIssue === 'conflict') {
      await page.setViewportSize({ width: 390, height: 844 });
      await reload.scrollIntoViewIfNeeded();
      await recovery.screenshot({ path: 'test-results/editor-upload-conflict-ja.png' });
      await page.screenshot({ path: 'test-results/editor-upload-conflict-narrow-ja.png' });
    }
    await reload.click();
    const reloadDialog = page.locator('dialog.leave-dialog[open]');
    await expect(reloadDialog).toBeVisible();
    await reloadDialog.getByRole('button', { name: '編集を続ける', exact: true }).click();
    await expect(reloadDialog).toBeHidden();
    expect(await exported(page)).toBe(edited);
    await reload.click();
    await expect(reloadDialog).toBeVisible();
    await reloadDialog.getByRole('button', { name: '変更を破棄して離れる', exact: true }).click();
    await expect(recovery.getByRole('status')).toBeEmpty();
    await expectProgress(page, 1, []);
    expect(await exported(page)).toBe(text);
    expect(f.writes).toEqual([edited]);
    expect(f.reconciliations).toEqual([]);
  });
}
test('provider upload warns about concurrent edits and writes only after confirmation', async ({
  page,
}) => {
  const f = await fixture(page, 'writable', false, text, { provider: 'flowrp' });
  const edited = JSON.stringify({ ...initial, contentVersion: '2' }, null, 2);
  await edit(page, edited);
  const upload = page.getByRole('button', { name: '変更をアップロード' });
  await upload.click();
  const dialog = page.getByRole('dialog', { name: 'Approval', exact: true });
  await expect(dialog).toContainText('別の端末で同じフローを編集しないでください');
  await expect(dialog.locator('.patch-review-list')).toHaveCount(0);
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-save-flowrp-ja.png' });
  await dialog.getByRole('button', { name: 'キャンセル' }).click();
  expect(f.writes).toHaveLength(0);
  await uploadEdits(page);
  await expect(page.getByText('保存済み · 送信した内容と一致')).toBeVisible();
  expect(f.writes).toEqual([edited]);
  await expect(upload).toHaveCount(0);
});
test('a local-only provider flow can reconcile a pending upload without retrying it', async ({
  page,
}) => {
  const pendingText = JSON.stringify({ ...initial, contentVersion: '2' }, null, 2);
  const f = await fixture(page, 'local', false, text, { provider: 'flowrp', pendingText });
  const upload = page.getByRole('button', { name: '変更をアップロード' });
  const readBack = page.getByRole('button', { name: 'アップロード結果を確認', exact: true });
  const acknowledge = page.getByRole('button', { name: '反映されていないことを確認済み' });
  await expect(upload).toHaveCount(0);
  const response = page.waitForResponse((response) =>
    response.url().endsWith('/api/document/reconcile'),
  );
  await readBack.click();
  await response;
  await expect(acknowledge).toBeEnabled();
  await acknowledge.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'test-results/my-flows-reconcile-ja.png', fullPage: true });
  await acknowledge.click();
  const unchangedDialog = page.locator('dialog.leave-dialog[open]');
  await expect(unchangedDialog).toBeVisible();
  await unchangedDialog
    .getByRole('button', { name: '反映されていないことを確認済み', exact: true })
    .click();
  await expect(readBack).toHaveCount(0);
  await expect(upload).toHaveCount(0);
  expect(f.reconciliations).toEqual([
    { account: `${tenant}:person@example.test`, sessionId: id, text: pendingText },
    {
      account: `${tenant}:person@example.test`,
      sessionId: id,
      text: pendingText,
      acknowledgeUnchanged: true,
    },
  ]);
  expect(f.writes).toHaveLength(0);
  expect(await exported(page)).toBe(pendingText);
});
test('draft stays read-only and editor UI is accessible in English', async ({ page }) => {
  await fixture(page, 'draft');
  await edit(page, '{must not replace a protected draft}');
  expect(JSON.parse(await exported(page))).toEqual(initial);
  await selectLocale(page, 'en');
  await expect(
    page.getByText('This unpublished version is protected. Edit it in Designer instead.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Upload changes' })).toBeHidden();
  const scan = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(scan.violations).toEqual([]);
  await page.screenshot({ path: 'test-results/editor-en.png', fullPage: true });
});

test('questions keep the same chat; no changes and cancelling operations do not trigger repair', async ({
  page,
}) => {
  const f = await fixture(page);
  const clipboard = page.getByRole('button', { name: '回答を貼り付けて確認', exact: true });
  await clipboard.click();
  await expect(page.getByText('クリップボードが空です。')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'チャットの回答' })).toBeFocused();
  await page.getByRole('button', { name: '手動で貼り付け' }).click();
  const request = page.getByRole('textbox', { name: '変更したい内容を入力', exact: true });
  await request.fill('Notify the reviewer');
  await page.getByRole('button', { name: 'コピーしてチャットを開く' }).click();
  await expect.poll(() => page.evaluate(() => window.testEditor.opened.length)).toBe(1);
  async function receive(value: object) {
    await page.evaluate(
      (data) => {
        window.testEditor.prompt = data;
      },
      JSON.stringify({ baseSha256: hash, patch: [], ...value }),
    );
    await clipboard.click();
  }
  await receive({ summary: 'Clarify', messageMarkdown: 'NEEDS_INFORMATION: 通知先は誰ですか？' });
  await expect(page.getByText('通知先は誰ですか？')).toBeVisible();
  const reply = page.getByRole('textbox', { name: '質問への回答' });
  await expect(reply).toBeFocused();
  await reply.fill('経理部のチーム');
  await page.screenshot({ path: 'test-results/e-question-ja.png' });
  await page.getByRole('button', { name: '回答をコピー', exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => window.testEditor.prompt))
    .toContain('経理部のチーム');
  const hooks = await page.evaluate(() => window.testEditor);
  expect(hooks.prompt).toContain('Notify the reviewer');
  expect(hooks.prompt).toContain('通知先は誰ですか？');
  expect(hooks.opened).toHaveLength(1);
  await receive({ summary: '既に通知先に含まれています。' });
  await expect(page.getByText('変更はありません', { exact: true })).toBeVisible();
  await expect(page.getByText('既に通知先に含まれています。')).toBeVisible();
  await page.screenshot({ path: 'test-results/e-no-change-ja.png' });
  await receive({
    summary: 'Same',
    patch: [{ op: 'replace', path: '/actions/Before/inputs', value: 'original' }],
  });
  await expect(page.getByText('適用しても現在の内容と変わりません')).toBeVisible();
  await expect(page.getByRole('button', { name: '修正用プロンプトをコピー' })).toHaveCount(0);
  await page.screenshot({ path: 'test-results/e-unchanged-ja.png' });
  await receive({ summary: 'Wrong version', baseSha256: 'b'.repeat(64) });
  await page.screenshot({ path: 'test-results/e-stale-ja.png' });
  await page.getByRole('button', { name: '最新の内容で依頼をコピー' }).click();
  await expect.poll(() => page.evaluate(() => window.testEditor.prompt)).toContain(hash);
  const regenerated = await page.evaluate(() => window.testEditor.prompt);
  expect(regenerated).toContain('PATCH_BASE_MISMATCH');
  expect(regenerated).toContain('Wrong version');
  expect(await page.evaluate(() => window.testEditor.opened.length)).toBe(1);
  expect(await exported(page)).toBe(text);
  expect(f.writes).toEqual([]);
  expect(f.external).toEqual([]);
});

test('choosing a fenced proposal still requires review and cancel returns to the same choices', async ({
  page,
}) => {
  const f = await fixture(page);
  const candidate = (value: string) =>
    JSON.stringify({
      baseSha256: hash,
      summary: '金額を変更',
      patch: [{ op: 'replace', path: '/actions/Before/inputs', value, comment: 'ignored' }],
    });
  const fence = (value: string) => ['```json', candidate(value), '```'].join('\n');
  const invalid = JSON.stringify({ baseSha256: hash, summary: '', patch: 'invalid' });
  const proposals = ['参考 [', fence('120'), fence('150'), invalid].join('\n');
  await page.evaluate((v) => {
    window.testEditor.prompt = v;
  }, proposals);
  await page.getByRole('button', { name: '回答を貼り付けて確認' }).click();
  const choices = step(page, 3).getByRole('button', { name: /金額を/ });
  await expect(choices).toHaveCount(2);
  await expect(choices.first()).toContainText('120');
  await expect(choices.last()).toContainText('150');
  await step(page, 3).getByRole('button', { name: '3', exact: true }).click();
  await expect(step(page, 3).getByRole('alert')).toBeVisible();
  await expect(choices).toHaveCount(2);
  await choices.first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('120');
  await dialog.getByRole('button', { name: 'キャンセル' }).click();
  expect(await exported(page)).toBe(text);
  await choices.last().click();
  await expect(dialog).toContainText('150');
  await dialog.getByRole('button', { name: 'エディターに適用' }).click();
  await expectProgress(page, 4, [3]);
  expect(JSON.parse(await exported(page)).actions.Before.inputs).toBe('150');
  expect(f.writes).toEqual([]);
  expect(f.external).toEqual([]);
});

test('chat handoff recovers from clipboard denial and an invalid path in the same chat', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const f = await fixture(page);
  const request = page.getByRole('textbox', { name: '変更したい内容を入力', exact: true });
  const copy = page.getByRole('button', { name: 'コピーしてチャットを開く', exact: true });
  const clipboard = page.getByRole('button', { name: '回答を貼り付けて確認', exact: true });
  const repair = page.getByRole('button', { name: '修正用プロンプトをコピー', exact: true });
  const review = page.getByRole('dialog', { name: '変更を確認' });
  const desiredChange = '承認フローの Before アクションを Approval_result に改名してください。';
  const revisedRequest = 'Before の入力は維持したまま、名前を Approval_result に変更してください。';
  const missingPath = '/actions/Approval_result/inputs';
  const invalidAnswer = JSON.stringify({
    baseSha256: hash,
    summary: '承認結果の出力を変更',
    patch: [{ op: 'replace', path: missingPath, value: '承認済み' }],
  });
  const validAnswer = JSON.stringify({
    baseSha256: hash,
    summary: '承認結果を作るアクションを改名',
    patch: [
      { op: 'add', path: '/actions/Approval_result', value: initial.actions.Before },
      { op: 'remove', path: '/actions/Before' },
    ],
  });

  await expectProgress(page, 1, []);
  await expect(page.locator('.editor-identity')).toContainText('有効');
  await expect(page.locator('.editor-identity time')).toHaveAttribute(
    'datetime',
    '2026-11-19T03:42:10Z',
  );
  await expect(step(page, 4)).toBeInViewport({ ratio: 1 });
  const positions = await sectionPositions(page);
  await page.screenshot({ animations: 'disabled', path: 'test-results/workflow-desktop-ja.png' });
  await workflow(page).screenshot({
    animations: 'disabled',
    path: 'test-results/workflow-initial-pane-ja.png',
  });
  const samples = page.getByRole('button', { name: '依頼例' });
  await request.fill('承認条件は維持');
  const items = page.getByRole('menuitem');
  await samples.hover();
  await items.first().hover();
  await expect(request).toBeFocused();
  await page.mouse.move(25, 400);
  await expect(items).toHaveCount(0);
  await samples.hover();
  await expect(items).toHaveCount(8);
  await page.keyboard.insertText('。');
  await expect(items).toHaveCount(0);
  await page.mouse.move(25, 400);
  await expect(request).toBeFocused();
  await samples.press('ArrowDown');
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(items).toHaveCount(0);
  await expect(samples).toBeFocused();
  await samples.hover();
  await expect(items).toHaveCount(8);
  await samples.click();
  await page.mouse.move(25, 400);
  await expect(page.getByRole('menuitem')).toHaveCount(8);
  await expect(page.getByRole('menuitem', { name: '条件式を簡潔に' })).toBeVisible();
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-00-samples-ja.png' });
  await page.getByRole('menuitem', { name: '条件式を簡潔に' }).click();
  await expect(request).toHaveValue(/^承認条件は維持。\n[\s\S]*null/);
  await expect(request).toBeFocused();
  await page.keyboard.insertText('追記');
  await expect(request).toHaveValue(/追記$/);
  await request.fill(desiredChange);
  await expect(copy).toBeEnabled();
  await expectProgress(page, 2, [1]);
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-01-request-ja.png' });
  await copy.click();
  await expect.poll(() => page.evaluate(() => window.testEditor.opened.length)).toBe(1);
  await expect(clipboard).toBeEnabled();
  const opened = await page.evaluate(() => window.testEditor.opened);
  await expectProgress(page, 3, [1, 2]);
  await expect(request).toHaveValue(desiredChange);
  expect(await sectionPositions(page)).toEqual(positions);
  await workflow(page).screenshot({
    animations: 'disabled',
    path: 'test-results/workflow-sent-pane-ja.png',
  });
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-02-waiting-ja.png' });

  await page.evaluate(() => {
    window.testEditor.failPaste = true;
  });
  await clipboard.click();
  const field = page.getByRole('textbox', { name: 'チャットの回答', exact: true });
  await expect(field).toBeVisible();
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-03-manual-paste-ja.png' });
  await field.fill(invalidAnswer);
  await page.getByRole('button', { name: '変更を確認', exact: true }).click();
  const pathError = page.getByText(/変更先のパスが無効です/);
  await expect(pathError).toBeVisible();
  await expectProgress(page, 3, [1, 2]);
  await expect(repair).toBeVisible();
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-04-invalid-path-ja.png' });
  expect(await exported(page)).toBe(text);

  await page.evaluate(() => {
    window.testEditor.failCopy = true;
  });
  await repair.click();
  const repairPrompt = page.getByRole('textbox', { name: 'プロンプト全文', exact: true });
  await expect(repairPrompt).toBeVisible();
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-04b-manual-copy-ja.png' });
  expect(await repairPrompt.inputValue()).toContain(missingPath);
  expect(await repairPrompt.inputValue()).toContain(desiredChange);
  expect(await page.evaluate(() => window.testEditor.opened)).toEqual(opened);
  await page.evaluate(() => {
    window.testEditor.failCopy = false;
  });
  await step(page, 3).getByRole('button', { name: 'もう一度コピー', exact: true }).click();
  await expect(page.getByText('コピーしました', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.testEditor.opened)).toEqual(opened);

  await page.evaluate((reply) => {
    window.testEditor.failPaste = false;
    window.testEditor.prompt = reply;
  }, invalidAnswer);
  await clipboard.click();
  await expect(repair).toBeEnabled();
  await repair.click();
  await expect(page.getByText('コピーしました', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.testEditor.opened)).toEqual(opened);
  expect(await page.evaluate(() => window.testEditor.prompt)).toContain(missingPath);
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-05-repair-copied-ja.png' });

  await page.evaluate((reply) => {
    window.testEditor.prompt = reply;
  }, validAnswer);
  await clipboard.click();
  await review.getByText('リネーム済み（1件）', { exact: true }).click();
  await expect(review.getByText('Before → Approval_result', { exact: true })).toBeVisible();
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-06-valid-review-ja.png' });
  await review.getByRole('button', { name: 'キャンセル', exact: true }).click();
  await expect(review).toBeHidden();
  await expect(repair).toBeHidden();
  expect(await exported(page)).toBe(text);

  await page.evaluate((reply) => {
    window.testEditor.prompt = reply;
  }, invalidAnswer);
  await clipboard.click();
  await expect(repair).toBeVisible();
  await page.getByRole('button', { name: '依頼を編集', exact: true }).click();
  await request.fill(revisedRequest);
  await expect(repair).toBeHidden();
  await copy.click();
  await expect.poll(() => page.evaluate(() => window.testEditor.opened.length)).toBe(2);
  const freshPrompt = await page.evaluate(() => window.testEditor.prompt);
  expect(freshPrompt).toContain(revisedRequest);
  expect(freshPrompt).not.toContain('\nPREVIOUS ANSWER / LOCAL ERROR\n');

  await page.evaluate((reply) => {
    window.testEditor.prompt = reply;
  }, validAnswer);
  await clipboard.click();
  await review.getByRole('button', { name: 'エディターに適用', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '適用した変更' })).toBeVisible();
  await expect(
    page.locator('.monaco-diff-editor .line-insert, .monaco-diff-editor .char-insert').first(),
  ).toBeVisible();
  await expect(page.locator('.editor-workflow [role=alert]')).toHaveCount(0);
  await expectProgress(page, 4, [1, 2, 3]);
  await expect(request).toHaveValue(revisedRequest);
  await expect(request).toBeEditable();
  await expect(step(page, 4)).toBeInViewport({ ratio: 1 });
  expect(await sectionPositions(page)).toEqual(positions);
  await workflow(page).screenshot({
    animations: 'disabled',
    path: 'test-results/workflow-applied-pane-ja.png',
  });
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-07-applied-ja.png' });
  expect(JSON.parse(await exported(page))).toEqual({
    ...initial,
    actions: { Approval_result: initial.actions.Before },
  });
  await page.getByRole('button', { name: '依頼を編集', exact: true }).click();
  await expect(request).toHaveValue(revisedRequest);
  const after = JSON.parse(await exported(page));
  await request.fill('入力を更新');
  await expectProgress(page, 2, [1]);
  await expect(step(page, 4).getByRole('button', { name: '変更をアップロード' })).toBeEnabled();
  await copy.click();
  await expect
    .poll(() => page.evaluate(() => window.testEditor.prompt))
    .toContain(JSON.stringify(after));
  const second = JSON.stringify({
    baseSha256: createHash('sha256').update(JSON.stringify(after)).digest('hex'),
    summary: '入力を更新',
    patch: [{ op: 'replace', path: '/actions/Approval_result/inputs', value: 'second' }],
  });
  await page.evaluate((value) => {
    window.testEditor.prompt = value;
  }, second);
  await clipboard.click();
  await review.getByRole('button', { name: 'エディターに適用', exact: true }).click();
  expect(JSON.parse(await exported(page)).actions.Approval_result.inputs).toBe('second');
  await page.getByRole('button', { name: '元に戻す', exact: true }).click();
  expect(JSON.parse(await exported(page))).toEqual(after);
  expect(f.writes).toEqual([]);
  expect(f.external).toEqual([]);
});

test('recopy keeps the same chat and all four steps complete only after verified upload', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const f = await fixture(page);
  await page.screenshot({ animations: 'disabled', path: 'test-results/workflow-wide-ja.png' });
  await step(page, 1)
    .getByRole('textbox', { name: '変更したい内容を入力' })
    .fill('Before を After に変更');
  await step(page, 2).getByRole('button', { name: 'コピーしてチャットを開く' }).click();
  await expectProgress(page, 3, [1, 2]);
  const original = await page.evaluate(() => {
    const prompt = window.testEditor.prompt;
    window.testEditor.prompt = '';
    return prompt;
  });
  expect(original).toContain('Before を After に変更');
  await step(page, 2).getByRole('button', { name: 'チャット設定' }).click();
  await page.getByRole('combobox', { name: 'AIチャット' }).selectOption('chatgpt');
  await page.keyboard.press('Escape');
  await expect(step(page, 2)).toContainText('ChatGPT');
  await expect(step(page, 3)).toContainText('Copilot');
  await expect(step(page, 3).getByRole('link')).toHaveAttribute(
    'href',
    'https://m365.cloud.microsoft/chat',
  );
  await page.evaluate(() => {
    window.testEditor.failCopy = true;
  });
  await step(page, 2).getByRole('button', { name: '依頼をもう一度コピー' }).click();
  await expect(step(page, 2).getByRole('textbox')).toHaveValue(original);
  await page.evaluate(() => {
    window.testEditor.failCopy = false;
  });

  await step(page, 2).getByRole('button', { name: '依頼をもう一度コピー' }).click();
  await expect.poll(() => page.evaluate(() => window.testEditor.prompt)).toBe(original);
  expect(await page.evaluate(() => window.testEditor.opened.length)).toBe(1);
  await acceptAnswer(page, answer);
  await expectProgress(page, 4, [1, 2, 3]);
  expect(f.writes).toHaveLength(0);
  await uploadEdits(page);
  await expectProgress(page, null, [1, 2, 3, 4]);
  await expect(step(page, 4)).toContainText('保存済み · 送信した内容と一致');
  await expect(page.locator('.editor-identity time')).toHaveAttribute(
    'datetime',
    '2026-11-19T04:50:00Z',
  );
  await page.screenshot({ animations: 'disabled', path: 'test-results/workflow-complete-ja.png' });
  await workflow(page).screenshot({
    animations: 'disabled',
    path: 'test-results/workflow-complete-pane-ja.png',
  });
  expect(f.writes).toHaveLength(1);
  expect(f.external).toEqual([]);
});

test('copy finishing after leaving the editor cannot open a chat for the old session', async ({
  page,
}) => {
  await fixture(page);
  await page.getByRole('textbox', { name: '変更したい内容を入力', exact: true }).fill('Rename');
  await page.evaluate(() => {
    window.testEditor.delayCopy = true;
  });
  await page.getByRole('button', { name: 'コピーしてチャットを開く', exact: true }).first().click();
  await expect.poll(() => page.evaluate(() => window.testEditor.finishCopy !== null)).toBe(true);
  await page.getByRole('button', { name: 'フロー一覧へ戻る', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'フロー', exact: true })).toBeVisible();
  await page.evaluate(() => window.testEditor.finishCopy?.());
  expect(await page.evaluate(() => window.testEditor.opened)).toEqual([]);
});

test('custom chat edits remain local until a valid address is confirmed', async ({ page }) => {
  const f = await fixture(page);
  const gear = page.getByRole('button', { name: 'チャット設定' });
  const select = page.getByRole('combobox', { name: 'AIチャット' });
  const field = page.getByRole('textbox', { name: 'チャットのHTTPS URL' });
  const save = page.getByRole('button', { name: 'アドレスを保存' });
  await gear.click();
  await select.selectOption('gemini');
  await select.selectOption('custom');
  await field.fill('http://example.test');
  await expect(save).toBeDisabled();
  await expect(page.locator('.chat-address').getByRole('alert')).toContainText('HTTPS');
  await page.keyboard.press('Escape');
  await expect(step(page, 2)).toContainText('Gemini');
  await gear.click();
  await expect(select).toHaveValue('gemini');
  await select.selectOption('custom');
  await field.fill('chat.example.test/assistant');
  await field.press('Enter');
  await expect(step(page, 2)).toContainText('chat.example.test');
  await gear.click();
  await field.fill('another.example.test');
  await page.keyboard.press('Escape');
  await page.reload();
  await expect(step(page, 2)).toContainText('chat.example.test');
  await page.locator('#ai-request').fill('確認');
  await step(page, 2).getByRole('button', { name: 'コピーしてチャットを開く' }).click();
  await expect
    .poll(() => page.evaluate(() => window.testEditor.opened))
    .toEqual(['https://chat.example.test/assistant']);
  expect(f.external).toEqual([]);
});

test('failed document reload offers one retry and restores an editable Monaco session', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource'))
      errors.push(message.text());
  });
  page.on('pageerror', (error) => errors.push(error.message));
  const { writes } = await fixture(page);
  await page.route(
    '**/api/document',
    (route) => route.fulfill({ status: 503, json: { error: 'MICROSOFT_UNAVAILABLE' } }),
    { times: 1 },
  );
  await page.getByRole('button', { name: '再読み込み', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Microsoft' })).toBeVisible();
  await expect(page.locator('.monaco-host:visible')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '元に戻す' })).toHaveCount(0);
  await page.getByRole('button', { name: '再試行', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Approval' })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'Microsoft' })).toHaveCount(0);
  const changed = text.replace('original', 'retried');
  await edit(page, changed);
  expect(await exported(page)).toBe(changed);
  expect(errors).toEqual([]);
  expect(writes).toEqual([]);
});

test('long definitions keep editor settings, the responsive minimap and the chat preference', async ({
  page,
}) => {
  await fixture(page);
  const undoButton = page.getByRole('button', { name: '元に戻す', exact: true });
  const redoButton = page.getByRole('button', { name: 'やり直す', exact: true });
  await expect(undoButton).toBeDisabled();
  await expect(redoButton).toBeDisabled();
  const monacoMetrics = await page.evaluate(() => ({
    originalNumbers: document.querySelectorAll('.original-in-monaco-diff-editor .line-numbers')
      .length,
    revertIcons: document.querySelectorAll(
      '.monaco-diff-editor .codicon-discard, .monaco-diff-editor .diff-gutter-revert',
    ).length,
    originalPaneWidth:
      document.querySelector('.original-in-monaco-diff-editor')?.getBoundingClientRect().width ??
      -1,
  }));
  expect(monacoMetrics.originalNumbers).toBe(0);
  expect(monacoMetrics.revertIcons).toBe(0);
  expect(monacoMetrics.originalPaneWidth).toBeLessThanOrEqual(8);
  const chatSettings = page.getByRole('button', { name: 'チャット設定', exact: true });
  const chat = page.getByRole('combobox', { name: 'AIチャット', exact: true });
  await chatSettings.click();
  await chat.selectOption('gemini');
  await expect(page.locator('.workflow-popover')).toHaveCSS('opacity', '1');
  await page.screenshot({
    animations: 'disabled',
    path: 'test-results/workflow-chat-settings-ja.png',
  });
  await page.keyboard.press('Escape');
  await expect(chat).toBeHidden();
  const long = {
    ...initial,
    actions: Object.fromEntries(
      Array.from({ length: 35 }, (_, i) => [`Action${i}`, { type: 'Compose', inputs: i }]),
    ),
  };
  await edit(page, JSON.stringify(long, null, 2));
  await expect
    .poll(() =>
      page
        .locator('.minimap')
        .evaluateAll((elements) =>
          elements.some((element) => element.getBoundingClientRect().width > 0),
        ),
    )
    .toBe(true);
  await page.screenshot({ path: 'test-results/editor-ja.png', fullPage: true });
  const longText = await exported(page);
  const settings = page.getByRole('dialog', { name: '表示設定' });
  const openSettings = page.getByRole('button', { name: '表示設定', exact: true });
  await page
    .locator('.editor-toolbar')
    .screenshot({ path: 'test-results/editor-icon-toolbar-ja.png' });
  await openSettings.focus();
  await expect(page.getByText('表示設定', { exact: true }).filter({ visible: true })).toBeVisible();
  await openSettings.press('Enter');
  await expect(settings.getByLabel('文字サイズ')).toBeFocused();
  await settings.getByLabel('文字サイズ').selectOption('18');
  await settings.getByLabel('空白文字の表示').selectOption('all');
  await settings.getByLabel('長い行を折り返す').check();
  await settings.getByLabel('行番号').uncheck();
  await settings.getByLabel('ミニマップ').uncheck();
  await expect(page.locator('.minimap:visible')).toHaveCount(0);
  await settings.getByLabel('ミニマップ').check();
  await settings.screenshot({ path: 'test-results/editor-display-settings-ja.png' });
  await page.screenshot({ path: 'test-results/editor-settings-with-code-ja.png' });
  await page.keyboard.press('Escape');
  await expect(openSettings).toBeFocused();
  const modifiedLines = page.locator('.modified-in-monaco-diff-editor .view-lines').first();
  await expect(modifiedLines).toHaveCSS('font-size', '18px');
  await expect(page.getByRole('button', { name: '元に戻す', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '元に戻す', exact: true }).click();
  expect(await exported(page)).toBe(text);
  await expect(page.getByRole('button', { name: 'やり直す', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'やり直す', exact: true }).click();
  expect(await exported(page)).toBe(longText);
  await page.setViewportSize({ width: 390, height: 844 });
  await selectLocale(page, 'th');
  await page.getByRole('button', { name: 'ตั้งค่าการแสดงผล', exact: true }).click();
  const thaiSettings = page.getByRole('dialog', { name: 'ตั้งค่าการแสดงผล' });
  await expect(thaiSettings.getByLabel('ตัดบรรทัดยาว')).toBeChecked();
  await expect(thaiSettings.getByLabel('เลขบรรทัด')).not.toBeChecked();
  await thaiSettings.evaluate(async (surface) => {
    await Promise.allSettled(surface.getAnimations().map((animation) => animation.finished));
  });
  await page.screenshot({ path: 'test-results/editor-display-settings-th-narrow.png' });
  await thaiSettings.getByRole('button', { name: 'ปิด', exact: true }).click();
  await expect(page.locator('.minimap:visible')).toHaveCount(0);
  expect(await exported(page)).toBe(longText);
  await page.screenshot({ path: 'test-results/editor-long-th-compact.png', fullPage: true });
  await page.setViewportSize({ width: 1280, height: 720 });
  await selectLocale(page, 'ja');
  await expect(page.locator('.minimap:visible')).not.toHaveCount(0);
  await page.getByRole('button', { name: '再読み込み', exact: true }).click();
  const reloadDialog = page.locator('dialog.leave-dialog[open]');
  await expect(reloadDialog).toBeVisible();
  await reloadDialog.getByRole('button', { name: '変更を破棄して離れる', exact: true }).click();
  await expect(page.getByRole('button', { name: '変更をアップロード' })).toBeDisabled();
  await chatSettings.click();
  await expect(chat).toHaveValue('gemini');
  await page.keyboard.press('Escape');
  await page.reload();
  await openSettings.click();
  await expect(settings.getByLabel('文字サイズ')).toHaveValue('18');
  await expect(settings.getByLabel('空白文字の表示')).toHaveValue('all');
  await settings.getByRole('button', { name: '既定値に戻す' }).click();
  await expect(settings.getByLabel('文字サイズ')).toHaveValue('14');
  await expect(settings.getByLabel('長い行を折り返す')).not.toBeChecked();
  await settings.getByRole('button', { name: '閉じる' }).click();
  await page.setViewportSize({ width: 640, height: 900 });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(640);
  await page.screenshot({ path: 'test-results/editor-ja-narrow.png', fullPage: true });
});

test('one live outline reveals exact actions and adds advisory context without changing JSON', async ({
  page,
}) => {
  await fixture(page);
  const name = '日本語の非常に長いアクション名และชื่อภาษาไทยที่ยาวมาก';
  const value = JSON.stringify(
    {
      ...initial,
      actions: {
        Container: {
          type: 'If',
          actions: {
            [name]: {
              type: 'Compose',
              runAfter: { Missing: ['Succeeded'] },
              inputs: { actions: { PayloadOnly: {} } },
            },
          },
          else: { actions: { SameBranch: { type: 'Compose' } } },
        },
      },
    },
    null,
    2,
  );
  await edit(page, value);
  const openOutline = page.getByRole('button', { name: 'アクション一覧', exact: true });
  const openChecks = page.getByRole('button', { name: 'ローカル検査 1', exact: true });
  await expect(openChecks).toHaveText('1');
  const countNameAxe = await new AxeBuilder({ page })
    .include('.editor-analysis-tools')
    .withRules(['label-content-name-mismatch'])
    .analyze();
  expect(countNameAxe.violations).toEqual([]);
  const outline = page.locator('.action-outline');
  const modified = page.getByRole('textbox', { name: '編集後の定義', exact: true });
  await page.getByRole('button', { name: '再読み込み', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(openOutline).toBeFocused();
  await expect(outline).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(openChecks).toBeFocused();
  await expect(outline).toBeHidden();
  await page.keyboard.press('Shift+Tab');
  await expect(outline).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(outline.getByRole('button', { name: 'Container', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(outline.getByRole('button', { name, exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(openOutline).toBeFocused();
  await expect(outline).toBeHidden();
  await page.keyboard.press('Tab');
  await expect(openChecks).toBeFocused();
  await modified.focus();
  await openOutline.hover();
  await expect(outline).toBeVisible();
  await expect(modified).toBeFocused();
  await page.mouse.move(28, 400);
  await expect(page.locator('.action-outline')).toBeHidden();
  await openOutline.click();
  await expect(page.getByRole('heading', { name: 'アクション（3）', exact: true })).toBeVisible();
  await expect(outline.getByRole('button')).toHaveCount(3);
  expect(
    await outline
      .getByRole('button', { name, exact: true })
      .evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  await page.screenshot({
    path: 'test-results/outline-ja.png',
    fullPage: true,
    animations: 'disabled',
  });
  await outline.getByRole('button', { name, exact: true }).click();
  await expect(outline).toBeHidden();
  await expect(modified).toBeFocused();
  await expect
    .poll(() =>
      modified.evaluate((element) => {
        const context = (
          element as HTMLElement & {
            editContext: { text: string; selectionStart: number; selectionEnd: number };
          }
        ).editContext;
        return context.text.slice(context.selectionStart, context.selectionEnd);
      }),
    )
    .toBe(JSON.stringify(name));
  const request = page.getByRole('textbox', { name: '変更したい内容を入力', exact: true });
  await request.fill('Keep the business intent');
  await openChecks.click();
  await page.screenshot({
    path: 'test-results/checks-ja.png',
    fullPage: true,
    animations: 'disabled',
  });
  await page.getByRole('button', { name: '修正依頼に追加', exact: true }).click();
  await expect(request).toBeFocused();
  await expect(request).toHaveValue(
    /^Keep the business intent[\s\S]*RUN_AFTER_TARGET_MISSING[\s\S]*\/actions\/Container\/actions\//,
  );
  expect(await exported(page)).toBe(value);
  await page.screenshot({ path: 'test-results/assistance-ja.png', fullPage: true });
  await selectLocale(page, 'th');
  await expect(page.locator('#ai-request')).toHaveValue(/Keep the business intent/);
  expect(await exported(page)).toBe(value);
  await page.getByRole('button', { name: 'รายการแอ็กชัน' }).click();
  await expect(outline.getByRole('button', { name, exact: true })).toBeVisible();
  await page.locator('.editor-assistance:visible').evaluate(async (surface) => {
    await Promise.allSettled(surface.getAnimations().map((animation) => animation.finished));
  });
  const scan = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(scan.violations).toEqual([]);
  await page.setViewportSize({ width: 640, height: 900 });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(640);
  await page.screenshot({ path: 'test-results/assistance-th-narrow.png', fullPage: true });
  await page.keyboard.press('Escape');
  await selectLocale(page, 'ja');
  await edit(page, '{');
  await openOutline.click();
  await expect(
    page.getByText('JSONの構文や構造を直すと、アクション一覧とローカル検査が再開されます。'),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '元に戻す', exact: true }).click();
  await openOutline.click();
  await expect(page.getByRole('heading', { name: 'アクション（3）', exact: true })).toBeVisible();
});

test('recurrence settings preserve clock and advanced data in one undo transaction', async ({
  page,
}) => {
  await fixture(page);
  const recurrence = page.getByRole('button', { name: '繰り返し設定', exact: true });
  await expect(recurrence).toHaveCount(0);
  const value = JSON.stringify(
    {
      ...initial,
      triggers: {
        Schedule: {
          type: 'Recurrence',
          recurrence: {
            frequency: 'Week',
            interval: 1,
            startTime: '2026-10-01T09:00:00',
            timeZone: 'SE Asia Standard Time',
            schedule: { weekDays: ['Monday'], hours: 9, future: true },
          },
          evaluatedRecurrence: { keep: 'exact' },
        },
      },
    },
    null,
    2,
  );
  await edit(page, value);
  await recurrence.click();
  await expect(page.getByRole('button', { name: 'schedule.hours をJSONで開く' })).toContainText(
    '9',
  );
  await expect(page.getByRole('dialog')).toContainText('Bangkok');
  const interval = page.getByRole('spinbutton');
  await interval.fill('72');
  await expect(page.getByRole('button', { name: '設定を適用', exact: true })).toBeDisabled();
  await interval.fill('2');
  await expect(page.getByRole('button', { name: '設定を適用', exact: true })).toBeEnabled();
  await page.screenshot({
    path: 'test-results/recurrence-ja.png',
    fullPage: true,
    animations: 'disabled',
  });
  await page.getByRole('button', { name: '設定を適用', exact: true }).click();
  expect(await exported(page)).toBe(value.replace('"interval": 1', '"interval": 2'));
  await selectLocale(page, 'th');
  await page.getByRole('button', { name: 'ตั้งค่าการเกิดซ้ำ', exact: true }).click();
  await expect(interval).toHaveValue('2');
  await page.screenshot({ path: 'test-results/recurrence-th.png', fullPage: true });
  await page.getByRole('button', { name: 'ยกเลิก', exact: true }).click();
  await selectLocale(page, 'ja');
  await page.getByRole('button', { name: '元に戻す', exact: true }).click();
  expect(await exported(page)).toBe(value);
  await recurrence.click();
  await expect(interval).toHaveValue('1');
  const start = page.getByLabel('開始日時（西暦）', { exact: true });
  await start.fill('2026-10-02T14:30');
  await page.getByLabel('タイムゾーン（Windows ID）', { exact: true }).fill('Tokyo Standard Time');
  await page.getByRole('checkbox', { name: '金曜日', exact: true }).check();
  await page.getByRole('button', { name: '設定を適用', exact: true }).click();
  const updated = JSON.parse(await exported(page));
  expect(updated.triggers.Schedule.recurrence.startTime).toBe('2026-10-02T14:30:00');
  expect(updated.triggers.Schedule.recurrence.timeZone).toBe('Tokyo Standard Time');
  expect(updated.triggers.Schedule.recurrence.schedule).toEqual({
    weekDays: ['Monday', 'Friday'],
    hours: 9,
    future: true,
  });
  expect(updated.triggers.Schedule.evaluatedRecurrence).toEqual({ keep: 'exact' });
  await page.getByRole('button', { name: '元に戻す', exact: true }).click();
  expect(await exported(page)).toBe(value);
  await selectLocale(page, 'en');
  await page.getByRole('button', { name: 'Recurrence settings', exact: true }).click();
  const scan = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(scan.violations).toEqual([]);
  await page.setViewportSize({ width: 640, height: 900 });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(640);
  await page.screenshot({ path: 'test-results/recurrence-en-narrow.png', fullPage: true });
});

test('trigger details identify live Modified triggers and open the selected schedule', async ({
  page,
}) => {
  const f = await fixture(page);
  const manual = { ManualStart: { type: 'Request', kind: 'Button' } };
  const http = { WebRequest: { type: 'Request', kind: 'Http' } };
  const connector = {
    MailReceived: {
      type: 'OpenApiConnectionNotification',
      inputs: {
        host: {
          apiId: '/providers/Microsoft.PowerApps/apis/shared_office365',
          operationId: 'OnNewEmailV3',
        },
      },
    },
  };
  const schedule = { type: 'Recurrence', recurrence: { frequency: 'Day', interval: 1 } };
  await edit(page, JSON.stringify({ ...initial, triggers: manual }));
  const manualButton = page.getByRole('button', { name: '手動', exact: true });
  await manualButton.press('Enter');
  await expect(page.getByRole('group', { name: 'トリガー（1）' })).toContainText('ManualStart');
  await page.keyboard.press('Escape');
  await edit(page, JSON.stringify({ ...initial, triggers: http }));
  await expect(page.getByRole('button', { name: 'HTTP リクエスト', exact: true })).toBeVisible();
  await expect(manualButton).toHaveCount(0);
  const value = JSON.stringify(
    {
      ...initial,
      triggers: { ...manual, ...http, ...connector, Early: schedule, Late: schedule },
    },
    null,
    2,
  );
  await edit(page, value);
  const triggers = page.getByRole('button', { name: 'トリガー（5）', exact: true });
  await triggers.press('Enter');
  const details = page.getByRole('group', { name: 'トリガー（5）' });
  await expect(details.getByRole('button', { name: 'Early の繰り返し設定' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(details.getByRole('button', { name: 'Late の繰り返し設定' })).toBeFocused();
  await expect(details.getByRole('listitem')).toHaveCount(5);
  await expect(details.getByRole('listitem').filter({ hasText: 'WebRequest' })).toContainText(
    'HTTP リクエスト',
  );
  await expect(details.getByRole('listitem').filter({ hasText: 'MailReceived' })).toContainText(
    'shared_office365 · OnNewEmailV3',
  );
  await page.screenshot({ path: 'test-results/editor-triggers-ja.png', animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  const toolbar = page.locator('.editor-toolbar');
  await expect(toolbar.getByRole('heading', { name: 'Approval' })).toBeVisible();
  const toolRows = await toolbar
    .getByRole('button')
    .evaluateAll(
      (buttons) =>
        new Set(
          buttons
            .filter((button) => !button.closest('.editor-assistance'))
            .map((button) => Math.round(button.getBoundingClientRect().top)),
        ).size,
    );
  expect(toolRows).toBe(1);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(390);
  await page.screenshot({
    path: 'test-results/editor-triggers-ja-narrow.png',
    animations: 'disabled',
  });
  await details.getByRole('button', { name: 'Late の繰り返し設定', exact: true }).click();
  const scheduleDialog = page.getByRole('dialog', { name: '繰り返し設定' });
  await expect(scheduleDialog.getByRole('heading', { name: 'Late', exact: true })).toBeVisible();
  await expect(scheduleDialog.getByRole('heading', { name: 'Early', exact: true })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(triggers).toBeFocused();
  expect(await exported(page)).toBe(value);
  expect(f.writes).toEqual([]);
});

test('recurrence settings keep mixed stored hours and link to the original JSON', async ({
  page,
}) => {
  const value = JSON.stringify(
    {
      ...initial,
      triggers: {
        Schedule: {
          type: 'Recurrence',
          recurrence: { frequency: 'Week', interval: 1, schedule: { hours: [9, '15'] } },
        },
      },
    },
    null,
    2,
  );
  const f = await fixture(page, 'writable', false, value);
  const recurrence = page.getByRole('button', { name: '繰り返し設定', exact: true });
  await recurrence.click();
  const raw = page.getByRole('button', { name: 'schedule.hours をJSONで開く' });
  await expect(raw).toContainText('"15"');
  await page.getByRole('spinbutton').fill('2');
  await page.getByRole('button', { name: '設定を適用', exact: true }).click();
  expect(await exported(page)).toBe(value.replace('"interval": 1', '"interval": 2'));
  await recurrence.click();
  await raw.click();
  await expect(page.getByRole('textbox', { name: '編集後の定義' })).toBeFocused();
  expect(f.writes).toEqual([]);
});

test('static expression findings use the existing fix handoff and preserve repeated occurrences', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await fixture(page);
  await edit(
    page,
    JSON.stringify(
      {
        ...initial,
        actions: {
          Use: {
            type: 'Compose',
            inputs: [
              "@outputs('Missing')",
              "@outputs('Missing')",
              "@variables('Undeclared')",
              "@@outputs('Literal')",
            ],
          },
        },
      },
      null,
      2,
    ),
  );
  const marks = page.locator('.modified .squiggly-error');
  await expect(marks.first()).toBeVisible();
  await expect(page.locator('.modified .flowslate-action').first()).toContainText('Use');
  await expect(page.locator('.modified .flowslate-structure').first()).toBeVisible();
  await page.getByRole('button', { name: 'ローカル検査 3', exact: true }).click();
  await expect(
    page.getByRole('button', {
      name: '式が参照しているアクションが見つかりません：Missing',
      exact: true,
    }),
  ).toHaveCount(2);
  await expect(
    page.getByRole('button', { name: '変数の初期化が見つかりません：Undeclared', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: '修正依頼に追加', exact: true }).last().click();
  await expect(
    page.getByRole('textbox', { name: '変更したい内容を入力', exact: true }),
  ).toContainText('Undeclared');
  await edit(page, text);
  await expect(marks).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('invalid graph structure points back to JSON without drawing a plausible connection', async ({
  page,
}) => {
  const malformed = JSON.stringify(
    {
      ...initial,
      actions: {
        ...initial.actions,
        Send: { type: 'Compose', inputs: 'go', runAfter: { Before: 'Succeeded' } },
      },
    },
    null,
    2,
  );
  const f = await fixture(page, 'writable', false, malformed);
  const graph = page.getByRole('button', { name: 'フロー図', exact: true });
  await graph.click();
  const location = page.getByRole('button', { name: '/actions/Send/runAfter/Before' });
  await expect(location).toBeVisible();
  await expect(page.locator('.graph-workbench')).toBeHidden();
  expect((await page.locator('.graph-dialog').boundingBox())?.height).toBeLessThan(300);
  await location.click();
  await expect(page.getByRole('textbox', { name: '編集後の定義' })).toBeFocused();
  expect(await exported(page)).toBe(malformed);
  await edit(page, text);
  await graph.click();
  await expect(page.getByRole('radio', { name: '変更後', exact: true })).toBeChecked();
  await expect(page.getByRole('button', { name: '全体を表示' })).toBeEnabled();
  await page.keyboard.press('Escape');
  expect(f.writes).toEqual([]);
});

test('actual graph canvas shares compare geometry and preserves selection source edits and locale', async ({
  page,
}) => {
  test.setTimeout(60_000);
  let workers = 0;
  const errors: string[] = [];
  page.on('worker', (worker) => {
    if (worker.url().includes('elk-worker')) workers++;
  });
  page.on('pageerror', (error) => errors.push(error.message));
  const longName = '海外経費の承認結果を申請者と経理担当者に通知する・แจ้งผลการอนุมัติค่าใช้จ่าย';
  const original = {
    ...initial,
    triggers: { Start: { type: 'Request' } },
    actions: {
      Scope: {
        type: 'Scope',
        actions: {
          Condition: {
            type: 'If',
            expression: { equals: [true, true] },
            actions: { [longName]: { type: 'Compose', inputs: 'before' } },
            else: { actions: {} },
          },
        },
      },
      Finish: { type: 'Compose', inputs: 'end', runAfter: { Scope: ['Succeeded'] } },
    },
  };
  const originalText = JSON.stringify(original, null, 2);
  const f = await fixture(page, 'writable', false, originalText);
  const modified = structuredClone(original);
  modified.actions.Scope.actions.Condition.actions[longName].inputs = 'after';
  const changed = {
    ...modified,
    actions: {
      Scope: modified.actions.Scope,
      承認結果を記録: { type: 'Compose', inputs: 'new', runAfter: { Scope: ['Succeeded'] } },
    },
  };
  const modifiedText = JSON.stringify(changed, null, 2);
  await edit(page, modifiedText);
  expect(workers).toBe(0);
  const openGraph = () =>
    page.getByRole('button', { name: /^(フロー図|Flow diagram|แผนภาพโฟลว์)$/ }).click();
  const closeGraph = () => page.getByRole('dialog').press('Escape');
  const changeLocale = async (locale: 'ja' | 'th' | 'en') => {
    await closeGraph();
    await selectLocale(page, locale);
    await openGraph();
  };
  const assertSelection = async (name: string, key: string) => {
    await expect(page.getByRole('dialog')).toBeHidden();
    const input = page.getByRole('textbox', { name, exact: true });
    await expect(input).toBeFocused();
    await expect
      .poll(() =>
        input.evaluate((element) => {
          const { text, selectionStart, selectionEnd } = (
            element as HTMLElement & {
              editContext: { text: string; selectionStart: number; selectionEnd: number };
            }
          ).editContext;
          return text.slice(selectionStart, selectionEnd);
        }),
      )
      .toBe(JSON.stringify(key));
  };
  await page.screenshot({ path: 'test-results/editor-compact-desktop-ja.png' });
  await openGraph();
  await expect(page.getByRole('radio', { name: '比較', exact: true })).toBeChecked();
  await expect(page.getByRole('button', { name: '全体を表示', exact: true })).toBeEnabled();
  await page.getByRole('radio', { name: '変更後', exact: true }).check();
  await expect(page.getByRole('button', { name: '全体を表示', exact: true })).toBeEnabled();
  await expect(page.getByText('フロー図を作成できませんでした。', { exact: false })).toHaveCount(0);
  const leaf = `/actions/Scope/actions/Condition/actions/${longName}`;
  const picker = page.getByRole('combobox', { name: 'アクションを選択', exact: true });
  const zoom = async () => (await observeGraphs(page))[0]?.zoom;
  const fitted = await zoom();
  if (fitted === undefined) throw Error('No fitted graph');
  await page.getByRole('button', { name: '拡大', exact: true }).click();
  await expect.poll(zoom).toBeGreaterThan(fitted);
  await page.getByRole('button', { name: '縮小', exact: true }).click();
  await expect.poll(zoom).toBeCloseTo(fitted);
  await page.getByRole('button', { name: '100%に戻す', exact: true }).click();
  await expect.poll(zoom).toBe(1);
  await page.getByRole('button', { name: '全体を表示', exact: true }).click();
  await expect.poll(zoom).toBeCloseTo(fitted);
  const inspector = page.locator('.graph-inspector');
  await expect(inspector).toHaveCount(0);
  const pick = async (name: string) => {
    const input = page.getByRole('dialog').getByRole('combobox');
    await input.click();
    await input.fill(name);
    await page
      .getByRole('option')
      .filter({ has: page.getByText(name, { exact: true }) })
      .click();
  };
  const checkList = async (count: number) => {
    const input = page.getByRole('dialog').getByRole('combobox');
    await input.click();
    await expect(page.getByRole('listbox')).toBeVisible();
    await expect(page.getByRole('option').filter({ hasText: longName })).toHaveCount(count);
    await input.press('Escape');
    await expect(page.getByRole('listbox')).toHaveCount(0);
    await expect(page.getByRole('dialog')).toBeVisible();
  };
  await pick('承認結果を記録');
  await expect(inspector).toContainText('new');
  await expect(inspector).toContainText('Scope');
  await expect(inspector).toContainText('Succeeded');
  await expect(inspector).toContainText('/actions/承認結果を記録');
  await expect(inspector).toContainText('追加');
  await page.getByRole('button', { name: '詳細を下に表示' }).click();
  await expect(page.locator('.graph-workbench')).toHaveAttribute('data-placement', 'bottom');
  await page.getByRole('button', { name: '詳細を非表示' }).click();
  await expect(inspector).toHaveCount(0);
  await expect(page.getByRole('button', { name: '変更後のJSONへ移動' })).toBeEnabled();
  await page.getByRole('button', { name: '詳細を左に表示' }).click();
  await expect(inspector).toBeVisible();
  await page.getByRole('button', { name: '全体を表示' }).click();
  await page.screenshot({ path: 'test-results/graph-modal-desktop-ja.png' });
  const diagram = (await observeGraphs(page))[0];
  if (!diagram) throw Error('Missing diagram');
  expect(
    diagram.nodes.find((node) => node.id === '/actions/Scope/actions/Condition/else')?.empty,
  ).toBe(true);
  expect(
    diagram.nodes.find((node) => node.id === '/actions/Scope/actions/Condition/actions')?.empty,
  ).toBe(false);
  const conditionNode = diagram.nodes.find(
    (node) => node.id === '/actions/Scope/actions/Condition',
  );
  const trueBranch = diagram.nodes.find(
    (node) => node.id === '/actions/Scope/actions/Condition/actions',
  );
  if (!conditionNode || !trueBranch) throw Error('Missing condition geometry');
  expect(trueBranch.box.y1 - (conditionNode.box.y1 + conditionNode.header)).toBeGreaterThanOrEqual(
    34,
  );
  const addedEdge = diagram.edges.find((edge) => edge.id.includes('/actions/承認結果を記録'));
  expect(addedEdge?.label).toBe('+');
  const leafNode = diagram.nodes.find((node) => node.id === leaf);
  if (!leafNode) throw Error('Missing action');
  await page.locator('.graph-canvas:visible').click({
    position: {
      x: leafNode.center.x * diagram.zoom + diagram.pan.x,
      y: leafNode.center.y * diagram.zoom + diagram.pan.y,
    },
  });
  await expect(picker).toHaveValue(longName);
  await expect(inspector).toContainText(leaf);
  await page.getByRole('button', { name: '変更後のJSONへ移動', exact: true }).click();
  await assertSelection('編集後の定義', longName);
  expect(await exported(page)).toBe(modifiedText);
  await openGraph();
  await pick('Scope');
  const canvas = await page.locator('.graph-canvas canvas').first().elementHandle();
  if (!canvas) throw Error('The actual Cytoscape canvas was not created.');
  const expandedScene = (await observeGraphs(page))[0];
  if (!expandedScene) throw Error('No expanded canvas scene.');
  verifyRenderedGraphs([expandedScene]);
  const anchorBefore = headerPoint(expandedScene, '/actions/Scope');
  await page.getByRole('button', { name: '選択した範囲を折りたたむ', exact: true }).click();
  await expect(page.getByRole('button', { name: '全体を表示', exact: true })).toBeEnabled();
  await checkList(0);
  const collapsedScene = (await observeGraphs(page))[0];
  if (!collapsedScene) throw Error('No collapsed canvas scene.');
  const anchorAfter = headerPoint(collapsedScene, '/actions/Scope');
  expect(anchorAfter.zoom).toBe(anchorBefore.zoom);
  expect(anchorAfter.x).toBeCloseTo(anchorBefore.x, 1);
  expect(anchorAfter.y).toBeCloseTo(anchorBefore.y, 1);
  const beforeLocale = workers;
  await changeLocale('th');
  await expect(page.getByRole('combobox', { name: 'เลือกแอ็กชัน', exact: true })).toHaveValue('Scope');
  await changeLocale('en');
  await expect(page.getByRole('combobox', { name: 'Select an action', exact: true })).toHaveValue(
    'Scope',
  );
  expect(await canvas.evaluate((element) => element.isConnected)).toBe(true);
  expect(workers).toBe(beforeLocale);
  const beforeCompare = workers;
  await page.getByRole('radio', { name: 'Compare', exact: true }).check();
  await expect(page.getByRole('button', { name: 'Fit to view', exact: true })).toBeEnabled();
  await expect(page.getByRole('img', { name: 'Before flow diagram', exact: true })).toBeVisible();
  await expect(page.getByRole('img', { name: 'After flow diagram', exact: true })).toBeVisible();
  expect(workers).toBe(beforeCompare);
  const drawnComparison = await observeGraphs(page);
  verifyRenderedGraphs(drawnComparison);
  expect(drawnComparison).toHaveLength(2);
  expect(drawnComparison[0]?.edges.filter((edge) => edge.grouping)).toHaveLength(2);
  await checkList(1);
  await pick('Finish');
  await expect(page.getByRole('button', { name: 'Go to Before JSON', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Go to After JSON', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Go to Before JSON', exact: true }).click();
  await assertSelection('Original definition (read-only)', 'Finish');
  expect(await exported(page)).toBe(modifiedText);
  await openGraph();
  await pick(longName);
  await expect(inspector).toContainText('before');
  await expect(inspector).toContainText('after');
  await changeLocale('ja');
  await page.screenshot({ path: 'test-results/graph-compare-ja.png', fullPage: true });
  await page.getByRole('radio', { name: '変更後', exact: true }).check();
  await expect(page.getByRole('button', { name: '全体を表示', exact: true })).toBeEnabled();
  await checkList(0);
  await picker.click();
  await picker.fill('海外経費');
  await page.getByRole('option').filter({ hasText: longName }).click();
  await expect(picker).toHaveValue(longName);
  await expect(inspector).toContainText(leaf);
  await expect(page.getByRole('button', { name: '全体を表示' })).toBeEnabled();
  await page.getByRole('button', { name: '選択を解除' }).click();
  await expect(inspector).toHaveCount(0);
  await closeGraph();
  await edit(page, '{');
  await openGraph();
  await expect(
    page.getByText('この表示に必要なJSONを読み取れません。', { exact: false }),
  ).toBeVisible();
  const modes = page.getByRole('group', { name: '表示モード', exact: true });
  await expect(modes.getByRole('radio', { name: '変更後', exact: true })).toBeDisabled();
  await expect(modes.getByRole('radio', { name: '変更前', exact: true })).toBeChecked();
  await expect(page.getByRole('button', { name: '全体を表示', exact: true })).toBeEnabled();
  await closeGraph();
  expect(await exported(page)).toBe('{');
  await page.getByRole('button', { name: '元に戻す', exact: true }).click();
  expect(await exported(page)).toBe(modifiedText);
  await openGraph();
  await modes.getByRole('radio', { name: '比較', exact: true }).check();
  await expect(page.getByRole('button', { name: '全体を表示', exact: true })).toBeEnabled();
  await changeLocale('th');
  await page.setViewportSize({ width: 640, height: 900 });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(640);
  const scan = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(scan.violations).toEqual([]);
  await page.screenshot({ path: 'test-results/graph-compare-th-narrow.png', fullPage: true });
  expect(await canvas.evaluate((element) => element.isConnected)).toBe(true);
  await closeGraph();
  expect(await exported(page)).toBe(modifiedText);
  expect(f.writes).toEqual([]);
  expect(f.external).toEqual([]);
  expect(errors).toEqual([]);
});

test('header JSON find, locale and dirty cancellation retain the same Modified document', async ({
  page,
}) => {
  const flowName = '経費申請・承認後の通知 / การอนุมัติและแจ้งเตือนค่าใช้จ่าย';
  await page.setViewportSize({ width: 1280, height: 720 });
  await fixture(page, 'writable', false, text, { name: flowName });
  const assertFullFlowHeading = async () => {
    const heading = page.getByRole('heading', { name: flowName, exact: true });
    await expect(heading).toHaveText(flowName);
    await expect(heading).toHaveAttribute('title', flowName);
    const bar = await page.locator('.editor-toolbar').boundingBox();
    const editor = await page.locator('.monaco-host').boundingBox();
    if (!bar || !editor) throw Error('Missing editor toolbar');
    expect(bar.x).toBeCloseTo(editor.x, 0);
    expect(bar.width).toBeCloseTo(editor.width, 0);
    const buttons = await page.locator('.editor-toolbar button').all();
    if (bar.width > 540) {
      for (const item of [heading, ...buttons]) {
        if (!(await item.isVisible())) continue;
        const rect = await item.boundingBox();
        if (!rect) throw Error('Missing toolbar item');
        expect(rect.y + rect.height / 2).toBeCloseTo(bar.y + bar.height / 2, 0);
        expect(rect.x + rect.width).toBeLessThanOrEqual(bar.x + bar.width + 1);
      }
    } else {
      const headingRect = await heading.boundingBox();
      if (!headingRect) throw Error('Missing editor heading');
      expect(headingRect.width).toBeGreaterThanOrEqual(180);
      expect(headingRect.x + headingRect.width).toBeLessThanOrEqual(bar.x + bar.width + 1);
      const buttonTops: number[] = [];
      for (const button of buttons) {
        if (!(await button.isVisible())) continue;
        const rect = await button.boundingBox();
        if (!rect) throw Error('Missing toolbar button');
        buttonTops.push(Math.round(rect.y + rect.height / 2));
        expect(rect.x + rect.width).toBeLessThanOrEqual(bar.x + bar.width + 1);
      }
      expect(new Set(buttonTops).size).toBe(1);
    }
    await expect(page.locator('.app-header')).not.toContainText(flowName);
  };
  await assertFullFlowHeading();
  await page.screenshot({ path: 'test-results/editor-shell-ja-desktop.png', fullPage: true });
  let documentReads = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/document') documentReads += 1;
  });
  const changed = JSON.stringify(
    {
      ...initial,
      contentVersion: '2',
      ownerNote: '保持する編集内容 contentVersion contentVersion',
    },
    null,
    2,
  );
  await edit(page, changed);
  const search = page.getByRole('searchbox', { name: 'JSON内を検索' });
  await search.fill('contentVersion');
  await expect(search).toBeFocused();
  await expect(page.locator('.find-widget.visible')).toBeVisible();
  const matchCount = page.locator('.find-widget .matchesCount');
  await expect(matchCount).toContainText('3');
  const beforeEnter = await matchCount.textContent();
  expect(
    await search.evaluate((element) =>
      element.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
      ),
    ),
  ).toBe(true);
  await expect(matchCount).toHaveText(beforeEnter as string);
  await search.press('Enter');
  await expect(matchCount).not.toHaveText(beforeEnter as string);
  await expect(search).toBeFocused();
  expect(await exported(page)).toBe(changed);
  await selectLocale(page, 'th');
  await expect(page.getByRole('searchbox', { name: 'ค้นหาใน JSON' })).toHaveValue('contentVersion');
  expect(await exported(page)).toBe(changed);
  await selectLocale(page, 'ja');
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await expect(search).toBeFocused();
  await page.keyboard.type('ownerNote');
  await expect(search).toHaveValue('ownerNote');
  expect(await exported(page)).toBe(changed);
  await page.getByRole('button', { name: 'フロー一覧へ戻る' }).click();
  const leaveDialog = page.getByRole('dialog', { name: '編集画面を離れますか？', exact: true });
  await expect(leaveDialog).toBeVisible();
  await leaveDialog.press('Escape');
  await expect(leaveDialog).not.toBeVisible();
  expect(await exported(page)).toBe(changed);
  expect(documentReads).toBe(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await selectLocale(page, 'th');
  await assertFullFlowHeading();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: 'test-results/editor-shell-th-narrow.png', fullPage: true });
});

test('header find entered during definition loading is applied by the arriving Monaco owner', async ({
  page,
}) => {
  let release: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const opened = fixture(page, 'writable', false, text, { beforeDocument: () => ready });
  const search = page.getByRole('searchbox', { name: 'JSON内を検索' });
  await expect(search).toBeEnabled();
  await search.fill('Before');
  release?.();
  await opened;
  await expect(search).toHaveValue('Before');
  await expect(page.locator('.find-widget.visible')).toBeVisible();
  await expect(page.locator('.find-widget .matchesCount')).toContainText('1');
  expect(await exported(page)).toBe(text);
});

test('large diagram fits the canvas, searches beyond a collapsed group and remembers the inspector', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const actions = Object.fromEntries(
    Array.from({ length: 110 }, (_, i) => [
      `Item_${i}`,
      {
        type: 'Compose',
        inputs: i,
        runAfter: i
          ? {
              [`Item_${i - 1}`]:
                i === 1 ? ['Failed', 'TimedOut'] : i === 2 ? ['Skipped'] : ['Succeeded'],
            }
          : {},
      },
    ]),
  );
  const text = JSON.stringify(
    {
      ...initial,
      triggers: { Start: { type: 'Request' } },
      actions: { Batch: { type: 'Scope', actions } },
    },
    null,
    2,
  );
  const f = await fixture(page, 'writable', false, text);
  const open = async () => {
    await page.getByRole('button', { name: 'フロー図', exact: true }).click();
    await expect(page.getByRole('button', { name: '全体を表示' })).toBeEnabled();
  };
  await open();
  const dialog = page.getByRole('dialog');
  const picker = dialog.getByRole('combobox');
  const fit = async () => {
    const [scene] = await observeGraphs(page);
    const bounds = await page.locator('.graph-canvas:visible').boundingBox();
    if (!scene || !bounds) throw Error('Missing flow geometry');
    return scene.nodes.filter(
      ({ box }) =>
        box.y1 * scene.zoom + scene.pan.y >= 0 &&
        box.y2 * scene.zoom + scene.pan.y <= bounds.height &&
        box.x1 * scene.zoom + scene.pan.x >= 0 &&
        box.x2 * scene.zoom + scene.pan.x <= bounds.width,
    ).length;
  };
  await expect.poll(fit).toBe(112);
  const [full] = await observeGraphs(page);
  expect(full?.edges).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ pattern: 'dashed', label: '× ◷' }),
      expect.objectContaining({ pattern: 'dotted', label: '⇥' }),
      expect.objectContaining({ pattern: 'solid', label: '' }),
    ]),
  );
  expect(
    full?.edges.filter((edge) => edge.pattern === 'solid' && edge.label.includes('✓')),
  ).toHaveLength(0);
  await picker.click();
  await picker.fill('Batch');
  await page.getByRole('option').filter({ hasText: 'Batch' }).click();
  await page.getByRole('button', { name: '選択した範囲を折りたたむ' }).click();
  await expect.poll(fit).toBeLessThan(3);
  await picker.click();
  await picker.fill('Item_109');
  await page.getByRole('option').filter({ hasText: 'Item_109' }).click();
  await expect(page.locator('.graph-inspector')).toContainText('Item_108');
  await expect
    .poll(async () => {
      const [scene] = await observeGraphs(page);
      const target = scene?.nodes.find((node) => node.id.endsWith('/Item_109'));
      const bounds = await page.locator('.graph-canvas:visible').boundingBox();
      if (!scene || !target || !bounds) return false;
      const y = target.center.y * scene.zoom + scene.pan.y;
      return scene.zoom >= 0.8 && y > 0 && y < bounds.height;
    })
    .toBe(true);
  await page.getByRole('button', { name: '詳細を下に表示' }).click();
  await page.getByRole('button', { name: '全体を表示' }).click();
  await expect.poll(fit).toBe(112);
  await dialog.press('Escape');
  await page.reload();
  await open();
  await expect(page.getByRole('button', { name: '詳細を下に表示' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.locator('.graph-inspector')).toHaveCount(0);
  expect(f.writes).toEqual([]);
  expect(f.external).toEqual([]);
});

test('reopening the diagram after a large removal still shows the flow', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const chain = (count: number, note: string) =>
    JSON.stringify({
      ...initial,
      actions: Object.fromEntries(
        Array.from({ length: count }, (_, i) => [
          `Item_${i}`,
          {
            type: 'Compose',
            inputs: note,
            runAfter: i ? { [`Item_${i - 1}`]: ['Succeeded'] } : {},
          },
        ]),
      ),
    });
  await fixture(page, 'writable', false, chain(40, 'before'));
  await edit(page, chain(40, 'after'));
  const open = page.getByRole('button', { name: 'フロー図', exact: true });
  const dialog = page.getByRole('dialog', { name: 'フロー図', exact: true });
  const visible = async () => {
    const [scene] = await observeGraphs(page);
    const bounds = await page.locator('.graph-canvas:visible').first().boundingBox();
    if (!scene || !bounds) return null;
    const shown = scene.nodes.filter(
      ({ box }) =>
        box.y2 * scene.zoom + scene.pan.y > 0 && box.y1 * scene.zoom + scene.pan.y < bounds.height,
    ).length;
    return { total: scene.nodes.length, shown: shown > 0 };
  };
  await open.click();
  await dialog.getByRole('radio', { name: '変更後', exact: true }).check();
  await dialog.getByRole('combobox').click();
  await dialog.getByRole('combobox').fill('Item_39');
  await page.getByRole('option').filter({ hasText: 'Item_39' }).click();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await edit(page, chain(12, 'after'));
  await open.click();
  await expect.poll(visible).toEqual({ total: 12, shown: true });
});

test('fitting a parallel flow keeps the bottom-right actions clear of the viewport controls', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const actions = Object.fromEntries(
    ['Finance', 'Legal', 'Sales', 'Support'].flatMap((team) => [
      [`Read${team}`, { type: 'Compose' }],
      [`Check${team}`, { type: 'Compose', runAfter: { [`Read${team}`]: ['Succeeded'] } }],
      [`Notify${team}`, { type: 'Compose', runAfter: { [`Check${team}`]: ['Succeeded'] } }],
    ]),
  );
  await fixture(
    page,
    'writable',
    false,
    JSON.stringify({
      ...initial,
      triggers: { Start: { type: 'Request' } },
      actions,
    }),
  );
  await page.getByRole('button', { name: 'フロー図', exact: true }).click();
  const fit = page.getByRole('button', { name: '全体を表示', exact: true });
  await expect(fit).toBeEnabled();
  const check = async () => {
    const scene = (await observeGraphs(page))[0];
    const canvas = await page.locator('.graph-canvas:visible').boundingBox();
    const tools = await page.locator('.graph-viewport-controls').boundingBox();
    if (!scene || !canvas || !tools) throw Error('Expected the graph and its controls');
    expect(scene.nodes).toHaveLength(13);
    for (const { id, box } of scene.nodes) {
      const right = canvas.x + box.x2 * scene.zoom + scene.pan.x;
      const bottom = canvas.y + box.y2 * scene.zoom + scene.pan.y;
      expect(right <= tools.x || bottom <= tools.y, `Controls cover ${id}`).toBe(true);
    }
  };
  await check();
  await page.getByRole('button', { name: '拡大', exact: true }).click();
  await fit.click();
  await check();
});

test('500 nested edits expose references and AI reasoning before a single undoable change', async ({
  page,
}) => {
  function sequence(insert: boolean) {
    const entries = Array.from({ length: 249 }, (_, i) => `Compose_Item${i}`);
    if (insert) entries.unshift('Compose_Source', 'Compose_Input');
    const names = entries.map((name, i) => `${String(i + 2).padStart(3, '0')}_${name}`);
    return Object.fromEntries(
      names.map((name, i) => {
        const previous = names[i - 1];
        return [
          name,
          {
            type: 'Compose',
            inputs: previous ? `@outputs('${previous}')` : 'start',
            runAfter: previous ? { [previous]: ['Succeeded'] } : {},
          },
        ];
      }),
    );
  }
  const previous = sequence(false);
  const next = sequence(true);
  const original = {
    ...initial,
    actions: { '001_Scope_Review': { type: 'Scope', actions: previous } },
  };
  const originalText = JSON.stringify(original, null, 2);
  const f = await fixture(page, 'writable', false, originalText);
  const prefix = '/actions/001_Scope_Review/actions/';
  const reply = JSON.stringify({
    baseSha256: createHash('sha256').update(JSON.stringify(original)).digest('hex'),
    summary: '処理を2件追加し、番号を更新',
    messageMarkdown: [
      '- **249件** のアクションを再採番',
      '- `runAfter` と式を更新',
      '<img src="https://example.org/not-requested">',
      '[unsafe](javascript:alert(0))',
    ].join('\n'),
    patch: [
      ...Object.entries(next).map(([key, value]) => ({ op: 'add', path: prefix + key, value })),
      ...Object.keys(previous).map((key) => ({ op: 'remove', path: prefix + key })),
    ],
  });
  await page.evaluate((value) => {
    window.testEditor.prompt = value;
  }, reply);
  await page.getByRole('button', { name: '回答を貼り付けて確認', exact: true }).click();
  const review = page.getByRole('dialog', { name: '変更を確認' });
  await review.getByText('AIの説明', { exact: true }).click();
  await expect(review.getByText('処理を2件追加し、番号を更新')).toBeVisible();
  await expect(review.locator('li strong').filter({ hasText: '249件' })).toBeVisible();
  await expect(review.locator('li code').filter({ hasText: 'runAfter' })).toBeVisible();
  await expect(review.locator('img,a')).toHaveCount(0);
  await review.getByText('AIの説明', { exact: true }).click();
  await review.getByRole('searchbox').fill('250_Compose_Item246');
  await expect(review.getByText('2 / 500')).toBeVisible();
  await review.getByText('251_Compose_Item247', { exact: true }).click();
  await expect(review.getByText(/@outputs\('250_Compose_Item246'\)/)).toBeVisible();
  await expect(review.getByRole('button', { name: '500件すべて適用' })).toBeInViewport();
  await review.screenshot({ path: 'test-results/editor-large-review-ja.png' });
  await review.getByRole('button', { name: '500件すべて適用' }).click();
  await expect(review).toBeHidden();
  expect(JSON.parse(await exported(page)).actions['001_Scope_Review'].actions).toEqual(next);
  await page.getByRole('button', { name: '元に戻す', exact: true }).click();
  expect(await exported(page)).toBe(originalText);
  expect(f.writes).toEqual([]);
  expect(f.external).toEqual([]);
});
test('patch review folds pure renames and surfaces risk notes and confusable characters', async ({
  page,
}) => {
  const connector = (connectionName: string) => ({
    type: 'OpenApiConnection',
    inputs: { host: { connectionName, apiId: 'shared_sharepointonline' } },
  });
  const after = (name: string, ...statuses: string[]) => ({ runAfter: { [name]: statuses } });
  const http = { type: 'Http', inputs: { method: 'GET', uri: 'https://example.org/items' } };
  const format = { type: 'Compose', inputs: "@body('001_Get_Items')" };
  const child = { type: 'Compose', inputs: 'nested' };
  const routes = (japanese: string, thai: string) => ({
    type: 'Switch',
    expression: "@variables('Status')",
    cases: {
      Japanese: { case: japanese, actions: {} },
      Thai: { case: thai, actions: {} },
    },
    default: { actions: {} },
  });
  const loop = (foreach: string, fields = {}) => ({
    type: 'Foreach',
    foreach,
    actions: { Set_Status: { type: 'SetVariable', inputs: { name: 'Status', value: '@item()' } } },
    ...fields,
  });
  const original = {
    ...initial,
    actions: {
      '001_Get_Items': {
        ...http,
        runtimeConfiguration: { paginationPolicy: { minimumItemCount: 5000 } },
      },
      '002_Format': { ...format, ...after('001_Get_Items', 'Succeeded') },
      '003_Notify': {
        type: 'Compose',
        inputs: "@outputs('002_Format')",
        ...after('002_Format', 'Succeeded'),
      },
      Group: { type: 'Scope', actions: { '004_Child': child } },
      Save: connector('old-connection'),
      Route: routes('承認\u3000済み', 'ด\u0E33เนินการ'),
      Each: loop("@variables('Pending')"),
      Cleanup: { type: 'Compose', inputs: 'done', ...after('Save', 'Succeeded', 'Skipped') },
    },
  };
  const next = {
    ...original.actions,
    '001_Get_Items': http,
    '002_Validate': { type: 'Compose', inputs: 'valid' },
    '003_Format': original.actions['002_Format'],
    '004_Notify': {
      type: 'Compose',
      inputs: "@outputs('003_Format')",
      ...after('003_Format', 'Succeeded'),
    },
    Group: { type: 'Scope', actions: { '005_Child': child } },
    Save: connector('new-connection'),
    Route: routes('承認 済み', 'ด\u0E4D\u0E32เนินการ'),
    Each: loop("@variables('Approved')", {
      runtimeConfiguration: { concurrency: { repetitions: 20 } },
    }),
    Cleanup: { type: 'Compose', inputs: 'done', ...after('Save', 'Succeeded') },
  };
  const { '002_Format': _format, '003_Notify': _notify, ...actions } = next;
  const f = await fixture(page, 'writable', false, JSON.stringify(original, null, 2));
  await page.evaluate(
    (value) => {
      window.testEditor.prompt = value;
    },
    JSON.stringify({
      baseSha256: createHash('sha256').update(JSON.stringify(original)).digest('hex'),
      summary: '検証を追加し、番号を更新',
      patch: [{ op: 'replace', path: '/actions', value: actions }],
    }),
  );
  await page.getByRole('button', { name: '回答を貼り付けて確認', exact: true }).click();
  const review = page.getByRole('dialog', { name: '変更を確認' });
  await expect(review.locator('.patch-review-notes li')).toHaveText([
    '001_Get_Items の paginationPolicy 設定が削除されています',
    'Set_Status の item() が参照する Foreach（Each）が変わっています',
    'Each の並列実行（repetitions: 20）で変数 Status に書き込んでいます',
    'Cleanup → Save の runAfter 状態が変わっています（−Skipped）',
  ]);

  const summaries = review.locator('.patch-review-list:not(.patch-review-rename-items) summary');
  await expect(summaries.first()).toContainText('connectionName');
  await expect(review.getByText('"new-connection"')).toBeVisible();
  await expect(review.getByText('文字コード: U+3000 → U+0020', { exact: true })).toBeVisible();
  await expect(
    review.getByText('文字コード: U+0E33 → U+0E4D U+0E32', { exact: true }),
  ).toBeVisible();
  await expect(review.getByText('"承認 済み"', { exact: true }).last()).toBeVisible();
  await expect(summaries.filter({ hasText: /_(?:Format|Notify|Child)/ })).toHaveCount(0);

  const group = review.locator('.patch-review-renames');
  const groupSummary = review.getByText('リネーム済み（3件）', { exact: true });
  const rename = group.getByText('002_Format → 003_Format', { exact: true });
  await expect(groupSummary).toBeVisible();
  await expect(rename).toBeHidden();
  const lastRow = await summaries.last().boundingBox();
  const groupBox = await groupSummary.boundingBox();
  expect(groupBox?.y).toBeGreaterThan(lastRow?.y ?? Number.POSITIVE_INFINITY);
  await groupSummary.click();
  await expect(group.getByText('003_Notify → 004_Notify', { exact: true })).toBeVisible();
  await expect(group.getByText('004_Child → 005_Child', { exact: true })).toBeVisible();
  await expect(group.getByText('actions / Group / actions /')).toBeVisible();
  await expect(group.locator('pre')).toHaveCount(0);
  await rename.click();
  await expect(group.locator('pre')).toHaveCount(2);
  await expect(group.locator('pre').first()).toContainText("@body('001_Get_Items')");
  await expect(
    group.getByText('/actions/002_Format → /actions/003_Format', { exact: true }),
  ).toBeVisible();
  const scan = await new AxeBuilder({ page })
    .include('.patch-review[open]')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(scan.violations).toEqual([]);

  const search = review.getByRole('searchbox');
  await search.fill('004_Notify');
  await expect(review.getByText('1 / 14')).toBeVisible();
  await expect(group).toHaveCount(0);
  await expect(summaries).toHaveCount(1);
  await expect(summaries).toContainText('004_Notify');
  await expect(summaries).toContainText('追加');
  await search.fill('');
  await expect(groupSummary).toBeVisible();
  await expect(rename).toBeHidden();

  await page.setViewportSize({ width: 1280, height: 1400 });
  await groupSummary.click();
  await expect(rename).toBeVisible();
  await review.screenshot({ path: 'test-results/editor-rename-review-ja.png' });

  await review.getByRole('button', { name: '14件すべて適用' }).click();
  await expect(review).toBeHidden();
  expect(JSON.parse(await exported(page)).actions).toEqual(actions);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole('button', { name: 'フロー図', exact: true }).click();
  await expect(page.getByRole('radio', { name: '比較', exact: true })).toBeChecked();
  await expect(page.getByRole('button', { name: '全体を表示', exact: true })).toBeEnabled();
  const picker = page.getByRole('combobox', { name: 'アクションを選択', exact: true });
  await picker.click();
  await picker.fill('003_Format');
  await page
    .getByRole('option')
    .filter({ has: page.getByText('003_Format', { exact: true }) })
    .click();
  await expect(page.locator('.graph-inspector')).toContainText('リネーム済み');
  await expect(page.getByRole('button', { name: '変更前のJSONへ移動' })).toBeEnabled();
  await expect(page.getByRole('button', { name: '変更後のJSONへ移動' })).toBeEnabled();
  await page.screenshot({ path: 'test-results/graph-rename-compare-ja.png' });
  expect(f.writes).toEqual([]);
  expect(f.external).toEqual([]);
});

async function acceptAnswer(page: Page, response: string) {
  await page.evaluate((value) => {
    window.testEditor.prompt = value;
  }, response);
  await page.getByRole('button', { name: '回答を貼り付けて確認', exact: true }).click();
  await page
    .getByRole('dialog', { name: '変更を確認' })
    .getByRole('button', { name: 'エディターに適用' })
    .click();
  await expect(page.getByRole('navigation', { name: '適用した変更' })).toBeVisible();
}

function correction(base: string, path: string, value: string) {
  return JSON.stringify({
    baseSha256: createHash('sha256')
      .update(JSON.stringify(JSON.parse(base)))
      .digest('hex'),
    summary: 'Update value',
    patch: [{ op: 'replace', path, value }],
  });
}

test('upload compares the original connections with the final edits, including two AI rounds', async ({
  page,
}) => {
  const source = {
    ...initial,
    parameters: {
      $connections: {
        defaultValue: { primary: { id: 'old-connection' }, retired: { id: 'archive' } },
      },
    },
  };
  const f = await fixture(page, 'writable', false, JSON.stringify(source, null, 2));
  const manual = JSON.stringify(
    {
      ...source,
      parameters: {
        $connections: {
          defaultValue: { primary: { id: 'intermediate' }, new: { id: 'new-mailbox' } },
        },
      },
    },
    null,
    2,
  );
  await edit(page, manual);
  const path = '/parameters/$connections/defaultValue/primary/id';
  await acceptAnswer(page, correction(manual, path, 'new-connection'));
  await page.getByRole('button', { name: '追加で依頼' }).click();
  await acceptAnswer(page, correction(await exported(page), '/actions/Before/inputs', 'updated'));
  const upload = page.getByRole('button', { name: '変更をアップロード' });
  await upload.click();
  const dialog = page.getByRole('dialog', { name: 'Approval' });
  for (const value of ['old-connection', 'new-connection', 'archive', 'new-mailbox'])
    await expect(dialog).toContainText(value);
  await expect(dialog).not.toContainText(/intermediate|updated/);
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-save-connections-ja.png' });
  await dialog.getByRole('button', { name: 'キャンセル' }).click();
  expect(f.writes).toHaveLength(0);
  const reverted = JSON.stringify({ ...source, contentVersion: '2' }, null, 2);
  await edit(page, reverted);
  await upload.click();
  await expect(dialog.locator('.patch-review-list')).toHaveCount(0);
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-save-simple-ja.png' });
  await dialog.getByRole('button', { name: 'アップロード', exact: true }).click();
  await expect(page.getByText('保存済み · 送信した内容と一致')).toBeVisible();
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-save-verified-ja.png' });
  expect(f.writes).toEqual([reverted]);
});

test('definition rejection keeps the submitted AI context separate from a later draft and Designer instructions', async ({
  page,
}) => {
  const f = await fixture(page, 'writable', false, text, {
    rejection: { kind: 'definition', code: 'InvalidTemplate', action: 'After' },
  });
  const request = page.getByRole('textbox', { name: '変更したい内容を入力', exact: true });
  await request.fill('承認アクションの名前を変更');
  await page.getByRole('button', { name: 'コピーしてチャットを開く' }).click();
  await acceptAnswer(page, answer);
  await expectProgress(page, 4, [1, 2, 3]);
  await page.getByRole('button', { name: '追加で依頼' }).click();
  await request.fill('次の依頼は別件');
  await uploadEdits(page);
  const fix = page.getByRole('button', { name: '修正依頼をコピー', exact: true });
  const designer = page.getByRole('button', { name: 'Designer での手順を依頼' });
  await expect(fix).toBeEnabled();
  await expect(step(page, 5)).toHaveAttribute('aria-current', 'step');
  await expect(page.locator('.editor-toolbar .editor-portal-link')).toHaveAttribute(
    'href',
    `https://make.powerautomate.com/environments/${tenant}/solutions/~preferred/flows/${id}/details`,
  );
  await expect(
    page.getByRole('link', { name: 'Power Automate で開く', exact: true }),
  ).toHaveAttribute(
    'href',
    `https://make.powerautomate.com/environments/${tenant}/solutions/~preferred/flows/${id}/details`,
  );
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-save-rejected-ja.png' });
  await page
    .locator('.editor-workflow')
    .screenshot({ animations: 'disabled', path: 'test-results/e-save-panel-ja.png' });
  await designer.click();
  await expect(page.getByText('手順の依頼をコピーしました')).toBeVisible();
  await expect(step(page, 3)).toBeVisible();
  await expect(page.getByRole('button', { name: '回答を貼り付けて確認' })).toHaveCount(0);
  const instructions = await page.evaluate(() => window.testEditor.prompt);
  expect(instructions).toContain('CURRENT_EDITED_DEFINITION_JSON');
  expect(instructions).not.toMatch(/BASE_SHA256|次の依頼は別件/);
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-save-designer-ja.png' });
  await fix.click();
  await expect(page.getByRole('button', { name: '回答を貼り付けて確認' })).toBeEnabled();
  const repair = await page.evaluate(() => window.testEditor.prompt);
  const [submitted] = f.writes;
  if (!submitted) throw new Error('Missing submitted definition');
  for (const value of [
    'InvalidTemplate',
    'conditional Dataverse',
    '承認アクションの名前を変更',
    answer,
    JSON.stringify(JSON.parse(submitted)),
  ])
    expect(repair).toContain(value);
  expect(repair).not.toContain('次の依頼は別件');
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-save-fix-ja.png' });
  await page.getByRole('button', { name: '依頼を編集' }).click();
  await expect(request).toHaveValue('次の依頼は別件');
  await fix.click();
  await acceptAnswer(page, correction(submitted, '/actions/After/inputs', 'fixed'));
  await expect(page.getByText('InvalidTemplate')).toHaveCount(0);
  await expect(step(page, 5)).toHaveCount(0);
  await expect(page.getByRole('button', { name: '変更をアップロード' })).toBeEnabled();
  expect(JSON.parse(await exported(page)).actions.After.inputs).toBe('fixed');
  await page.getByRole('button', { name: '追加で依頼' }).click();
  await expect(request).toHaveValue('次の依頼は別件');
  expect(f.writes).toHaveLength(1);
  expect(await page.evaluate(() => window.testEditor.opened.length)).toBe(1);
  expect(f.external).toEqual([]);
});

test('manual upload rejection excludes earlier AI work and dismissal clears recovery', async ({
  page,
}) => {
  const f = await fixture(page, 'writable', false, text, {
    provider: 'flowrp',
    rejection: { kind: 'definition', code: 'InvalidTemplate', action: 'Before' },
  });
  await page.getByRole('textbox', { name: '変更したい内容を入力' }).fill('Earlier AI request');
  await acceptAnswer(page, answer);
  const manual = text.replace('original', 'manually updated');
  await edit(page, manual);
  await expect(page.getByRole('navigation', { name: '適用した変更' })).toHaveCount(0);
  await uploadEdits(page);
  await expect(step(page, 5).getByRole('heading')).toHaveText(/アップロード内容を修正/);
  await step(page, 5).getByRole('button', { name: '修正依頼をコピー', exact: true }).click();
  await expect(page.getByRole('button', { name: '回答を貼り付けて確認' })).toBeEnabled();
  const prompt = await page.evaluate(() => window.testEditor.prompt);
  expect(prompt).toContain('Flow RP upload without conditional write support');
  expect(f.writes).toEqual([manual]);
  expect(prompt).toContain('manually updated');
  expect(prompt).not.toMatch(/Earlier AI request|PREVIOUS_RESPONSE|Rename consistently/);
  await expect(page.locator('.editor-toolbar .editor-portal-link')).toHaveAttribute(
    'href',
    `https://make.powerautomate.com/environments/${tenant}/flows/${id}/details`,
  );
  await expect(
    page.getByRole('link', { name: 'Power Automate で開く', exact: true }),
  ).toHaveAttribute(
    'href',
    `https://make.powerautomate.com/environments/${tenant}/flows/${id}/details`,
  );
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-save-manual-ja.png' });
  await page.getByRole('button', { name: 'エラー表示を閉じる' }).click();
  await expect(step(page, 5)).toHaveCount(0);
  await page.getByRole('textbox', { name: '変更したい内容を入力' }).fill('Unrelated task');
  await page.getByRole('button', { name: 'コピーしてチャットを開く' }).click();
  await expect.poll(() => page.evaluate(() => window.testEditor.opened.length)).toBe(1);
  expect(await page.evaluate(() => window.testEditor.prompt)).not.toContain('InvalidTemplate');
  expect(f.external).toEqual([]);
});

test('a missing runAfter target offers repair without claiming a provider diagnosis', async ({
  page,
}) => {
  const f = await fixture(page, 'writable', false, text, {
    rejection: { kind: 'local', code: 'RUN_AFTER_TARGET_MISSING', subject: 'Before → Missing' },
  });
  const submitted = JSON.stringify({
    ...initial,
    actions: { Before: { ...initial.actions.Before, runAfter: { Missing: ['Succeeded'] } } },
  });
  await edit(page, submitted);
  await uploadEdits(page);
  const recovery = step(page, 5);
  await expect(recovery).toContainText(
    'Power Automate が変更を受け付けませんでした。拒否理由は特定できませんでしたが、ローカル検査で問題が見つかりました。',
  );
  await expect(recovery).toContainText('Before → Missing');
  await recovery.getByRole('button', { name: '修正依頼をコピー', exact: true }).click();
  const prompt = await page.evaluate(() => window.testEditor.prompt);
  expect(prompt).toContain('The reason for the rejection is unknown');
  expect(prompt).toContain('RUN_AFTER_TARGET_MISSING');
  expect(f.writes).toEqual([submitted]);
});

test('permission rejection does not suggest a definition repair', async ({ page }) => {
  const f = await fixture(page, 'writable', false, text, { rejection: { kind: 'permission' } });
  const manual = text.replace('original', 'manual');
  await edit(page, manual);
  await uploadEdits(page);
  await expect(page.getByText('このフローを更新する権限がありません。')).toBeVisible();
  await expect(
    page.getByRole('button', { name: /修正依頼|Designer|変更をアップロード/ }),
  ).toHaveCount(0);
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-save-permission-ja.png' });
  expect(await exported(page)).toBe(manual);
  await edit(page, text);
  await expect(page.getByText('このフローを更新する権限がありません。')).toHaveCount(0);
  expect(f.writes).toEqual([manual]);
});

test('pending upload recovery keeps the rejected version and restores the other draft on manual edits', async ({
  page,
}) => {
  const pendingText = text.replace('original', 'pending change');
  const f = await fixture(page, 'writable', false, text, {
    pendingText,
    rejection: { kind: 'definition', code: 'InvalidTemplate', action: 'Before' },
  });
  const request = page.getByRole('textbox', { name: '変更したい内容を入力', exact: true });
  await request.fill('続きから作業');
  await page.getByRole('button', { name: 'アップロード結果を確認' }).click();
  await page.getByRole('button', { name: '修正依頼をコピー', exact: true }).click();
  await expect(page.getByText('修正依頼をコピーしました')).toBeVisible();
  const prompt = await page.evaluate(() => window.testEditor.prompt);
  expect(prompt).toContain('pending change');
  expect(prompt).not.toContain('続きから作業');
  await edit(page, text);
  await expect(request).toHaveValue('続きから作業');
  await expect(page.getByText('InvalidTemplate')).toHaveCount(0);
  expect(f.writes).toEqual([]);
});

test('session expiry keeps export and reload instead of resubmitting the draft', async ({
  page,
}) => {
  const f = await fixture(page, 'writable', false, text, { uploadIssue: 'expired' });
  const manual = text.replace('original', 'manual');
  await edit(page, manual);
  await uploadEdits(page);
  await expect(step(page, 4).getByRole('status')).toContainText('編集セッション');
  await expect(step(page, 5).getByRole('heading')).toHaveText(/編集を再開/);
  await expect(
    step(page, 5).getByRole('button', { name: '再読み込み', exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByRole('button', { name: /修正依頼|Designer|変更をアップロード/ }),
  ).toHaveCount(0);
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-save-expired-ja.png' });
  expect(await exported(page)).toBe(manual);
  await page.getByRole('button', { name: 'JSONをプレビュー', exact: true }).click();
  const preview = page.getByRole('dialog', { name: 'JSONをプレビュー' });
  await expect(preview.getByRole('textbox', { name: '編集後の定義' })).toHaveValue(manual);
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();
  expect(f.writes).toHaveLength(1);
});

test('an auth rejection while the result is unknown keeps reconciliation available and blocks a retry', async ({
  page,
}) => {
  const f = await fixture(page, 'writable', true, text, { rejection: { kind: 'auth' } });
  const manual = text.replace('original', 'manual');
  await edit(page, manual);
  await uploadEdits(page);
  await expect(page.locator('.editor-upload')).toContainText('会社アカウントでサインイン');
  await expect(page.getByRole('button', { name: 'アップロード結果を確認' })).toBeEnabled();
  await expect(
    page.getByRole('button', { name: /エラー表示を閉じる|修正依頼|Designer|変更をアップロード/ }),
  ).toHaveCount(0);
  await page.screenshot({ animations: 'disabled', path: 'test-results/e-save-auth-ja.png' });
  expect(await exported(page)).toBe(manual);
  expect(f.writes).toHaveLength(1);
});

test('shared Flow RP portal links target /flows/shared/<id>/details and toolbar popovers preview on hover', async ({
  page,
}) => {
  const triggerText = JSON.stringify(
    {
      ...initial,
      triggers: { manual: { type: 'Request', kind: 'PowerAppV2' } },
    },
    null,
    2,
  );
  await fixture(page, 'local', false, triggerText, { provider: 'flowrp', shared: true });
  await expect(page.locator('.editor-toolbar .editor-portal-link')).toHaveAttribute(
    'href',
    `https://make.powerautomate.com/environments/${tenant}/flows/shared/${id}/details`,
  );
  await expect(page.locator('.editor-upload .upload-portal')).toHaveAttribute(
    'href',
    `https://make.powerautomate.com/environments/${tenant}/flows/shared/${id}/details`,
  );

  const checksButton = page.getByRole('button', { name: 'ローカル検査（0）', exact: true });
  await checksButton.hover();
  await expect(page.getByText('ローカル検査で見つかった問題はありません。')).toBeVisible();
  await expect(checksButton).not.toBeFocused();
  await checksButton.click();
  await page.keyboard.press('Escape');
  await expect(checksButton).toBeFocused();

  const triggerButton = page.getByRole('button', { name: 'Power Apps', exact: true });
  await triggerButton.hover();
  await expect(page.getByRole('heading', { name: 'トリガー（1）' })).toBeVisible();
});

test('sign-out cancellation preserves the menu, clean exit skips confirm, and dirty tabs warn', async ({
  page,
  context,
}) => {
  const other = await context.newPage();
  await fixture(page);
  await fixture(other);
  const changed = JSON.stringify({ ...initial, contentVersion: '2' }, null, 2);
  await edit(other, changed);
  await other.getByRole('button', { name: /^アカウント：/ }).click();
  const signOut = other.getByRole('button', { name: 'サインアウト' });
  await signOut.press('Enter');
  const signOutDialog = other.locator('dialog.leave-dialog[open]');
  await expect(signOutDialog).toBeVisible();
  await signOutDialog.getByRole('button', { name: '編集を続ける', exact: true }).click();
  await expect(signOutDialog).toBeHidden();
  await expect(signOut).toBeFocused();
  await other.keyboard.press('Escape');
  const exits: string[] = [];
  await page.route('**/api/exit', async (route) => {
    exits.push(route.request().headers()['x-flowslate-instance'] ?? '');
    expect(route.request().postDataJSON()).toEqual({ confirm: true });
    await route.fulfill({ json: { ok: true }, headers: { 'X-FlowSlate-Instance': 'local-1' } });
  });
  const avatar = page.getByRole('button', { name: /^アカウント：/ });
  await avatar.click();
  const exit = page.getByRole('button', { name: 'FlowSlate を終了' });
  // Clean current tab skips local confirm, but still blocks while another tab has unsaved edits.
  await exit.click();
  await expect(page.getByText(/別のタブで編集中/)).toBeVisible();
  await expect(page.getByRole('button', { name: '終了', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '閉じる', exact: true }).click();
  await page.keyboard.press('Escape');
  expect(exits).toEqual([]);
  expect(await exported(other)).toBe(changed);

  // Dirty current tab shows the local discard warning and supports Escape back to Exit.
  await edit(page, changed);
  await avatar.click();
  await exit.click();
  await expect(page.getByText('未保存の変更は失われます。')).toBeVisible();
  const cancel = page.getByRole('button', { name: 'キャンセル', exact: true });
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(exit).toBeFocused();
  await page.keyboard.press('Escape');

  await edit(page, text);
  await edit(other, text);
  await expect(other.getByRole('button', { name: '変更をアップロード' })).toBeDisabled();
  await avatar.click();
  await exit.click();
  for (const tab of [page, other]) {
    await expect(tab.getByRole('heading', { name: 'FlowSlate を終了しました' })).toBeVisible();
    await expect(
      tab.getByText('このタブは閉じて構いません。FlowSlate を再起動すると自動で復帰します。'),
    ).toBeVisible();
    await expect.poll(() => tab.evaluate(() => window.testEditor.closed)).toBeGreaterThanOrEqual(1);
  }
  expect(exits).toEqual(['local-1']);
  await page.route('**/api/health', (route) =>
    route.fulfill({
      json: { application: 'FlowSlate', status: 'ready' },
      headers: { 'X-FlowSlate-Instance': 'local-2' },
    }),
  );
  await expect(avatar).toBeVisible({ timeout: 8000 });
});

test('a restarted server cannot accept the old edit and Modified remains exportable', async ({
  page,
}) => {
  const f = await fixture(page);
  const changed = JSON.stringify({ ...initial, contentVersion: '2' }, null, 2);
  await edit(page, changed);
  let attempts = 0;
  await page.route('**/api/document/upload', async (route) => {
    attempts++;
    expect(route.request().headers()['x-flowslate-instance']).toBe('local-1');
    await route.fulfill({
      status: 409,
      headers: { 'X-FlowSlate-Instance': 'local-2' },
      json: { error: 'SESSION_CHANGED' },
    });
  });
  await uploadEdits(page);
  await expect(page.getByText(/FlowSlate が再起動しました/)).toBeVisible();
  await expect(page.getByText(/再読み込みの前にJSON/)).toBeVisible();
  await expect(page.getByRole('button', { name: '再読み込み', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '変更をアップロード' })).toHaveCount(0);
  expect(await exported(page)).toBe(changed);
  expect(attempts).toBe(1);
  expect(f.writes).toEqual([]);
});

test('long definitions switch to .txt attachments automatically and honor manual delivery modes across reloads and recovery', async ({
  page,
}) => {
  const flowTitle = 'Approval_Notification_Long_Workflow_Name';
  const largeDefinition = {
    ...initial,
    actions: Object.fromEntries(
      Array.from({ length: 120 }, (_, i) => [
        `Action_${String(i + 1).padStart(3, '0')}`,
        {
          type: 'Compose',
          inputs: `payload-${i}-${'x'.repeat(110)}`,
        },
      ]),
    ),
  };
  const largeText = JSON.stringify(largeDefinition, null, 2);
  const largeCompact = JSON.stringify(largeDefinition);
  const largeHash = createHash('sha256').update(largeCompact).digest('hex');
  const expectedLargeFilename = `FlowSlate-${flowTitle}-${largeHash.slice(0, 8)}.txt`;

  const downloads: string[] = [];
  page.on('download', (download) => {
    downloads.push(download.suggestedFilename());
  });

  const f = await fixture(page, 'writable', false, largeText, {
    name: flowTitle,
    rejection: { kind: 'definition', code: 'InvalidTemplate', action: 'Before' },
  });

  await expect(step(page, 2).locator('.handoff-attachment')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('flowslate:chat'))).toBeNull();

  const request = step(page, 1).getByRole('textbox', { name: '変更したい内容を入力' });
  const copy = step(page, 2).getByRole('button', { name: 'コピーしてチャットを開く' });
  await request.fill('長いフロー定義の名前を整理してください');

  const autoDownloadPromise = page.waitForEvent('download');
  await copy.click();
  const autoDownload = await autoDownloadPromise;
  expect(autoDownload.suggestedFilename()).toBe(expectedLargeFilename);
  expect(await readFile((await autoDownload.path()) as string, 'utf8')).toBe(largeText);
  expect(downloads).toEqual([expectedLargeFilename]);

  await expect.poll(() => page.evaluate(() => window.testEditor.opened)).toHaveLength(1);
  const autoPrompt = await page.evaluate(() => window.testEditor.prompt);
  expect(autoPrompt).not.toContain('payload-0-');
  expect(autoPrompt).not.toContain(largeCompact);
  expect(autoPrompt).toContain(expectedLargeFilename);
  expect(autoPrompt).toContain('Missing-attachment exception:');

  const attachmentNotice = step(page, 2).locator('.handoff-attachment');
  await expect(attachmentNotice).toBeVisible();
  await expect(attachmentNotice).toContainText(
    'コピーしたプロンプトを貼り付け、この .txt ファイルも一緒に添付してください。',
  );
  await expect(attachmentNotice.locator('code')).toHaveText(expectedLargeFilename);
  const redownload = attachmentNotice.getByRole('button', {
    name: '.txt を再ダウンロード',
    exact: true,
  });
  await expect(redownload).toBeEnabled();

  const desktopAxe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(desktopAxe.violations).toEqual([]);
  await page.screenshot({
    animations: 'disabled',
    path: 'test-results/workflow-attachment-ja.png',
  });
  await workflow(page).screenshot({
    animations: 'disabled',
    path: 'test-results/workflow-attachment-card-ja.png',
  });

  await page.evaluate(() => {
    window.testEditor.prompt = '';
  });
  await step(page, 2).getByRole('button', { name: '依頼をもう一度コピー', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.testEditor.prompt)).toBe(autoPrompt);
  expect(downloads).toHaveLength(1);

  const redownloadPromise = page.waitForEvent('download');
  await redownload.click();
  const redownloaded = await redownloadPromise;
  expect(redownloaded.suggestedFilename()).toBe(expectedLargeFilename);
  expect(await readFile((await redownloaded.path()) as string, 'utf8')).toBe(largeText);
  expect(downloads).toHaveLength(2);

  const chatSettings = step(page, 2).getByRole('button', { name: 'チャット設定', exact: true });
  await chatSettings.click();
  const deliverySelect = page.getByRole('combobox', { name: 'フロー定義の渡し方', exact: true });
  await expect(deliverySelect).toHaveValue('auto');
  await expect(page.locator('.workflow-popover')).toHaveCSS('opacity', '1');
  const popoverAxe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(popoverAxe.violations).toEqual([]);
  await page.screenshot({
    animations: 'disabled',
    path: 'test-results/workflow-chat-settings-delivery-ja.png',
  });

  await deliverySelect.selectOption({ label: '常にプロンプトへ含める' });
  await expect(deliverySelect).toHaveValue('inline');
  await page.reload();
  await expect(page.getByRole('heading', { name: flowTitle })).toBeVisible();
  await expect(page.locator('.monaco-diff-editor')).toBeVisible();

  await step(page, 2).getByRole('button', { name: 'チャット設定', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'フロー定義の渡し方', exact: true })).toHaveValue(
    'inline',
  );
  await page.keyboard.press('Escape');

  await step(page, 1)
    .getByRole('textbox', { name: '変更したい内容を入力' })
    .fill('インラインで送信してください');
  await step(page, 2).getByRole('button', { name: 'コピーしてチャットを開く' }).click();
  await expect.poll(() => page.evaluate(() => window.testEditor.opened)).toHaveLength(1);
  const inlinePrompt = await page.evaluate(() => window.testEditor.prompt);
  expect(inlinePrompt).toContain(largeCompact);
  expect(inlinePrompt).not.toContain('Missing-attachment exception:');
  await expect(step(page, 2).locator('.handoff-attachment')).toHaveCount(0);
  expect(downloads).toHaveLength(2);

  await page.evaluate(() => {
    localStorage.setItem('flowslate:chat', JSON.stringify({ id: 'copilot', custom: '' }));
  });
  await page.reload();
  await expect(page.getByRole('heading', { name: flowTitle })).toBeVisible();
  await expect(page.locator('.monaco-diff-editor')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('flowslate:chat'))).toBe(
    '{"id":"copilot","custom":""}',
  );
  await expect(
    step(page, 2).getByText('チャット設定を保存できません。この画面を開いている間だけ有効です。'),
  ).toHaveCount(0);

  await step(page, 2).getByRole('button', { name: 'チャット設定', exact: true }).click();
  await expect(page.getByRole('combobox', { name: 'フロー定義の渡し方', exact: true })).toHaveValue(
    'auto',
  );
  await page
    .getByRole('combobox', { name: 'フロー定義の渡し方', exact: true })
    .selectOption({ label: '常に .txt ファイルで添付' });
  await page.keyboard.press('Escape');

  const smallEdited = {
    ...initial,
    actions: { Before: { type: 'Compose', inputs: 'small-edited-payload' } },
  };
  const smallEditedText = JSON.stringify(smallEdited, null, 2);
  const smallEditedCompact = JSON.stringify(smallEdited);
  const smallEditedHash = createHash('sha256').update(smallEditedCompact).digest('hex');
  const expectedSmallFilename = `FlowSlate-${flowTitle}-${smallEditedHash.slice(0, 8)}.txt`;

  await edit(page, smallEditedText);
  await page.getByRole('button', { name: '変更をアップロード', exact: true }).click();
  const confirmDialog = page.getByRole('dialog', { name: flowTitle, exact: true });
  await expect(confirmDialog).toContainText('Production');
  await confirmDialog.getByRole('button', { name: 'アップロード', exact: true }).click();

  const fixButton = step(page, 5).getByRole('button', { name: '修正依頼をコピー', exact: true });
  await expect(fixButton).toBeEnabled();
  const fixDownloadPromise = page.waitForEvent('download');
  await fixButton.click();
  const fixDownload = await fixDownloadPromise;
  expect(fixDownload.suggestedFilename()).toBe(expectedSmallFilename);
  expect(await readFile((await fixDownload.path()) as string, 'utf8')).toBe(smallEditedText);
  expect(downloads).toHaveLength(3);

  const fixPrompt = await page.evaluate(() => window.testEditor.prompt);
  expect(fixPrompt).toContain('InvalidTemplate');
  expect(fixPrompt).toContain(expectedSmallFilename);
  expect(fixPrompt).toContain('Missing-attachment exception:');
  expect(fixPrompt).not.toContain('small-edited-payload');

  await page.evaluate(() => {
    window.testEditor.prompt = '';
  });
  await step(page, 5).getByRole('button', { name: 'もう一度コピー', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.testEditor.prompt)).toBe(fixPrompt);
  expect(downloads).toHaveLength(3);

  const designerDownloadPromise = page.waitForEvent('download');
  await step(page, 5).getByRole('button', { name: 'Designer での手順を依頼', exact: true }).click();
  const designerDownload = await designerDownloadPromise;
  expect(designerDownload.suggestedFilename()).toBe(expectedSmallFilename);
  expect(await readFile((await designerDownload.path()) as string, 'utf8')).toBe(smallEditedText);
  expect(downloads).toHaveLength(4);

  const designerPrompt = await page.evaluate(() => window.testEditor.prompt);
  expect(designerPrompt).toContain('CURRENT_EDITED_DEFINITION_JSON');
  expect(designerPrompt).toContain(expectedSmallFilename);
  expect(designerPrompt).not.toContain('small-edited-payload');
  expect(designerPrompt).not.toContain('OUTPUT CONTRACT');

  await page.evaluate(() => {
    window.testEditor.prompt = '';
  });
  await step(page, 5).getByRole('button', { name: 'もう一度コピー', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.testEditor.prompt)).toBe(designerPrompt);
  expect(downloads).toHaveLength(4);

  await page.setViewportSize({ width: 390, height: 844 });
  const narrowAttachment = step(page, 2).locator('.handoff-attachment');
  await narrowAttachment.scrollIntoViewIfNeeded();
  await expect(narrowAttachment).toBeVisible();
  await expect(narrowAttachment.locator('code')).toHaveText(expectedSmallFilename);
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(390);
  const narrowAxe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(narrowAxe.violations).toEqual([]);
  await page.screenshot({
    animations: 'disabled',
    path: 'test-results/workflow-attachment-narrow-ja.png',
    fullPage: true,
  });

  expect(f.external).toEqual([]);
});

test('local JSON and backup loading preserve target flow identity, pause upload behind live-diff confirmation, and guard dirty edits', async ({
  page,
}) => {
  const fromSavedWrapper = {
    ...initial,
    actions: { FromSavedWrapper: { type: 'Compose', inputs: 'wrapper-imported' } },
  };
  const fromLocalBackup = {
    ...initial,
    actions: { FromLocalBackup: { type: 'Compose', inputs: 'backup-imported' } },
  };
  const foreignDataverseWrapper = {
    environment: 'https://other-org.crm.dynamics.com',
    workflowId: '99999999-9999-9999-9999-999999999999',
    etag: 'W/"999"',
    clientdata: {
      properties: {
        definition: fromSavedWrapper,
        connectionReferences: { foreign: { connectionName: 'ignored' } },
      },
    },
  };
  const backupText = JSON.stringify(fromLocalBackup, null, 2);
  const f = await fixture(page, 'writable', false, text, {
    backups: [
      {
        id: '1732000000000-backup.json',
        savedAt: '2026-11-19T03:30:00.000Z',
        size: Buffer.byteLength(backupText),
        text: backupText,
      },
    ],
  });

  const importTrigger = page.getByRole('button', { name: 'ローカルから読み込む…', exact: true });
  await importTrigger.click();
  const importDialog = page.getByRole('dialog', { name: 'ローカルから読み込む' });
  await expect(importDialog).toBeVisible();

  await importDialog.locator('input[type="file"]').setInputFiles({
    name: 'foreign-backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(foreignDataverseWrapper)),
  });
  await expect(importDialog.getByRole('alert')).toHaveText(
    'このバックアップは別のフロー用です。現在開いているフローのバックアップを選んでください。',
  );
  await expect(importDialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(importDialog).toBeHidden();
  expect(await exported(page)).toBe(text);

  await importTrigger.click();
  await importDialog.locator('input[type="file"]').setInputFiles({
    name: 'matching-backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        ...foreignDataverseWrapper,
        environment: 'https://company.crm.dynamics.com',
        workflowId: id,
      }),
    ),
  });
  await expect(importDialog).toBeHidden();
  expect(page.url()).toContain(`/#/environments/${tenant}/flows/${id}`);
  expect(f.writes).toEqual([]);
  expect(JSON.parse(await exported(page))).toEqual(fromSavedWrapper);

  const liveDiffBanner = page.locator('.editor-live-diff');
  await expect(liveDiffBanner).toBeVisible();
  await expect(liveDiffBanner).toContainText('現在のライブ定義と差分があります。');
  await expect(step(page, 4)).toContainText(
    'ライブとの差分を確認してベースを確定するとアップロードできます。',
  );
  const uploadButton = page.getByRole('button', { name: '変更をアップロード', exact: true });
  await expect(uploadButton).toBeDisabled();

  await page.getByRole('button', { name: '元に戻す', exact: true }).click();
  expect(await exported(page)).toBe(text);
  await expect(liveDiffBanner).toHaveCount(0);
  await page.getByRole('button', { name: 'やり直す', exact: true }).click();
  expect(JSON.parse(await exported(page))).toEqual(fromSavedWrapper);
  await expect(liveDiffBanner).toBeVisible();
  await expect(uploadButton).toBeDisabled();

  const axeResult = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(axeResult.violations).toEqual([]);

  await importTrigger.click();
  await expect(importDialog).toBeVisible();
  await importDialog.locator('.editor-import-backup-item').first().click();
  await expect(importDialog.getByRole('heading', { name: '未保存の変更があります' })).toBeVisible();
  await importDialog.getByRole('button', { name: 'キャンセル', exact: true }).click();
  await expect(importDialog).toBeHidden();
  expect(JSON.parse(await exported(page))).toEqual(fromSavedWrapper);

  await importTrigger.click();
  await importDialog.locator('.editor-import-backup-item').first().click();
  const savedBeforeLoadPromise = page.waitForEvent('download');
  await importDialog.getByRole('button', { name: 'JSONを保存して読み込む', exact: true }).click();
  const savedBeforeLoad = await savedBeforeLoadPromise;
  expect(JSON.parse(await readFile((await savedBeforeLoad.path()) as string, 'utf8'))).toEqual(
    fromSavedWrapper,
  );
  await expect(importDialog).toBeHidden();
  expect(JSON.parse(await exported(page))).toEqual(fromLocalBackup);

  const manualDirty = {
    ...fromLocalBackup,
    actions: { ...fromLocalBackup.actions, Scratch: { type: 'Compose', inputs: 'scratch' } },
  };
  await edit(page, JSON.stringify(manualDirty, null, 2));
  await importTrigger.click();
  await importDialog.locator('.editor-import-backup-item').first().click();
  await importDialog.getByRole('button', { name: '破棄して読み込む', exact: true }).click();
  await expect(importDialog).toBeHidden();
  expect(JSON.parse(await exported(page))).toEqual(fromLocalBackup);
  expect(f.writes).toEqual([]);
  await expect(uploadButton).toBeDisabled();

  await liveDiffBanner.getByRole('button', { name: 'ライブとの差分を比較', exact: true }).click();
  await expect(page.locator('.original-in-monaco-diff-editor .view-lines')).toBeVisible();

  await liveDiffBanner
    .getByRole('button', { name: '現在のライブをベースにする', exact: true })
    .click();
  await expect(liveDiffBanner).toHaveCount(0);
  await expect(uploadButton).toBeEnabled();

  await uploadEdits(page);
  await expect(step(page, 4).getByRole('status')).toHaveText('保存済み · 送信した内容と一致');
  expect(f.writes).toHaveLength(1);
  expect(JSON.parse(f.writes[0] as string)).toEqual(fromLocalBackup);
  expect(f.external).toEqual([]);
});

test('closing the import dialog abandons an import that is still reloading the live flow', async ({
  page,
}) => {
  let release: (() => void) | undefined;
  let opened = false;
  await fixture(page, 'writable', false, text, {
    beforeDocument: async () => {
      if (opened) await new Promise<void>((resolve) => (release = resolve));
      opened = true;
    },
  });
  await page.getByRole('button', { name: 'ローカルから読み込む…', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'ローカルから読み込む' });
  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'old.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ ...initial, actions: {} })),
  });
  await expect.poll(() => release !== undefined).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  const reloaded = page.waitForResponse('**/api/document');
  release?.();
  await reloaded;
  await expect(page.getByRole('button', { name: 'JSONを保存', exact: true })).toBeEnabled();
  expect(await exported(page)).toBe(text);
});

for (const action of ['editing the request', 'undoing a local edit', 'relocking after cancel']) {
  test(`${action} exits rebase without accepting the live base for a normal patch`, async ({
    page,
  }) => {
    await fixture(page);
    const local = { ...initial, extra: { unknown: 'local' } };
    await page.getByRole('button', { name: 'ローカルから読み込む…' }).click();
    await page
      .getByRole('dialog')
      .locator('input[type="file"]')
      .setInputFiles({
        name: 'FlowSlate-Approval.json',
        mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(local)),
      });
    const banner = page.locator('.editor-live-diff');
    if (action === 'undoing a local edit') {
      await edit(page, JSON.stringify({ ...local, extra: { unknown: 'edited' } }));
    }
    await banner.getByRole('button', { name: 'AIで統合（リベース）' }).click();
    await expect
      .poll(() => page.evaluate(() => window.testEditor.prompt))
      .toContain('REBASE / MERGE RULES');
    if (action !== 'relocking after cancel') {
      const button = action === 'editing the request' ? '依頼を編集' : '元に戻す';
      await page.getByRole('button', { name: button, exact: true }).click();
    }
    const reply = {
      ...JSON.parse(answer),
      baseSha256: createHash('sha256').update(JSON.stringify(local)).digest('hex'),
    };
    await page.evaluate((value) => {
      window.testEditor.prompt = value;
    }, JSON.stringify(reply));
    await page.getByRole('button', { name: '回答を貼り付けて確認' }).click();
    if (action === 'relocking after cancel') {
      await page.locator('dialog.patch-review').getByRole('button', { name: 'キャンセル' }).click();
      await page.getByRole('button', { name: 'アクション一覧', exact: true }).click();
      const outline = page.locator('.editor-assistance.editor-outline:visible');
      await outline.getByRole('button', { name: '編集スコープを選択' }).click();
      await outline.getByRole('button', { name: 'Before', exact: true }).click();
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: '回答を貼り付けて確認' }).click();
      await expect(step(page, 3).locator('.handoff-error code')).toHaveText('/actions/After');
      await expect(page.getByRole('button', { name: '変更をアップロード' })).toBeDisabled();
      return;
    }
    await page.getByRole('button', { name: 'エディターに適用' }).click();
    expect(JSON.parse(await exported(page)).actions.After.inputs).toBe('changed');
    await expect(banner).toBeVisible();
    await expect(page.getByRole('button', { name: '変更をアップロード' })).toBeDisabled();
  });
}

test('REMOTE_DRIFT rebase handoff reloads live THEIRS into Original, keeps OURS in Modified, and enables upload after PatchReview merge', async ({
  page,
}) => {
  const ours = {
    ...initial,
    actions: {
      ...initial.actions,
      LocalEdit: { type: 'Compose', inputs: 'from-local-ours' },
    },
  };
  const theirs = {
    ...initial,
    actions: {
      ...initial.actions,
      RemoteEdit: { type: 'Compose', inputs: 'from-remote-theirs' },
    },
  };
  const oursText = JSON.stringify(ours, null, 2);
  const theirsText = JSON.stringify(theirs, null, 2);
  const f = await fixture(page, 'writable', false, text, { uploadIssue: 'drift' });

  await edit(page, oursText);
  f.setCurrent(theirsText);
  await uploadEdits(page);
  await expect(step(page, 4).getByRole('status')).toHaveText(
    'Power Automate 側で別の変更が見つかったため、アップロードを中止しました。',
  );

  f.setUploadIssue(undefined);
  const rebaseButton = step(page, 5).getByRole('button', {
    name: 'AIで統合（リベース）',
    exact: true,
  });
  await expect(rebaseButton).toBeEnabled();
  await rebaseButton.click();

  const liveDiffBanner = page.locator('.editor-live-diff');
  await expect(liveDiffBanner).toBeVisible();
  const uploadButton = page.getByRole('button', { name: '変更をアップロード', exact: true });
  await expect(uploadButton).toBeDisabled();
  expect(await page.evaluate(() => window.testEditor.opened)).toEqual([]);

  await liveDiffBanner.getByRole('button', { name: 'ライブとの差分を比較', exact: true }).click();
  await expect(page.locator('.original-in-monaco-diff-editor')).toContainText('RemoteEdit');
  expect(JSON.parse(await exported(page))).toEqual(ours);

  const oursHash = createHash('sha256').update(JSON.stringify(ours)).digest('hex');
  const copiedPrompt = await page.evaluate(() => window.testEditor.prompt);
  expect(copiedPrompt).toContain('REBASE / MERGE RULES');
  expect(copiedPrompt).toContain('LATEST_LIVE_DEFINITION_JSON (THEIRS)');
  expect(copiedPrompt).toContain('from-remote-theirs');
  expect(copiedPrompt).toContain('from-local-ours');
  expect(copiedPrompt).toContain(`BASE_SHA256\n${oursHash}`);

  const paste = page.getByRole('button', { name: '回答を貼り付けて確認', exact: true });
  for (const [baseSha256, button, error] of [
    [oursHash, '修正用プロンプトをコピー', 'PATCH_PATH_INVALID'],
    [hash, '最新の内容で依頼をコピー', 'PATCH_BASE_MISMATCH'],
  ] as const) {
    const invalid = JSON.stringify({
      baseSha256,
      summary: 'Invalid merge',
      patch: [{ op: 'remove', path: '/actions/Missing' }],
    });
    await page.evaluate((value) => {
      window.testEditor.prompt = value;
    }, invalid);
    await paste.click();
    await page.getByRole('button', { name: button, exact: true }).click();
    const prompt = await page.evaluate(() => window.testEditor.prompt);
    expect(prompt).toContain(error);
    for (const section of ['LATEST_LIVE_DEFINITION_JSON (THEIRS)', 'REBASE / MERGE RULES']) {
      expect.soft(prompt.includes(section), `${error} should retain ${section}`).toBe(true);
    }
  }

  const mergedReply = JSON.stringify({
    baseSha256: oursHash,
    summary: 'Integrate RemoteEdit while keeping LocalEdit',
    messageMarkdown: '- Integrated `RemoteEdit` from live\n- Preserved `LocalEdit`',
    patch: [
      {
        op: 'add',
        path: '/actions/RemoteEdit',
        value: { type: 'Compose', inputs: 'from-remote-theirs' },
      },
    ],
  });
  await (await manualAnswer(page)).fill(mergedReply);
  await page.getByRole('button', { name: '変更を確認', exact: true }).click();

  const reviewDialog = page.getByRole('dialog', { name: '変更を確認' });
  await expect(reviewDialog).toBeVisible();
  await reviewDialog.locator('summary').filter({ hasText: 'RemoteEdit' }).click();
  await expect(reviewDialog).toContainText('/actions/RemoteEdit');
  await expect(reviewDialog).toContainText('from-remote-theirs');
  await reviewDialog.getByRole('button', { name: 'エディターに適用', exact: true }).click();
  await expect(reviewDialog).toBeHidden();

  await expect(liveDiffBanner).toHaveCount(0);
  await expect(uploadButton).toBeEnabled();
  await page.getByRole('button', { name: '元に戻す', exact: true }).click();
  expect(JSON.parse(await exported(page))).toEqual(ours);
  await expect(liveDiffBanner).toBeVisible();
  await expect(uploadButton).toBeDisabled();
  await page.getByRole('button', { name: 'やり直す', exact: true }).click();
  await expect(liveDiffBanner).toHaveCount(0);
  await expect(uploadButton).toBeEnabled();

  await uploadEdits(page);
  await expect(step(page, 4).getByRole('status')).toHaveText('保存済み · 送信した内容と一致');
  expect(f.writes).toHaveLength(2);
  expect(JSON.parse(f.writes[1] as string)).toEqual({
    ...ours,
    actions: {
      ...ours.actions,
      RemoteEdit: { type: 'Compose', inputs: 'from-remote-theirs' },
    },
  });
  await page.getByRole('button', { name: '元に戻す', exact: true }).click();
  await expect(liveDiffBanner).toBeVisible();
  await expect(uploadButton).toBeDisabled();
  expect(f.external).toEqual([]);
});

test('optional scope locking and on-demand static reachability preserve full JSON context, guard boundaries, and localize cleanly', async ({
  page,
}) => {
  test.setTimeout(90_000);
  // A visible tooltip takes the first Escape for itself.
  const closeGraph = () =>
    expect(async () => {
      const dialog = page.locator('.graph-dialog');
      if (await dialog.isVisible()) await dialog.press('Escape');
      await expect(dialog).toBeHidden({ timeout: 500 });
    }).toPass();
  await page.setViewportSize({ width: 1280, height: 800 });

  const scopedFlow = {
    ...initial,
    triggers: {
      Manual: { type: 'Request', kind: 'Button' },
    },
    actions: {
      '001_Init_Status': {
        type: 'InitializeVariable',
        inputs: {
          variables: [{ name: 'varStatus', type: 'string', value: 'pending' }],
        },
        runAfter: {},
      },
      '002_Audit_Parallel': {
        type: 'Compose',
        inputs: "@variables(concat('var', 'Dynamic'))",
        runAfter: {},
      },
      '003_Tag_Run': {
        type: 'Compose',
        inputs: 'run-tag',
        runAfter: {},
      },
      '010_Scope_Process': {
        type: 'Scope',
        actions: {
          '011_Calc_Payload': {
            type: 'Compose',
            inputs: 'approved-payload',
            runAfter: {},
          },
          '012_Set_Status': {
            type: 'SetVariable',
            inputs: { name: 'varStatus', value: 'approved' },
            runAfter: { '011_Calc_Payload': ['Succeeded'] },
          },
        },
        runAfter: { '001_Init_Status': ['Succeeded'] },
      },
      '080_Log_ControlOnly': {
        type: 'Compose',
        inputs: 'completed-step',
        runAfter: { '010_Scope_Process': ['Succeeded'] },
      },
      '090_Send_Mail': {
        type: 'OpenApiConnection',
        inputs: {
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_office365',
            connectionName: 'shared_office365',
            operationId: 'SendEmailV2',
          },
          parameters: {
            'emailMessage/To': 'ops@example.test',
            'emailMessage/Subject': "@variables('varStatus')",
            'emailMessage/Body': "@{outputs('011_Calc_Payload')}",
          },
        },
        runAfter: { '080_Log_ControlOnly': ['Succeeded'] },
      },
      '100_End_Flow': {
        type: 'Terminate',
        inputs: { runStatus: 'Succeeded' },
        runAfter: { '090_Send_Mail': ['Succeeded'] },
      },
    },
  };
  const scopedText = JSON.stringify(scopedFlow, null, 2);
  const scopedHash = createHash('sha256').update(JSON.stringify(scopedFlow)).digest('hex');
  const f = await fixture(page, 'writable', false, scopedText);

  await expect(page.locator('.handoff-scope-lock')).toHaveCount(0);

  const openOutline = page.getByRole('button', { name: 'アクション一覧', exact: true });
  await openOutline.click();
  const outlineSurface = page.locator('.editor-assistance.editor-outline:visible');
  await expect(outlineSurface).toBeVisible();
  const selectModeButton = outlineSurface.getByRole('button', {
    name: '編集スコープを選択',
    exact: true,
  });
  await expect(selectModeButton).toHaveAttribute('aria-pressed', 'false');
  await selectModeButton.click();

  const doneSelectingButton = outlineSurface.getByRole('button', {
    name: 'スコープ選択を完了',
    exact: true,
  });
  await expect(doneSelectingButton).toHaveAttribute('aria-pressed', 'true');

  const scopeOutlineButton = outlineSurface
    .locator('.action-outline')
    .getByRole('button', { name: '010_Scope_Process', exact: true });
  await expect(scopeOutlineButton).toHaveAttribute('aria-pressed', 'false');
  await scopeOutlineButton.click();
  await expect(outlineSurface).toBeVisible();
  await expect(scopeOutlineButton).toHaveAttribute('aria-pressed', 'true');
  await expect(
    outlineSurface.locator('.action-outline li[data-scope-locked="root"]'),
  ).toContainText('010_Scope_Process');
  await expect(
    outlineSurface.locator('.action-outline li[data-scope-locked="inside"]'),
  ).toHaveCount(2);

  await outlineSurface.evaluate(async (surface) => {
    await Promise.allSettled(surface.getAnimations().map((animation) => animation.finished));
  });
  const outlineAxe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(outlineAxe.violations).toEqual([]);
  await page.screenshot({
    path: 'test-results/scope-lock-outline-ja.png',
    fullPage: true,
    animations: 'disabled',
  });

  await page.keyboard.press('Escape');
  await expect(outlineSurface).toBeHidden();

  const scopeBanner = step(page, 1).locator('.handoff-scope-lock');
  await expect(scopeBanner).toBeVisible();
  await expect(scopeBanner).toContainText('編集スコープ固定中（全量送信・配下のみ変更許可）');
  await expect(scopeBanner.locator('.handoff-scope-targets code')).toHaveText([
    '010_Scope_Process',
  ]);

  const handoffAxe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(handoffAxe.violations).toEqual([]);
  await page.screenshot({
    path: 'test-results/scope-lock-handoff-ja.png',
    fullPage: true,
    animations: 'disabled',
  });

  const openGraph = () =>
    page.getByRole('button', { name: /^(フロー図|Flow diagram|แผนภาพโฟลว์)$/ }).click();
  const pickNode = async (name: string) => {
    const input = page.locator('.graph-dialog').getByRole('combobox');
    await input.click();
    await input.fill(name);
    await page
      .getByRole('option')
      .filter({ has: page.getByText(name, { exact: true }) })
      .click();
  };
  await openGraph();
  await expect(page.getByRole('button', { name: '全体を表示', exact: true })).toBeEnabled();
  await pickNode('010_Scope_Process');
  const inspectorLockButton = page
    .locator('.graph-inspector')
    .getByRole('button', { name: '010_Scope_Process のスコープ固定を解除', exact: true });
  await expect(inspectorLockButton).toHaveAttribute('aria-pressed', 'true');
  await closeGraph();
  await expect(page.locator('.graph-dialog')).toBeHidden();

  const requestBox = step(page, 1).getByRole('textbox', {
    name: '変更したい内容を入力',
    exact: true,
  });
  await requestBox.fill('Scope 内に集計処理と異常時の終了を追加してください');
  await step(page, 2)
    .getByRole('button', { name: 'コピーしてチャットを開く', exact: true })
    .click();
  const lockedPrompt = await page.evaluate(() => window.testEditor.prompt);
  expect(lockedPrompt).toContain('"001_Init_Status"');
  expect(lockedPrompt).toContain('"090_Send_Mail"');
  expect(lockedPrompt).toContain('TARGET SCOPE LOCK');
  expect(lockedPrompt).toContain('/actions/010_Scope_Process (010_Scope_Process, type: Scope)');
  expect(lockedPrompt).toContain('042a_');
  expect(lockedPrompt).toContain('do NOT renumber actions outside the locked scope');
  expect(lockedPrompt).toContain(
    'Action "011_Calc_Payload" (/actions/010_Scope_Process/actions/011_Calc_Payload) referenced outside by: 090_Send_Mail',
  );
  expect(lockedPrompt).toContain('Variable "varStatus" shared across the lock boundary');
  expect(lockedPrompt).toContain(
    'Dynamic expression or variable references exist outside the locked scope',
  );

  const outsideReply = JSON.stringify({
    baseSha256: scopedHash,
    summary: 'Update recipient outside locked scope',
    messageMarkdown: 'Updated `090_Send_Mail` recipient.',
    patch: [
      {
        op: 'replace',
        path: '/actions/090_Send_Mail/inputs/parameters/emailMessage~1To',
        value: 'audit@example.test',
      },
    ],
  });
  await page.evaluate((value) => {
    window.testEditor.prompt = value;
  }, outsideReply);
  await step(page, 3).getByRole('button', { name: '回答を貼り付けて確認', exact: true }).click();

  const reviewDialog = page.locator('dialog.patch-review');
  await expect(reviewDialog).toBeHidden();
  const handoffError = step(page, 3).locator('.handoff-error');
  await expect(handoffError).toBeVisible();
  await expect(handoffError).toContainText(
    '固定したスコープ外への変更が含まれています。修正用プロンプトをコピーするか、スコープ固定を解除してから確認してください。',
  );
  await expect(handoffError.locator('code')).toHaveText(
    '/actions/090_Send_Mail/inputs/parameters/emailMessage~1To',
  );

  await step(page, 3)
    .getByRole('button', { name: '修正用プロンプトをコピー', exact: true })
    .click();
  const repairPrompt = await page.evaluate(() => window.testEditor.prompt);
  expect(repairPrompt).toContain('PATCH_OUTSIDE_SCOPE');
  expect(repairPrompt).toContain('/actions/010_Scope_Process');
  expect(repairPrompt).toContain('/actions/090_Send_Mail/inputs/parameters/emailMessage~1To');

  await page.evaluate((value) => {
    window.testEditor.prompt = value;
  }, outsideReply);
  await step(page, 3).getByRole('button', { name: '回答を貼り付けて確認', exact: true }).click();
  await expect(handoffError).toBeVisible();
  await step(page, 3)
    .getByRole('button', { name: '固定を解除して回答を確認', exact: true })
    .click();
  await expect(page.locator('.handoff-scope-lock')).toHaveCount(0);
  await expect(reviewDialog).toBeVisible();
  await reviewDialog.getByRole('button', { name: 'キャンセル', exact: true }).click();
  await expect(reviewDialog).toBeHidden();

  await openGraph();
  await expect(page.getByRole('button', { name: '全体を表示', exact: true })).toBeEnabled();
  await pickNode('010_Scope_Process');
  const lockFromGraph = page
    .locator('.graph-inspector')
    .getByRole('button', { name: '編集対象を 010_Scope_Process に固定', exact: true });
  await expect(lockFromGraph).toHaveAttribute('aria-pressed', 'false');
  await lockFromGraph.click();
  await expect(
    page
      .locator('.graph-inspector')
      .getByRole('button', { name: '010_Scope_Process のスコープ固定を解除', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await closeGraph();
  await expect(scopeBanner).toBeVisible();

  await expect(page.getByRole('button', { name: '変更内容をもう一度確認' })).toHaveCount(0);

  const inScopeReply = JSON.stringify({
    baseSha256: scopedHash,
    summary: 'Add 011a_Calc_Extra and failure Terminate inside 010_Scope_Process',
    messageMarkdown:
      '- Added `011a_Calc_Extra`\n- Updated `012_Set_Status`\n- Added `013a_Stop_Invalid`',
    patch: [
      {
        op: 'add',
        path: '/actions/010_Scope_Process/actions/011a_Calc_Extra',
        value: {
          type: 'Compose',
          inputs: "@concat(outputs('011_Calc_Payload'), '-extra')",
          runAfter: { '011_Calc_Payload': ['Succeeded'] },
        },
      },
      {
        op: 'replace',
        path: '/actions/010_Scope_Process/actions/012_Set_Status/inputs/value',
        value: "@outputs('011a_Calc_Extra')",
      },
      {
        op: 'replace',
        path: '/actions/010_Scope_Process/actions/012_Set_Status/runAfter',
        value: { '011a_Calc_Extra': ['Succeeded'] },
      },
      {
        op: 'add',
        path: '/actions/010_Scope_Process/actions/013a_Stop_Invalid',
        value: {
          type: 'Terminate',
          inputs: { runStatus: 'Failed' },
          runAfter: { '012_Set_Status': ['Failed'] },
        },
      },
    ],
  });
  await page.evaluate((value) => {
    window.testEditor.prompt = value;
  }, inScopeReply);
  await step(page, 3).getByRole('button', { name: '回答を貼り付けて確認', exact: true }).click();

  await expect(reviewDialog).toBeVisible();
  const reviewReachability = reviewDialog.locator('details.patch-review-reachability');
  await expect(reviewReachability).toBeVisible();
  expect(await reviewReachability.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
  await expect(reviewReachability.locator('.reachability-body')).toHaveCount(0);

  await reviewReachability.locator(':scope > summary').click();
  expect(await reviewReachability.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(true);
  await expect(reviewReachability).toContainText(
    'Terminate の追加・削除・変更が含まれるため、後続や並列分岐の実行有無が変わる場合があります。',
  );
  await expect(reviewReachability).toContainText(
    '動的な式参照または変数名が含まれるため、静的な参照追跡に現れない依存がある可能性があります。',
  );
  const reviewDataGroup = reviewReachability.locator('[data-reachability-group="data"]');
  await expect(reviewDataGroup).toContainText('データ・変数参照あり（1）');
  await expect(reviewDataGroup).toContainText('090_Send_Mail');
  await expect(reviewDataGroup).toContainText('外部接続境界');
  await expect(reviewDataGroup).toContainText('shared_office365 · SendEmailV2');

  const reviewControlGroup = reviewReachability.locator('[data-reachability-group="controlOnly"]');
  await expect(reviewControlGroup).toContainText('実行順のみ後続（2）');
  await expect(reviewControlGroup).toContainText('100_End_Flow');
  await expect(reviewControlGroup).toContainText('実行終了');
  await expect(reviewControlGroup).toContainText('080_Log_ControlOnly');
  await expect(reviewControlGroup).toContainText('フロー内処理');

  const reviewUnreachableGroup = reviewReachability.locator(
    '[data-reachability-group="unreachable"]',
  );
  await expect(reviewUnreachableGroup).toContainText('静的グラフ上で未到達（5）');
  await expect(reviewUnreachableGroup.locator('details.reachability-internal')).toContainText(
    'フロー内処理（5件）',
  );
  await expect(reviewReachability).toContainText(
    '外部 DB・キュー・別フロー等を介した間接影響は静的解析の対象外です。',
  );

  const reviewAxe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(reviewAxe.violations).toEqual([]);
  await page.screenshot({
    path: 'test-results/reachability-review-ja.png',
    animations: 'disabled',
  });

  await reviewDialog.getByRole('button', { name: 'エディターに適用', exact: true }).click();
  await expect(reviewDialog).toBeHidden();
  await expect(scopeBanner).toBeVisible();

  await openGraph();
  await page.getByRole('radio', { name: '変更後', exact: true }).check();
  await expect(page.getByRole('button', { name: '全体を表示', exact: true })).toBeEnabled();
  await pickNode('010_Scope_Process');
  const graphReachability = page.locator('.graph-inspector details.graph-node-reachability');
  await expect(graphReachability).toBeVisible();
  expect(await graphReachability.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(false);
  await graphReachability.locator(':scope > summary').click();
  expect(await graphReachability.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(true);

  await expect(graphReachability).toContainText(
    'Terminate の追加・削除・変更が含まれるため、後続や並列分岐の実行有無が変わる場合があります。',
  );
  await expect(graphReachability).toContainText(
    '動的な式参照または変数名が含まれるため、静的な参照追跡に現れない依存がある可能性があります。',
  );
  await expect(graphReachability.locator('[data-reachability-group="data"]')).toContainText(
    'shared_office365 · SendEmailV2',
  );
  await expect(graphReachability.locator('[data-reachability-group="controlOnly"]')).toContainText(
    '100_End_Flow',
  );
  await expect(graphReachability.locator('[data-reachability-group="unreachable"]')).toContainText(
    '002_Audit_Parallel',
  );
  await expect(graphReachability).toContainText(
    '外部 DB・キュー・別フロー等を介した間接影響は静的解析の対象外です。',
  );

  const graphAxe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(graphAxe.violations).toEqual([]);
  await page.screenshot({
    path: 'test-results/reachability-graph-ja.png',
    animations: 'disabled',
  });

  await page.getByRole('button', { name: '詳細を下に表示', exact: true }).click();
  await expect(page.locator('.graph-workbench')).toHaveAttribute('data-placement', 'bottom');
  const bottomWidth = await graphReachability.evaluate((el) => el.getBoundingClientRect().width);
  expect(bottomWidth).toBeGreaterThanOrEqual(260);
  await page.getByRole('button', { name: '詳細を左に表示', exact: true }).click();
  await closeGraph();

  const visibleTexts = () =>
    page.evaluate(() => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const chunks: string[] = [];
      while (walker.nextNode()) chunks.push(walker.currentNode.nodeValue ?? '');
      return chunks.join('\n');
    });

  await selectLocale(page, 'th');
  await expect(scopeBanner).toContainText(
    'ล็อกขอบเขตการแก้ไขอยู่ (ส่งนิยามทั้งหมด แต่อนุญาตให้แก้เฉพาะภายในขอบเขต)',
  );
  await openGraph();
  await expect(page.getByRole('button', { name: 'แสดงพอดีหน้าจอ', exact: true })).toBeEnabled();
  if (!(await graphReachability.evaluate((el) => (el as HTMLDetailsElement).open))) {
    await graphReachability.locator(':scope > summary').click();
  }
  await expect(graphReachability).toContainText('มีการอ้างอิงข้อมูลหรือตัวแปร (1)');
  await expect(graphReachability).toContainText('ขอบเขตการเชื่อมต่อภายนอก');
  await expect(graphReachability).toContainText('จบการทำงาน');
  await expect(graphReachability).toContainText('การประมวลผลภายใน Flow');
  expect(await visibleTexts()).not.toMatch(/\b(?:scope|reachability|error)\.[a-zA-Z_]+/);
  await closeGraph();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'รายการแอ็กชัน', exact: true }).click();
  await expect(outlineSurface).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(390);
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 1280, height: 800 });
  await selectLocale(page, 'en');
  await expect(scopeBanner).toContainText(
    'Editing scope locked (full JSON sent; edits restricted to locked scope)',
  );
  await openGraph();
  await expect(page.getByRole('button', { name: 'Fit to view', exact: true })).toBeEnabled();
  if (!(await graphReachability.evaluate((el) => (el as HTMLDetailsElement).open))) {
    await graphReachability.locator(':scope > summary').click();
  }
  await expect(graphReachability).toContainText('Data or variable reference (1)');
  await expect(graphReachability).toContainText('External connection');
  await expect(graphReachability).toContainText('Termination');
  await expect(graphReachability).toContainText('In-flow processing');
  expect(await visibleTexts()).not.toMatch(/\b(?:scope|reachability|error)\.[a-zA-Z_]+/);
  await closeGraph();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Action outline', exact: true }).click();
  await expect(outlineSurface).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(390);
  await page.keyboard.press('Escape');

  await selectLocale(page, 'ja');
  await expect(scopeBanner).toContainText('編集スコープ固定中（全量送信・配下のみ変更許可）');
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
    .toBeLessThanOrEqual(390);
  await scopeBanner.scrollIntoViewIfNeeded();
  await page.screenshot({
    path: 'test-results/scope-lock-handoff-narrow-ja.png',
    fullPage: true,
    animations: 'disabled',
  });

  expect(f.writes).toEqual([]);
  expect(f.external).toEqual([]);
});

test('donor action picker pre-checks connections, preserves compose draft across reload, and rejects leftover placeholders', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const teamsFlowId = '33333333-3333-3333-3333-333333333333';
  const syncFlowId = '44444444-4444-4444-4444-444444444444';
  const approvalsFlowId = '55555555-5555-5555-5555-555555555555';
  const donorInitial = {
    ...initial,
    actions: {
      ...initial.actions,
      StaleInTextTeams: {
        type: 'OpenApiConnection',
        inputs: {
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_teams',
            operationId: 'GetTeams',
            connectionName: 'stale_in_def_teams',
          },
        },
      },
    },
  };
  const donorInitialText = JSON.stringify(donorInitial, null, 2);
  const donorHash = createHash('sha256').update(JSON.stringify(donorInitial)).digest('hex');
  const baseRow = {
    provider: 'dataverse',
    workflowId: null,
    flowRpId: null,
    state: 'active',
    componentState: 0,
    modifiedOn: '2026-11-19T03:42:10Z',
    owner: 'Person',
    ownerId: tenant,
    owned: true,
    managed: false,
  };
  const initialFlows = [
    { ...baseRow, id, workflowId: id, name: 'Approval' },
    { ...baseRow, id: teamsFlowId, workflowId: teamsFlowId, name: 'Teams Notification Template' },
    { ...baseRow, id: syncFlowId, workflowId: syncFlowId, name: 'Inventory Sync' },
  ];
  const f = await fixture(page, 'writable', false, donorInitialText, {
    flows: initialFlows,
    backups: [
      {
        id: '1732000000000-backup.json',
        savedAt: '2026-11-19T03:30:00.000Z',
        size: Buffer.byteLength(donorInitialText),
        text: donorInitialText,
      },
    ],
    donorActionsByFlow: {
      [teamsFlowId]: {
        actions: [
          {
            id: '/actions/010_Post_Adaptive_Card',
            actionName: '010_Post_Adaptive_Card',
            connector: 'shared_teams',
            apiId: '/providers/Microsoft.PowerApps/apis/shared_teams',
            operationId: 'PostCardToConversation',
            parameters: {
              poster: '__DONOR_1__',
              location: '__DONOR_2__',
              'body/recipient': '__DONOR_3__',
              'body/messageBody': '__DONOR_4__',
              alert: true,
            },
          },
          {
            id: '/actions/020_Post_Message',
            actionName: '020_Post_Message',
            connector: 'shared_teams',
            apiId: '/providers/Microsoft.PowerApps/apis/shared_teams',
            operationId: 'PostMessageToConversation',
            parameters: {
              poster: '__DONOR_1__',
            },
          },
        ],
      },
      [approvalsFlowId]: {
        actions: [
          {
            id: '/actions/010_Start_Approval',
            actionName: '010_Start_Approval',
            connector: 'shared_approvals',
            apiId: '/providers/Microsoft.PowerApps/apis/shared_approvals',
            operationId: 'StartAndWaitForAnApproval',
          },
        ],
      },
    },
    connectionReferences: [],
  });

  expect(f.flowReads()).toBe(0);
  await step(page, 1).getByRole('button', { name: '参照アクションを添付…', exact: true }).click();
  const initialPicker = page.getByRole('dialog', { name: '参照アクションを添付' });
  await expect(initialPicker).toBeVisible();
  await expect(
    initialPicker.getByRole('button', { name: 'Teams Notification Template' }),
  ).toBeVisible();
  expect(f.flowReads()).toBe(1);
  expect(f.backupReads()).toBe(0);
  const localTab = initialPicker.getByRole('button', { name: 'ローカル JSON', exact: true });
  await localTab.click();
  await expect(initialPicker.locator('.editor-import-backup-item')).toBeVisible();
  expect(f.backupReads()).toBe(1);
  await initialPicker.getByRole('button', { name: '他のフロー', exact: true }).click();
  await localTab.click();
  await expect(initialPicker.locator('.editor-import-backup-item')).toBeVisible();
  expect(f.backupReads()).toBe(1);
  await initialPicker.getByRole('button', { name: '完了', exact: true }).click();
  await expect(initialPicker).toBeHidden();

  await page.getByRole('button', { name: 'フロー一覧へ戻る', exact: true }).click();
  await expect(
    page.getByRole('link', { name: /^Teams Notification Template Person\b/ }),
  ).toBeVisible();
  expect(f.flowReads()).toBe(1);

  f.setFlows([
    ...initialFlows,
    { ...baseRow, id: approvalsFlowId, workflowId: approvalsFlowId, name: 'Approval Template' },
  ]);
  await page.getByRole('button', { name: '更新', exact: true }).click();
  await expect(page.getByRole('link', { name: /^Approval Template Person\b/ })).toBeVisible();
  expect(f.flowReads()).toBe(2);

  await page.getByRole('link', { name: /^Approval Person\b/ }).click();
  await expect(page.getByRole('heading', { name: 'Approval', exact: true })).toBeVisible();
  await expect(page.locator('.monaco-diff-editor')).toBeVisible();

  const requestBox = step(page, 1).getByRole('textbox', {
    name: '変更したい内容を入力',
    exact: true,
  });
  const copyButton = step(page, 2).getByRole('button', {
    name: 'コピーしてチャットを開く',
    exact: true,
  });

  await expect(step(page, 1).locator('.handoff-donors')).toHaveCount(0);
  await requestBox.fill('まずは通常の依頼コピーを確認');
  await expect(copyButton).toBeEnabled();
  await copyButton.click();
  const plainPrompt = await page.evaluate(() => window.testEditor.prompt);
  expect(plainPrompt).not.toContain('REFERENCE_ACTION_SHAPES');
  await step(page, 1).getByRole('button', { name: '依頼を編集', exact: true }).click();
  await requestBox.fill('');

  await step(page, 1).getByRole('button', { name: '参照アクションを添付…', exact: true }).click();
  const picker = page.getByRole('dialog', { name: '参照アクションを添付' });
  await expect(picker).toBeVisible();
  await expect(picker.getByRole('button', { name: 'Teams Notification Template' })).toBeVisible();
  await expect(picker.getByRole('button', { name: 'Inventory Sync' })).toBeVisible();
  await expect(picker.getByRole('button', { name: 'Approval Template' })).toBeVisible();
  await expect(picker.getByRole('button', { name: 'Approval', exact: true })).toHaveCount(0);
  expect(f.flowReads()).toBe(2);

  const pickerAxe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(pickerAxe.violations).toEqual([]);
  await page.screenshot({
    path: 'test-results/donor-picker-dialog-ja.png',
    animations: 'disabled',
  });

  await picker.getByRole('button', { name: 'Teams Notification Template' }).click();
  const teamsCardAction = picker.getByRole('button', { name: /010_Post_Adaptive_Card/ });
  await expect(teamsCardAction).toHaveAttribute('aria-pressed', 'false');
  await teamsCardAction.click();
  await expect(teamsCardAction).toHaveAttribute('aria-pressed', 'true');
  await expect(picker.locator('.donor-picker-count')).toHaveText('1 / 2 件選択中');

  await picker.getByRole('button', { name: 'ローカル JSON', exact: true }).click();
  const localDonorFlow = {
    $schema:
      'https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#',
    contentVersion: '1.0.0.0',
    triggers: {},
    actions: {
      '010_Get_Items': {
        type: 'OpenApiConnection',
        inputs: {
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_sharepointonline',
            operationId: 'GetItems',
            connectionName: 'shared_sharepointonline_other_tenant',
          },
          parameters: {
            dataset: 'https://contoso.sharepoint.com/sites/ConfidentialHR',
            table: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
            $top: 50,
          },
        },
      },
      '020_Create_Item': {
        type: 'OpenApiConnection',
        inputs: {
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_sharepointonline',
            operationId: 'PostItem',
            connectionName: 'shared_sharepointonline_other_tenant',
          },
          parameters: {
            dataset: 'https://contoso.sharepoint.com/sites/ConfidentialHR',
            table: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
            'item/Title': 'Secret Row',
          },
        },
      },
    },
  };
  await picker.locator('input[type="file"]').setInputFiles({
    name: 'sharepoint-template.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(localDonorFlow, null, 2)),
  });

  const spGetItemsAction = picker.getByRole('button', { name: /010_Get_Items/ });
  const spCreateItemAction = picker.getByRole('button', { name: /020_Create_Item/ });
  await expect(spGetItemsAction).toBeEnabled();
  await expect(spCreateItemAction).toBeEnabled();
  await spGetItemsAction.click();
  await expect(spGetItemsAction).toHaveAttribute('aria-pressed', 'true');
  await expect(picker.locator('.donor-picker-count')).toHaveText('2 / 2 件選択中');
  await expect(spCreateItemAction).toBeDisabled();
  await expect(spGetItemsAction).toBeEnabled();

  await picker.getByRole('button', { name: 'ファイル選択に戻る', exact: true }).click();
  await picker.locator('input[type="file"]').setInputFiles({
    name: 'sharepoint-template.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(localDonorFlow)),
  });
  await expect(picker.getByRole('button', { name: /010_Get_Items/ })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await expect(picker.getByRole('button', { name: /010_Get_Items/ })).toBeDisabled();

  await picker.getByRole('button', { name: '完了', exact: true }).click();
  await expect(picker).toBeHidden();

  const donorsCard = step(page, 1).locator('.handoff-donors');
  await expect(donorsCard).toBeVisible();
  await expect(donorsCard).toContainText('参照アクション（2件）');
  await expect(donorsCard).not.toContainText('stale_in_def_teams');
  await expect(donorsCard.locator('.handoff-donor-missing')).toHaveCount(2);

  f.setConnectionReferences([
    {
      connectionName: 'shared_sharepointonline_1',
      connector: 'shared_sharepointonline',
    },
    {
      connectionName: 'shared_sharepointonline_2',
      connector: 'shared_sharepointonline',
    },
  ]);
  await page.getByRole('button', { name: '再読み込み', exact: true }).click();

  const partialDonorsCard = step(page, 1).locator('.handoff-donors');
  await expect(partialDonorsCard).toBeVisible();
  // The flow list is cached by now. A closed picker must not render it.
  await expect(page.locator('.donor-picker-item')).toHaveCount(0);
  await expect(partialDonorsCard).not.toContainText('stale_in_def_teams');
  await expect(partialDonorsCard.locator('.handoff-donor-missing')).toHaveCount(1);
  await expect(partialDonorsCard.locator('.handoff-donor-missing')).toContainText(
    'このフローに shared_teams の接続参照がありません。先に Power Automate Designer で接続を追加してから再読み込みしてください。',
  );
  const spSelect = partialDonorsCard.getByRole('combobox', {
    name: '010_Get_Items に使う接続参照',
    exact: true,
  });
  await expect(spSelect).toHaveValue('');

  const partialRequestBox = step(page, 1).getByRole('textbox', {
    name: '変更したい内容を入力',
    exact: true,
  });
  const partialCopyButton = step(page, 2).getByRole('button', {
    name: 'コピーしてチャットを開く',
    exact: true,
  });
  const draftRequest = '承認結果を SharePoint 一覧から取得し Teams カードで通知してください';
  await partialRequestBox.fill(draftRequest);
  await expect(partialCopyButton).toBeDisabled();

  const attachedAxe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(attachedAxe.violations).toEqual([]);
  await page.screenshot({
    path: 'test-results/donor-handoff-attached-ja.png',
    fullPage: true,
    animations: 'disabled',
  });

  f.setConnectionReferences([
    {
      connectionName: 'shared_sharepointonline_1',
      connector: 'shared_sharepointonline',
    },
    {
      connectionName: 'shared_sharepointonline_2',
      connector: 'shared_sharepointonline',
    },
    {
      connectionName: 'shared_teams_approvals',
      connector: 'shared_teams',
    },
  ]);

  await page.getByRole('button', { name: '再読み込み', exact: true }).click();
  await expect(
    step(page, 1).getByRole('textbox', { name: '変更したい内容を入力', exact: true }),
  ).toHaveValue(draftRequest);
  const reloadedDonors = step(page, 1).locator('.handoff-donors');
  await expect(reloadedDonors).toBeVisible();
  await expect(reloadedDonors.locator('.handoff-donor-missing')).toHaveCount(0);
  await expect(reloadedDonors.locator('.handoff-donor-bound')).toHaveText('shared_teams_approvals');

  const reloadedCopy = step(page, 2).getByRole('button', {
    name: 'コピーしてチャットを開く',
    exact: true,
  });
  await expect(reloadedCopy).toBeDisabled();

  const reloadedSelect = reloadedDonors.getByRole('combobox', {
    name: '010_Get_Items に使う接続参照',
    exact: true,
  });
  await reloadedSelect.selectOption('shared_sharepointonline_2');
  await expect(reloadedCopy).toBeEnabled();

  await page.evaluate(() => {
    window.testEditor.failCopy = true;
  });
  await reloadedCopy.click();
  const manualPromptBox = step(page, 2).getByRole('textbox', {
    name: 'プロンプト全文',
    exact: true,
  });
  await expect(manualPromptBox).toBeVisible();
  expect(await manualPromptBox.inputValue()).toContain(
    '"connectionName": "shared_sharepointonline_2"',
  );

  await reloadedSelect.selectOption('shared_sharepointonline_1');
  await expect(manualPromptBox).toHaveCount(0);
  await expect(
    step(page, 1).getByRole('textbox', { name: '変更したい内容を入力', exact: true }),
  ).toHaveValue(draftRequest);

  await reloadedCopy.click();
  await expect(manualPromptBox).toBeVisible();
  expect(await manualPromptBox.inputValue()).toContain(
    '"connectionName": "shared_sharepointonline_1"',
  );
  await reloadedDonors
    .getByRole('button', { name: '010_Get_Items の添付を解除', exact: true })
    .click();
  await expect(manualPromptBox).toHaveCount(0);

  await step(page, 1).getByRole('button', { name: '参照アクションを添付…', exact: true }).click();
  const reattachPicker = page.getByRole('dialog', { name: '参照アクションを添付' });
  await reattachPicker.getByRole('button', { name: 'ローカル JSON', exact: true }).click();
  await reattachPicker.locator('input[type="file"]').setInputFiles({
    name: 'sharepoint-template.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(localDonorFlow, null, 2)),
  });
  await reattachPicker.getByRole('button', { name: /010_Get_Items/ }).click();
  await reattachPicker.getByRole('button', { name: '完了', exact: true }).click();
  await expect(reattachPicker).toBeHidden();

  await reloadedDonors
    .getByRole('combobox', { name: '010_Get_Items に使う接続参照', exact: true })
    .selectOption('shared_sharepointonline_2');
  await page.evaluate(() => {
    window.testEditor.failCopy = false;
  });
  await expect(reloadedCopy).toBeEnabled();
  await reloadedCopy.click();

  const donorPrompt = await page.evaluate(() => window.testEditor.prompt);
  expect(donorPrompt).toContain('REFERENCE_ACTION_SHAPES');
  expect(donorPrompt).toContain('"operationId": "PostCardToConversation"');
  expect(donorPrompt).toContain('"connectionName": "shared_teams_approvals"');
  expect(donorPrompt).toContain('"operationId": "GetItems"');
  expect(donorPrompt).toContain('"connectionName": "shared_sharepointonline_2"');
  expect(donorPrompt).toContain('"__DONOR_1__"');
  expect(donorPrompt).toContain('"__DONOR_6__"');
  expect(donorPrompt).toContain('"$top": 50');
  expect(donorPrompt).toContain('"alert": true');
  expect(donorPrompt).not.toContain('ConfidentialHR');
  expect(donorPrompt).not.toContain('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  expect(donorPrompt).not.toContain('shared_sharepointonline_other_tenant');

  const placeholderReply = JSON.stringify({
    baseSha256: donorHash,
    summary: 'Add Teams card notification',
    messageMarkdown: 'Added `020_Notify_Teams`.',
    patch: [
      {
        op: 'add',
        path: '/actions/020_Notify_Teams',
        value: {
          type: 'OpenApiConnection',
          inputs: {
            host: {
              apiId: '/providers/Microsoft.PowerApps/apis/shared_teams',
              operationId: 'PostCardToConversation',
              connectionName: 'shared_teams_approvals',
            },
            parameters: {
              poster: 'Flow bot',
              location: 'Chat with Flow bot',
              'body/recipient': 'approvers@example.test',
              'body/messageBody': '__DONOR_1__',
              alert: true,
            },
          },
          runAfter: { Before: ['Succeeded'] },
        },
      },
    ],
  });
  await page.evaluate((value) => {
    window.testEditor.prompt = value;
  }, placeholderReply);
  await step(page, 3).getByRole('button', { name: '回答を貼り付けて確認', exact: true }).click();

  const reviewDialog = page.locator('dialog.patch-review');
  await expect(reviewDialog).toBeHidden();
  const handoffError = step(page, 3).locator('.handoff-error');
  await expect(handoffError).toBeVisible();
  await expect(handoffError).toContainText(
    '参照アクションの仮置き値（__DONOR_）が回答に残っています。修正用プロンプトをコピーして実際の値または式に置き換えてもらってください。',
  );
  await expect(handoffError.locator('code')).toHaveText(
    '/actions/020_Notify_Teams/inputs/parameters/body~1messageBody',
  );

  const retryButton = step(page, 3).getByRole('button', {
    name: '修正用プロンプトをコピー',
    exact: true,
  });
  await expect(retryButton).toBeEnabled();
  await reloadedDonors
    .getByRole('button', { name: '010_Get_Items の添付を解除', exact: true })
    .click();
  await step(page, 1).getByRole('button', { name: '参照アクションを添付…', exact: true }).click();
  const repairPicker = page.getByRole('dialog', { name: '参照アクションを添付' });
  await repairPicker.getByRole('button', { name: 'Approval Template' }).click();
  await repairPicker.getByRole('button', { name: /010_Start_Approval/ }).click();
  await repairPicker.getByRole('button', { name: '完了', exact: true }).click();
  await expect(repairPicker).toBeHidden();
  await expect(retryButton).toBeDisabled();
  await reloadedDonors
    .getByRole('button', { name: '010_Start_Approval の添付を解除', exact: true })
    .click();
  await expect(retryButton).toBeEnabled();

  const questionReply = JSON.stringify({
    baseSha256: donorHash,
    summary: 'Need channel details',
    messageMarkdown: 'NEEDS_INFORMATION: 通知先チャネル名を教えてください。',
    patch: [],
  });
  await page.evaluate((value) => {
    window.testEditor.prompt = value;
  }, questionReply);
  await step(page, 3).getByRole('button', { name: '回答を貼り付けて確認', exact: true }).click();
  const copyReplyButton = step(page, 3).getByRole('button', {
    name: '回答をコピー',
    exact: true,
  });
  await expect(copyReplyButton).toBeEnabled();
  await step(page, 1).getByRole('button', { name: '参照アクションを添付…', exact: true }).click();
  const questionPicker = page.getByRole('dialog', { name: '参照アクションを添付' });
  await questionPicker.getByRole('button', { name: 'Approval Template' }).click();
  await questionPicker.getByRole('button', { name: /010_Start_Approval/ }).click();
  await questionPicker.getByRole('button', { name: '完了', exact: true }).click();
  await expect(questionPicker).toBeHidden();
  await expect(copyReplyButton).toBeDisabled();
  await reloadedDonors
    .getByRole('button', { name: '010_Start_Approval の添付を解除', exact: true })
    .click();
  await expect(copyReplyButton).toBeEnabled();

  const cleanReply = JSON.stringify({
    baseSha256: donorHash,
    summary: 'Add SharePoint GetItems and Teams card notification',
    messageMarkdown: 'Added `010_Get_ApprovalItems` and `020_Notify_Teams`.',
    patch: [
      {
        op: 'add',
        path: '/actions/010_Get_ApprovalItems',
        value: {
          type: 'OpenApiConnection',
          inputs: {
            host: {
              apiId: '/providers/Microsoft.PowerApps/apis/shared_sharepointonline',
              operationId: 'GetItems',
              connectionName: 'shared_sharepointonline_2',
            },
            parameters: {
              dataset: 'https://contoso.sharepoint.com/sites/Operations',
              table: '12121212-3434-5656-7878-909090909090',
              $top: 50,
            },
          },
          runAfter: { Before: ['Succeeded'] },
        },
      },
      {
        op: 'add',
        path: '/actions/020_Notify_Teams',
        value: {
          type: 'OpenApiConnection',
          inputs: {
            host: {
              apiId: '/providers/Microsoft.PowerApps/apis/shared_teams',
              operationId: 'PostCardToConversation',
              connectionName: 'shared_teams_approvals',
            },
            parameters: {
              poster: 'Flow bot',
              location: 'Chat with Flow bot',
              'body/recipient': 'approvers@example.test',
              'body/messageBody': "@string(outputs('010_Get_ApprovalItems')?['body/value'])",
              alert: true,
            },
          },
          runAfter: { '010_Get_ApprovalItems': ['Succeeded'] },
        },
      },
    ],
  });
  await page.evaluate((value) => {
    window.testEditor.prompt = value;
  }, cleanReply);
  await step(page, 3).getByRole('button', { name: '回答を貼り付けて確認', exact: true }).click();
  await expect(reviewDialog).toBeVisible();
  await reviewDialog.getByRole('button', { name: 'キャンセル', exact: true }).click();
  await expect(reviewDialog).toBeHidden();

  expect(f.writes).toEqual([]);
  expect(f.external).toEqual([]);
});
