import { Button, Tooltip } from '@fluentui/react-components';
import { useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router-dom';
import { CHAT_PRESETS, customChatUrl } from '../../../contracts/ai-chat.js';
import type { Account } from '../../../contracts/browsing.js';
import type { SourceSpan } from '../../../core/analysis.js';
import type { AttachedDonor } from '../../../core/prompt.js';
import { ApiFailure, api } from '../../api/client.js';
import { useLifetime } from '../../api/lifetime.js';
import { Icon } from '../../Icons.js';
import { useLeaveGuard, useProtectEdits } from '../../LeaveGuard.js';
import { flowPortalUrl } from '../../portal.js';
import { useShellLock, useShellPage } from '../../Shell.js';
import { StateLamp } from '../../StateLamp.js';
import { ErrorNotice } from '../account/index.js';
import { AiHandoff } from './AiHandoff.js';
import { AppliedPatchNavigation } from './AppliedPatchNavigation.js';
import { Assistance } from './Assistance.js';
import { EditorController } from './controller.js';
import { EditorSettings } from './EditorSettings.js';
import { EditorTool } from './EditorTool.js';
import { Graph } from './Graph.js';
import { downloadTextFile, JsonExport } from './JsonExport.js';
import { LocalImport } from './LocalImport.js';
import { PatchReview } from './PatchReview.js';
import { readChat, readDisplay, saveDisplay } from './preferences.js';
import { Recurrence } from './Recurrence.js';
import type { monaco } from './runtime.js';
import { UploadSection } from './UploadSection.js';

type DiffEditorOptionsWithInline = monaco.editor.IDiffEditorOptions & {
  hideOriginalLineNumbers?: boolean;
};

export function Editor({ account }: { account: Account }) {
  const { environmentId = '', flowId = '' } = useParams();
  const { t, i18n } = useTranslation();
  const guard = useLeaveGuard();
  const connected = useLifetime() === 'running';
  const queryClient = useQueryClient();
  const container = useRef<HTMLDivElement>(null);
  const view = useRef<monaco.editor.IStandaloneDiffEditor | null>(null);
  const sideBySideView = useRef(false);
  const [controller, setController] = useState<EditorController | null>(null);
  const [, render] = useReducer((n) => n + 1, 0);
  const [failure, setFailure] = useState<unknown>(null);
  const [reload, setReload] = useState(0);
  const [display, setDisplay] = useState(readDisplay);
  const [chat, setChat] = useState(readChat);
  const [wideView, setWideView] = useState(() => window.matchMedia('(min-width: 900px)').matches);
  const [environment, setEnvironment] = useState<
    { name: string; type: string; url: string } | undefined
  >();
  const findRequest = useRef(0);
  const reloadDraft = useRef<{
    key: string;
    request: string;
    donors: readonly AttachedDonor[];
  } | null>(null);
  const owner = `${account.tenantId}:${account.name.toLowerCase()}`;
  const routeKey = `${owner}/${environmentId}/${flowId}`;
  useEffect(() => {
    const query = window.matchMedia('(min-width: 900px)');
    const updateWidth = () => setWideView(query.matches);
    query.addEventListener('change', updateWidth);
    updateWidth();
    return () => query.removeEventListener('change', updateWidth);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload deliberately opens a fresh server snapshot and Monaco session.
  useEffect(() => {
    let alive = true;
    let instance: EditorController | null = null;
    let dispose = () => {};
    const currentKey = `${owner}/${environmentId}/${flowId}`;
    if (reloadDraft.current && reloadDraft.current.key !== currentKey) {
      reloadDraft.current = null;
    }
    const abort = new AbortController();
    setFailure(null);
    setController(null);
    setEnvironment(undefined);
    sideBySideView.current = false;
    void Promise.all([
      queryClient
        .ensureQueryData({
          queryKey: ['environments', owner],
          queryFn: ({ signal }) => api.environments(owner, signal),
        })
        .then((inventory) => {
          if (alive)
            setEnvironment(inventory.environments.find((item) => item.id === environmentId));
          return api.document(owner, environmentId, flowId, abort.signal);
        }),
      import('./runtime.js'),
    ])
      .then(([document, { monaco, bindDiagnostics, TabFocus }]) => {
        if (!alive || !container.current) return;
        const original = monaco.editor.createModel(
          document.text,
          'json',
          monaco.Uri.parse(`inmemory://flowslate/${document.sessionId}/original.json`),
        );
        const modified = monaco.editor.createModel(
          document.pendingText ?? document.text,
          'json',
          monaco.Uri.parse(`inmemory://flowslate/${document.sessionId}/modified.json`),
        );
        original.updateOptions({ tabSize: 2, insertSpaces: true });
        modified.updateOptions({ tabSize: 2, insertSpaces: true });
        TabFocus.setTabFocusMode(true);
        const initialOptions: monaco.editor.IStandaloneDiffEditorConstructionOptions & {
          hideOriginalLineNumbers?: boolean;
        } = {
          theme: 'flowslate',
          renderSideBySide: false,
          hideOriginalLineNumbers: true,
          useInlineViewWhenSpaceIsLimited: false,
          enableSplitViewResizing: false,
          renderMarginRevertIcon: false,
          renderGutterMenu: false,
          renderOverviewRuler: false,
          ignoreTrimWhitespace: true,
          originalEditable: false,
          readOnly: document.capability === 'draft',
          automaticLayout: true,
          minimap: { enabled: true },
          scrollBeyondLastLine: false,
          fontSize: 14,
          accessibilitySupport: 'on',
        };
        const editor = monaco.editor.createDiffEditor(container.current, initialOptions);
        editor.setModel({ original, modified });
        editor.getOriginalEditor().updateOptions({
          readOnly: true,
          lineNumbers: 'off',
          minimap: { enabled: false },
          overviewRulerLanes: 0,
        });
        editor.getModifiedEditor().updateOptions({ mouseWheelZoom: true });
        view.current = editor;
        instance = new EditorController(
          document,
          original,
          modified,
          {
            hash: async (text) =>
              Array.from(
                new Uint8Array(
                  await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
                ),
                (n) => n.toString(16).padStart(2, '0'),
              ).join(''),
            copy: (text) => navigator.clipboard.writeText(text),
            paste: () => navigator.clipboard.readText(),
            open: (url) => {
              window.open(url, '_blank', 'noopener,noreferrer');
            },
            download: (filename, text) => downloadTextFile(filename, text),
            upload: (id, text) => api.upload(owner, id, text),
            reconcile: (id, text, acknowledgeUnchanged) =>
              api.reconcile(owner, id, text, acknowledgeUnchanged),
            reloadLive: () =>
              api.document(owner, environmentId, flowId, AbortSignal.timeout(15000)),
          },
          render,
        );
        const draft = reloadDraft.current;
        reloadDraft.current = null;
        if (
          draft?.key === currentKey &&
          document.capability !== 'draft' &&
          document.pendingText === null
        ) {
          instance.restoreComposeDraft(draft.request, draft.donors);
        }
        const stopDiagnostics = bindDiagnostics(editor.getModifiedEditor(), instance);
        const zoomListener = editor.getModifiedEditor().onDidChangeConfiguration((event) => {
          if (
            !event.hasChanged(monaco.editor.EditorOption.fontSize) ||
            monaco.editor.EditorZoom.getZoomLevel() === 0
          )
            return;
          const actual = editor.getModifiedEditor().getOption(monaco.editor.EditorOption.fontSize);
          const nextSize = Math.max(10, Math.min(24, Math.round(actual)));
          monaco.editor.EditorZoom.setZoomLevel(0);
          setDisplay((current) =>
            current.value.fontSize === nextSize
              ? current
              : saveDisplay({ ...current.value, fontSize: nextSize }),
          );
        });
        dispose = () => {
          zoomListener.dispose();
          stopDiagnostics();
          instance?.dispose();
          // Detach the diff menu before its debounced actions can read a disposed context.
          editor.updateOptions({ renderGutterMenu: false });
          editor.dispose();
          original.dispose();
          modified.dispose();
          view.current = null;
        };
        setController(instance);
      })
      .catch((error: unknown) => {
        if (alive) setFailure(error);
      });
    return () => {
      alive = false;
      findRequest.current += 1;
      abort.abort();
      dispose();
    };
  }, [owner, environmentId, flowId, reload, queryClient]);
  useLayoutEffect(
    () =>
      controller
        ? guard.register(() => {
            if (controller.writing) return 'writing';
            if (controller.uncertain) return 'uncertain';
            return controller.hasTextChanges ? 'dirty' : null;
          })
        : undefined,
    [controller, guard],
  );
  useProtectEdits(
    Boolean(
      controller && (controller.hasTextChanges || controller.uncertain || controller.writing),
    ),
  );
  const readOnly = controller?.document.capability === 'draft' || controller?.writing === true;
  const showMinimap =
    display.value.minimapEnabled && wideView && (controller?.modified.getLineCount() ?? 0) >= 60;
  const applyViewOptions = useCallback(
    (sideBySide = false) => {
      const editor = view.current;
      if (!controller || !editor) return;
      if (sideBySide) sideBySideView.current = true;
      const split = sideBySideView.current;
      const options: DiffEditorOptionsWithInline = {
        ...(split ? { renderSideBySide: true } : {}),
        hideOriginalLineNumbers: !split,
        renderMarginRevertIcon: false,
        renderGutterMenu: false,
        renderOverviewRuler: false,
        readOnly,
        fontSize: display.value.fontSize,
        diffWordWrap: display.value.wordWrap,
        lineNumbers: display.value.lineNumbers,
        stickyScroll: { enabled: display.value.stickyScrollEnabled },
        renderWhitespace: display.value.renderWhitespace,
      };
      editor.updateOptions(options);
      // The diff editor overrides folding and minimap on its child editors.
      editor.getModifiedEditor().updateOptions({
        ariaLabel: t('editor.modified'),
        folding: display.value.foldingEnabled,
        minimap: { enabled: showMinimap },
        mouseWheelZoom: true,
      });
      editor.getOriginalEditor().updateOptions({
        ariaLabel: t('editor.original'),
        lineNumbers: split ? display.value.lineNumbers : 'off',
        folding: display.value.foldingEnabled,
        minimap: { enabled: false },
        overviewRulerLanes: 0,
      });
    },
    [controller, display.value, readOnly, showMinimap, t],
  );
  useEffect(() => applyViewOptions(), [applyViewOptions]);
  useShellLock(controller?.writing === true);
  const find = useCallback(
    (value: string, next: boolean) => {
      const editor = view.current?.getModifiedEditor();
      if (!editor || !controller) return;
      const request = ++findRequest.current;
      const focused = document.activeElement;
      const action = next
        ? editor.getAction('editor.action.nextMatchFindAction')
        : editor.getAction('editor.actions.findWithArgs');
      if (!value) {
        editor.trigger('header', 'closeFindWidget', null);
        if (focused instanceof HTMLInputElement && focused.closest('.header-search'))
          focused.focus();
        return;
      }
      void action
        ?.run(
          next
            ? undefined
            : {
                searchString: value,
                isRegex: false,
                matchWholeWord: false,
                isCaseSensitive: false,
              },
        )
        .finally(() => {
          if (request !== findRequest.current || view.current?.getModifiedEditor() !== editor)
            return;
          if (focused instanceof HTMLInputElement && focused.closest('.header-search'))
            focused.focus();
        });
    },
    [controller],
  );
  useShellPage(
    useMemo(
      () => ({
        environment,
        find: controller ? find : undefined,
      }),
      [environment, controller, find],
    ),
  );
  const revealSource = useCallback(
    (side: 'before' | 'after', span: SourceSpan, focus = true) => {
      if (!controller) return;
      if (side === 'before') applyViewOptions(true);
      const model = side === 'before' ? controller.original : controller.modified;
      const editor =
        side === 'before' ? view.current?.getOriginalEditor() : view.current?.getModifiedEditor();
      const start = model.getPositionAt(span.start);
      const end = model.getPositionAt(span.end);
      editor?.setSelection({
        startLineNumber: start.lineNumber,
        startColumn: start.column,
        endLineNumber: end.lineNumber,
        endColumn: end.column,
      });
      editor?.revealPositionInCenter(start);
      if (focus) editor?.focus();
    },
    [applyViewOptions, controller],
  );
  const chatPreset = CHAT_PRESETS.find((item) => item.id === chat.id);
  const chatUrl = chat.id === 'custom' ? customChatUrl(chat.custom) : (chatPreset?.url ?? null);
  const rebaseWithAi = () => {
    if (!controller) return;
    void controller.rebaseWithAi({
      language: i18n.language,
      url: chatUrl,
      delivery: chat.delivery,
      describeIssue: (issue) => t(`assist.${issue.code}`, { subject: issue.subject }),
    });
  };
  const exportButton = <JsonExport key={`export-${controller?.viewId}`} controller={controller} />;
  const reloadButton = connected && (
    <EditorTool
      glyph="refresh"
      label={t('editor.reload')}
      showLabel={Boolean(controller?.needsReload)}
      disabled={controller?.busy || controller?.uploadState === 'unknown'}
      onClick={() => {
        void (async () => {
          if (!controller?.hasTextChanges) {
            reloadDraft.current =
              controller && (controller.request.trim() || controller.rawDonors.length > 0)
                ? {
                    key: routeKey,
                    request: controller.request,
                    donors: controller.rawDonors.map((d) => ({ ...d })),
                  }
                : null;
            setReload((n) => n + 1);
            return;
          }
          if (await guard.confirm()) {
            reloadDraft.current = null;
            setReload((n) => n + 1);
          }
        })();
      }}
    />
  );
  const state = controller?.document.state;
  const updated = controller?.document.modifiedOn;
  const modified = useMemo(() => {
    if (!updated) return null;
    const date = new Date(updated);
    if (!Number.isFinite(date.getTime())) return null;
    return date.toLocaleString(i18n.language, {
      calendar: 'gregory',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  }, [updated, i18n.language]);
  if (failure) {
    return (
      <main className="editor-page editor-load-failure">
        <Icon name="warning" />
        {failure instanceof ApiFailure && failure.code === 'MICROSOFT_UNAVAILABLE' ? (
          <p role="alert">{t('editor.loadUnavailable')}</p>
        ) : (
          <ErrorNotice error={failure} />
        )}
        <Button
          appearance="primary"
          icon={<Icon name="refresh" />}
          disabled={!connected}
          onClick={() => {
            setFailure(null);
            setReload((n) => n + 1);
          }}
        >
          {t('account.retry')}
        </Button>
      </main>
    );
  }
  const portalUrl = flowPortalUrl(environmentId, flowId, {
    shared: controller?.document.shared,
  });
  const uploadSection = controller && (
    <UploadSection
      key={`upload-${controller.viewId}`}
      environmentName={environment?.name || environmentId}
      portalUrl={portalUrl}
      controller={controller}
      connected={connected}
      delivery={chat.delivery}
      onCompareEdits={() => {
        applyViewOptions(true);
        view.current?.getModifiedEditor().focus();
      }}
      onRebaseWithAi={rebaseWithAi}
      recoveryActions={
        <>
          {exportButton}
          {reloadButton}
        </>
      }
    />
  );
  return (
    <main className="editor-page">
      <div className="editor-toolbar">
        <div className="editor-identity">
          <h1 className="editor-title" title={controller?.document.name}>
            {controller ? (
              controller.document.name || t('editor.title')
            ) : (
              <>
                <span className="visually-hidden">{t('editor.title')}</span>
                <span className="editor-title-skeleton skeleton" aria-hidden="true" />
              </>
            )}
          </h1>
          {controller ? (
            state && (
              <StateLamp
                state={state}
                label={t(
                  state === 'inactive' && controller.document.provider !== 'flowrp'
                    ? 'browse.suspended'
                    : `browse.${state}`,
                )}
              />
            )
          ) : (
            <span className="editor-lamp-skeleton skeleton" aria-hidden="true" />
          )}
          {modified && (
            <time dateTime={updated} title={`${t('browse.modified')} · ${modified}`}>
              <Icon name="clock" />
              <span className="visually-hidden">
                {t('browse.modified')} {modified}
              </span>
              <span aria-hidden="true" className="editor-updated">
                {modified}
              </span>
            </time>
          )}
          {controller && (
            <Tooltip
              content={t('browse.openPortal')}
              appearance="inverted"
              relationship="description"
              positioning="below"
            >
              <a
                className="editor-portal-link"
                href={portalUrl}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={t('browse.openPortalFor', {
                  name: controller.document.name || t('editor.title'),
                })}
              >
                <Icon name="openExternal" />
              </a>
            </Tooltip>
          )}
        </div>
        <LocalImport
          key={`import-${controller?.viewId}`}
          controller={controller}
          owner={owner}
          environmentId={environmentId}
          environmentUrl={environment?.url}
          flowId={flowId}
          connected={connected}
        />
        {!controller?.needsReload && exportButton}
        <div className="editor-history-tools">
          <EditorTool
            glyph="undo"
            label={t('editor.undo')}
            disabled={!controller || controller.busy || !controller.canUndo}
            onClick={() => {
              void controller?.modified.undo();
            }}
          />
          <EditorTool
            glyph="redo"
            label={t('editor.redo')}
            disabled={!controller || controller.busy || !controller.canRedo}
            onClick={() => {
              void controller?.modified.redo();
            }}
          />
        </div>
        {!controller?.needsReload && reloadButton}
        {controller && (
          <div className="editor-analysis-tools" key={controller.viewId}>
            <Assistance controller={controller} reveal={(span) => revealSource('after', span)} />
            <Recurrence controller={controller} reveal={(span) => revealSource('after', span)} />
            <Graph controller={controller} reveal={revealSource} />
          </div>
        )}
        <EditorSettings
          value={display.value}
          saved={display.saved}
          disabled={!controller}
          onChange={(value) => setDisplay(saveDisplay(value))}
        />
      </div>
      {!controller && (
        <p role="status" className="visually-hidden">
          {t('browse.loading')}
        </p>
      )}
      <div className="editor-layout">
        <div className="editor-document">
          {controller?.requiresBaseConfirmation && (
            <div className="editor-live-diff" role="status">
              <p className="editor-live-diff-message">
                <Icon name="branch" />
                <span>
                  {t(
                    controller.document.capability === 'writable'
                      ? 'editor.liveDiffNotice'
                      : 'editor.liveDiffReadOnlyNotice',
                  )}
                </span>
              </p>
              <div className="editor-live-diff-actions">
                <Button
                  size="small"
                  appearance="secondary"
                  icon={<Icon name="compare" />}
                  onClick={() => {
                    applyViewOptions(true);
                    view.current?.getModifiedEditor().focus();
                  }}
                >
                  {t('editor.compareLive')}
                </Button>
                {controller.document.capability !== 'draft' && connected && (
                  <Button
                    size="small"
                    appearance="secondary"
                    icon={<Icon name="branch" />}
                    disabled={
                      controller.busy || !controller.valid || controller.uploadState === 'unknown'
                    }
                    onClick={rebaseWithAi}
                  >
                    {t('save.rebaseAi')}
                  </Button>
                )}
                {controller.document.capability === 'writable' && !controller.needsReload && (
                  <Button
                    size="small"
                    appearance="subtle"
                    icon={<Icon name="check" />}
                    disabled={controller.busy || controller.writing || controller.uncertain}
                    onClick={() => controller.adoptLiveBase()}
                  >
                    {t('editor.adoptLiveBase')}
                  </Button>
                )}
              </div>
            </div>
          )}
          {controller && controller.appliedLocations.length > 0 && (
            <AppliedPatchNavigation
              key={controller.modified.getVersionId()}
              controller={controller}
              reveal={revealSource}
            />
          )}
          <div className="monaco-host" ref={container} />
          {!controller && <EditorCodeSkeleton />}
        </div>
        {controller ? (
          <aside className="editor-workflow" aria-label={t('editor.workflow')}>
            {controller.document.capability !== 'writable' && (
              <p className="notice">{t(`editor.${controller.document.capability}`)}</p>
            )}
            {!controller.valid && <p role="alert">{t('error.PATCH_RESULT_INVALID')}</p>}
            {controller.document.capability !== 'draft' && (
              <AiHandoff
                key={controller.viewId}
                controller={controller}
                owner={owner}
                environmentId={environmentId}
                flowId={flowId}
                connected={connected}
                chat={chat}
                onChatChange={setChat}
              />
            )}
            <PatchReview
              changes={controller.review?.changes ?? null}
              context={controller.review?.context}
              summary={controller.review?.summary}
              messageMarkdown={controller.review?.messageMarkdown}
              onApply={() => void controller.confirmPatch()}
              onCancel={() => controller.cancelPatch()}
            />
            {uploadSection}
          </aside>
        ) : (
          <EditorWorkflowSkeleton />
        )}
      </div>
    </main>
  );
}

const CODE_SKELETON_LINES: readonly { id: string; indent: number; widths: readonly number[] }[] = [
  { id: 'open', indent: 0, widths: [8] },
  { id: 'schema', indent: 16, widths: [18, 42] },
  { id: 'version', indent: 16, widths: [24, 14] },
  { id: 'triggers', indent: 16, widths: [16] },
  { id: 'recurrence', indent: 32, widths: [22, 26] },
  { id: 'interval', indent: 48, widths: [14, 30] },
  { id: 'triggerEnd', indent: 32, widths: [18] },
  { id: 'actions', indent: 16, widths: [14] },
  { id: 'compose', indent: 32, widths: [26, 20] },
  { id: 'inputs', indent: 48, widths: [16, 36] },
  { id: 'actionEnd', indent: 32, widths: [10] },
  { id: 'close', indent: 0, widths: [8] },
];

function EditorCodeSkeleton() {
  return (
    <div className="editor-code-skeleton" aria-hidden="true">
      <div className="editor-code-gutter">
        {CODE_SKELETON_LINES.map((line) => (
          <span key={line.id} className="skeleton" />
        ))}
      </div>
      <div className="editor-code-lines">
        {CODE_SKELETON_LINES.map((line) => (
          <div
            key={line.id}
            className="editor-code-line"
            style={{ paddingInlineStart: line.indent }}
          >
            {line.widths.map((width) => (
              <span
                key={`${line.id}-${width}`}
                className="skeleton"
                style={{ width: `${width}%` }}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

function EditorWorkflowSkeleton() {
  return (
    <aside className="editor-workflow editor-workflow-skeleton" aria-hidden="true">
      <section className="workflow-step">
        <div className="step-heading">
          <h2>
            <span className="step-number skeleton" />
            <span className="workflow-skeleton-title skeleton" />
          </h2>
        </div>
        <span className="workflow-skeleton-box skeleton" />
      </section>
      <section className="workflow-step">
        <div className="step-heading">
          <h2>
            <span className="step-number skeleton" />
            <span className="workflow-skeleton-title skeleton" />
          </h2>
        </div>
        <span className="workflow-skeleton-button skeleton" />
      </section>
    </aside>
  );
}
