import { Button, Spinner } from '@fluentui/react-components';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Flow } from '../../../contracts/browsing.js';
import type { BackupEntry } from '../../../contracts/editor.js';
import { HTTP_LIMITS } from '../../../contracts/protocol.js';
import { readDefinition, readImportedDefinition } from '../../../core/definition.js';
import {
  type DonorActionCandidate,
  extractDonorActions,
  MAX_DONOR_ACTIONS,
} from '../../../core/prompt.js';
import { ApiFailure, api } from '../../api/client.js';
import { Icon } from '../../Icons.js';
import type { EditorController } from './controller.js';
import { EditorTool } from './EditorTool.js';
import { formatBackupDate, formatByteSize } from './LocalImport.js';

type ActionRow = Omit<DonorActionCandidate, 'parameters'> & {
  parameters?: Record<string, unknown> | undefined;
};

type ActionListView = {
  origin: 'flows' | 'local';
  sourceLabel: string;
  keyPrefix: string;
  actions: readonly ActionRow[];
};

export function DonorPicker({
  controller,
  owner,
  environmentId,
  flowId,
  connected,
}: {
  controller: EditorController;
  owner: string;
  environmentId: string;
  flowId: string;
  connected: boolean;
}) {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const backupsAbortRef = useRef<AbortController | null>(null);
  const detailAbortRef = useRef<AbortController | null>(null);
  const sessionRef = useRef(0);
  const detailRequestRef = useRef(0);

  const [isOpen, setIsOpen] = useState(false);
  const [source, setSource] = useState<'flows' | 'local'>(connected ? 'flows' : 'local');
  const [selectedEnvId, setSelectedEnvId] = useState(environmentId);
  const [search, setSearch] = useState('');
  const [loadingDetail, setLoadingDetail] = useState<{
    kind: 'flow' | 'backup' | 'file';
    id: string;
  } | null>(null);
  const [backups, setBackups] = useState<BackupEntry[]>([]);
  const [loadingBackups, setLoadingBackups] = useState(false);
  const [backupsError, setBackupsError] = useState<string | null>(null);
  const [actionView, setActionView] = useState<ActionListView | null>(null);
  const [error, setError] = useState<string | null>(null);

  function cancelDetailRequest() {
    detailRequestRef.current += 1;
    detailAbortRef.current?.abort();
    detailAbortRef.current = null;
    setLoadingDetail(null);
  }

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const closeBackdrop = (event: MouseEvent) => {
      if (event.target !== element || event.detail === 0) return;
      const rect = element.getBoundingClientRect();
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      )
        element.close();
    };
    element.addEventListener('click', closeBackdrop);
    return () => {
      element.removeEventListener('click', closeBackdrop);
      backupsAbortRef.current?.abort();
      detailAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (connected) return;
    backupsAbortRef.current?.abort();
    backupsAbortRef.current = null;
    setLoadingBackups(false);
    setBackups([]);
    setBackupsError(null);
    setLoadingDetail((current) => {
      if (current && current.kind !== 'file') {
        detailRequestRef.current += 1;
        detailAbortRef.current?.abort();
        detailAbortRef.current = null;
        return null;
      }
      return current;
    });
  }, [connected]);

  const limitMiB = HTTP_LIMITS.definitionBytes / 1048576;
  const detailBusy = loadingDetail !== null;
  const activeSource = connected ? source : 'local';
  const currentActionView = !connected && actionView?.origin === 'flows' ? null : actionView;
  const cachedEnvironments =
    queryClient.getQueryData<{ environments: { id: string; name: string }[] }>([
      'environments',
      owner,
    ])?.environments ?? [];

  const flowsQuery = useQuery({
    queryKey: ['flows', owner, selectedEnvId],
    queryFn: ({ signal }) => api.flows(selectedEnvId, owner, signal),
    enabled: isOpen && connected && activeSource === 'flows' && Boolean(selectedEnvId),
  });
  const flows = flowsQuery.data?.flows ?? [];
  const loadingFlows = flowsQuery.isLoading;

  function open() {
    if (controller.busy || controller.document.capability === 'draft') return;
    sessionRef.current += 1;
    const currentSession = sessionRef.current;
    returnFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    backupsAbortRef.current?.abort();
    cancelDetailRequest();
    setError(null);
    setBackupsError(null);
    setActionView(null);
    setSearch('');
    setSelectedEnvId(environmentId);
    setSource(connected ? 'flows' : 'local');
    setIsOpen(true);
    if (fileInput.current) fileInput.current.value = '';

    if (connected) {
      const backupsAbort = new AbortController();
      backupsAbortRef.current = backupsAbort;
      setLoadingBackups(true);
      setBackups([]);
      void api
        .backups({ account: owner, environmentId, flowId }, backupsAbort.signal)
        .then((result) => {
          if (sessionRef.current !== currentSession || backupsAbort.signal.aborted) return;
          setBackups(result.backups);
          setLoadingBackups(false);
        })
        .catch((failure: unknown) => {
          if (sessionRef.current !== currentSession || backupsAbort.signal.aborted) return;
          setLoadingBackups(false);
          setBackupsError(
            failure instanceof ApiFailure
              ? t(`error.${failure.code}`, { limitMiB })
              : t('error.EDITOR_FAILED'),
          );
        });
    } else {
      backupsAbortRef.current = null;
      setLoadingBackups(false);
      setBackups([]);
    }
    dialog.current?.showModal();
  }

  async function selectFlow(flow: Flow) {
    if (controller.busy || detailBusy) return;
    const currentSession = sessionRef.current;
    cancelDetailRequest();
    const reqId = detailRequestRef.current;
    const abort = new AbortController();
    detailAbortRef.current = abort;
    setLoadingDetail({ kind: 'flow', id: flow.id });
    setError(null);
    try {
      const result = await api.donorActions(
        { account: owner, environmentId: selectedEnvId, flowId: flow.id },
        abort.signal,
      );
      if (
        detailRequestRef.current !== reqId ||
        sessionRef.current !== currentSession ||
        abort.signal.aborted ||
        !dialog.current?.open
      )
        return;
      detailAbortRef.current = null;
      setLoadingDetail(null);
      setActionView({
        origin: 'flows',
        sourceLabel: flow.name || t('browse.unnamed'),
        keyPrefix: `flow:${selectedEnvId}:${flow.id}`,
        actions: result.actions,
      });
    } catch (failure) {
      if (
        detailRequestRef.current !== reqId ||
        sessionRef.current !== currentSession ||
        abort.signal.aborted ||
        !dialog.current?.open
      )
        return;
      detailAbortRef.current = null;
      setLoadingDetail(null);
      setError(
        failure instanceof ApiFailure
          ? t(`error.${failure.code}`, { limitMiB })
          : t('error.EDITOR_FAILED'),
      );
    }
  }

  async function handleFileChange(file: File | undefined) {
    if (!file || controller.busy) return;
    const currentSession = sessionRef.current;
    cancelDetailRequest();
    const reqId = detailRequestRef.current;
    setError(null);
    if (file.size > HTTP_LIMITS.definitionBytes) {
      setError(t('error.REQUEST_TOO_LARGE', { limitMiB }));
      return;
    }
    setLoadingDetail({ kind: 'file', id: file.name });
    let raw: string;
    try {
      raw = await file.text();
    } catch {
      if (
        detailRequestRef.current === reqId &&
        sessionRef.current === currentSession &&
        dialog.current?.open
      ) {
        setLoadingDetail(null);
        setError(t('error.INVALID_JSON'));
      }
      return;
    }
    if (
      detailRequestRef.current !== reqId ||
      sessionRef.current !== currentSession ||
      !dialog.current?.open
    )
      return;
    setLoadingDetail(null);
    if (new TextEncoder().encode(raw).byteLength > HTTP_LIMITS.definitionBytes) {
      setError(t('error.REQUEST_TOO_LARGE', { limitMiB }));
      return;
    }
    const parsed = readImportedDefinition(raw);
    if (!parsed.ok) {
      setError(t(`error.${parsed.issue}`));
      return;
    }
    setActionView({
      origin: 'local',
      sourceLabel: file.name,
      keyPrefix: `file:${file.name}:${file.size}:${file.lastModified}`,
      actions: extractDonorActions(parsed.definition),
    });
  }

  async function selectBackup(entry: BackupEntry) {
    if (controller.busy || detailBusy) return;
    const currentSession = sessionRef.current;
    cancelDetailRequest();
    const reqId = detailRequestRef.current;
    const abort = new AbortController();
    detailAbortRef.current = abort;
    setLoadingDetail({ kind: 'backup', id: entry.id });
    setError(null);
    try {
      const result = await api.backup(
        { account: owner, environmentId, flowId, backupId: entry.id },
        abort.signal,
      );
      if (
        detailRequestRef.current !== reqId ||
        sessionRef.current !== currentSession ||
        abort.signal.aborted ||
        !dialog.current?.open
      )
        return;
      detailAbortRef.current = null;
      setLoadingDetail(null);
      const parsed = readDefinition(result.text);
      if (!parsed.ok) {
        setError(t(`error.${parsed.issue}`));
        return;
      }
      setActionView({
        origin: 'local',
        sourceLabel: formatBackupDate(entry.savedAt, i18n.language),
        keyPrefix: `backup:${entry.id}`,
        actions: extractDonorActions(parsed.definition),
      });
    } catch (failure) {
      if (
        detailRequestRef.current !== reqId ||
        sessionRef.current !== currentSession ||
        abort.signal.aborted ||
        !dialog.current?.open
      )
        return;
      detailAbortRef.current = null;
      setLoadingDetail(null);
      setError(
        failure instanceof ApiFailure
          ? t(`error.${failure.code}`, { limitMiB })
          : t('error.EDITOR_FAILED'),
      );
    }
  }

  const normalizedSearch = search.trim().toLowerCase();
  const visibleFlows = flows.filter((flow) => {
    if (selectedEnvId === environmentId && flow.id === flowId) return false;
    if (!normalizedSearch) return true;
    return (flow.name || t('browse.unnamed')).toLowerCase().includes(normalizedSearch);
  });
  const flowsError =
    activeSource === 'flows' && flowsQuery.error
      ? flowsQuery.error instanceof ApiFailure
        ? t(`error.${flowsQuery.error.code}`, { limitMiB })
        : t('error.EDITOR_FAILED')
      : null;
  const visibleError = error ?? (activeSource === 'local' ? backupsError : flowsError);

  return (
    <>
      <EditorTool
        glyph="plug"
        label={t('donor.open')}
        aria-haspopup="dialog"
        disabled={controller.busy}
        onClick={(event) => {
          event.currentTarget.focus();
          open();
        }}
      />
      <dialog
        className="editor-import-dialog donor-picker-dialog"
        ref={dialog}
        aria-labelledby={titleId}
        onKeyDownCapture={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing && dialog.current?.open) {
            event.preventDefault();
            event.stopPropagation();
            dialog.current.close();
          }
        }}
        onClose={() => {
          if (!dialog.current?.open) {
            setIsOpen(false);
            sessionRef.current += 1;
            backupsAbortRef.current?.abort();
            backupsAbortRef.current = null;
            cancelDetailRequest();
            setError(null);
            setBackupsError(null);
            setActionView(null);
            const target = returnFocus.current;
            returnFocus.current = null;
            if (target?.isConnected) target.focus();
          }
        }}
      >
        <header className="editor-import-header donor-picker-header">
          <h2 id={titleId}>{t('donor.title')}</h2>
          <span className="donor-picker-count">
            {t('donor.count', { count: controller.rawDonors.length, max: MAX_DONOR_ACTIONS })}
          </span>
          <EditorTool
            glyph="dismiss"
            label={t('settings.close')}
            onClick={() => dialog.current?.close()}
          />
        </header>
        <p className="editor-import-notice">{t('donor.notice')}</p>
        {visibleError && (
          <div className="editor-import-error" role="alert">
            <Icon name="warning" />
            <span>{visibleError}</span>
          </div>
        )}
        {connected && (
          <div className="donor-picker-sources">
            <button
              type="button"
              className="donor-picker-tab"
              aria-pressed={activeSource === 'flows'}
              onClick={() => {
                cancelDetailRequest();
                setSource('flows');
                setActionView(null);
                setError(null);
              }}
            >
              {t('donor.sourceFlows')}
            </button>
            <button
              type="button"
              className="donor-picker-tab"
              aria-pressed={activeSource === 'local'}
              onClick={() => {
                cancelDetailRequest();
                setSource('local');
                setActionView(null);
                setError(null);
              }}
            >
              {t('donor.sourceLocal')}
            </button>
          </div>
        )}
        <div className="donor-picker-body">
          {currentActionView ? (
            <>
              <div className="donor-picker-back-bar">
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<Icon name="back" />}
                  onClick={() => {
                    cancelDetailRequest();
                    setError(null);
                    setActionView(null);
                  }}
                >
                  {t(
                    currentActionView.origin === 'flows'
                      ? 'donor.backToFlows'
                      : 'donor.backToLocal',
                  )}
                </Button>
                <span className="donor-picker-source-name" title={currentActionView.sourceLabel}>
                  {currentActionView.sourceLabel}
                </span>
              </div>
              {currentActionView.actions.length === 0 ? (
                <p className="donor-picker-empty">{t('donor.emptyActions')}</p>
              ) : (
                <ul className="donor-picker-list">
                  {currentActionView.actions.map((action) => {
                    const key = `${currentActionView.keyPrefix}:${action.id}`;
                    const attached = controller.isDonorAttached(key);
                    const limitReached =
                      !attached && controller.rawDonors.length >= MAX_DONOR_ACTIONS;
                    return (
                      <li key={key}>
                        <button
                          type="button"
                          className="donor-picker-action"
                          aria-pressed={attached}
                          disabled={controller.busy || limitReached}
                          onClick={() =>
                            controller.toggleDonor({
                              key,
                              sourceLabel: currentActionView.sourceLabel,
                              actionName: action.actionName,
                              connector: action.connector,
                              apiId: action.apiId,
                              operationId: action.operationId,
                              ...(action.parameters ? { parameters: action.parameters } : {}),
                            })
                          }
                        >
                          <span className="donor-picker-check" aria-hidden="true">
                            <Icon name={attached ? 'check' : 'plug'} />
                          </span>
                          <span className="donor-picker-action-text">
                            <span className="donor-picker-action-name">{action.actionName}</span>
                            <code className="donor-picker-action-op">
                              {`${action.connector} · ${action.operationId}`}
                            </code>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          ) : activeSource === 'flows' ? (
            <>
              {cachedEnvironments.length > 1 && (
                <label className="donor-picker-field">
                  <span className="donor-picker-field-label">{t('donor.environment')}</span>
                  <select
                    className="donor-picker-env"
                    value={selectedEnvId}
                    disabled={detailBusy}
                    onChange={(event) => {
                      const nextEnvId = event.target.value;
                      cancelDetailRequest();
                      setSelectedEnvId(nextEnvId);
                      setError(null);
                    }}
                  >
                    {cachedEnvironments.map((env) => (
                      <option key={env.id} value={env.id}>
                        {env.name || env.id}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <input
                type="search"
                className="donor-picker-search"
                aria-label={t('donor.searchFlows')}
                placeholder={t('donor.searchFlows')}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
              {loadingFlows ? (
                <div className="donor-picker-empty" role="status">
                  <Spinner size="tiny" label={t('browse.loading')} />
                </div>
              ) : visibleFlows.length === 0 ? (
                <p className="donor-picker-empty">{t('donor.emptyFlows')}</p>
              ) : (
                <ul className="donor-picker-list">
                  {visibleFlows.map((flow) => (
                    <li key={flow.id}>
                      <button
                        type="button"
                        className="donor-picker-item"
                        disabled={controller.busy || detailBusy}
                        onClick={() => void selectFlow(flow)}
                      >
                        <Icon name="flow" />
                        <span className="donor-picker-item-name">
                          {flow.name || t('browse.unnamed')}
                        </span>
                        {loadingDetail?.kind === 'flow' && loadingDetail.id === flow.id ? (
                          <Spinner size="tiny" />
                        ) : (
                          <Icon name="chevronRight" />
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <div className="editor-import-body">
              <section className="editor-import-section">
                <h3>{t('editor.importFileSection')}</h3>
                <p className="editor-import-hint">{t('editor.importFileHint')}</p>
                <input
                  ref={fileInput}
                  type="file"
                  accept=".json,application/json"
                  hidden
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = '';
                    void handleFileChange(file);
                  }}
                />
                <Button
                  appearance="secondary"
                  icon={<Icon name="folderOpen" />}
                  disabled={controller.busy || detailBusy}
                  onClick={() => {
                    if (fileInput.current) fileInput.current.value = '';
                    fileInput.current?.click();
                  }}
                >
                  {t('editor.importChooseFile')}
                </Button>
              </section>
              {connected && (loadingBackups || backups.length > 0) && (
                <section className="editor-import-section">
                  <h3>{t('editor.importBackupsSection')}</h3>
                  {loadingBackups ? (
                    <div className="editor-import-empty" role="status">
                      <Spinner size="tiny" label={t('browse.loading')} />
                    </div>
                  ) : (
                    <ul className="editor-import-backups">
                      {backups.map((entry) => {
                        const formattedDate = formatBackupDate(entry.savedAt, i18n.language);
                        const formattedSize = formatByteSize(entry.size);
                        return (
                          <li key={entry.id}>
                            <button
                              type="button"
                              className="editor-import-backup-item"
                              disabled={controller.busy || detailBusy}
                              onClick={() => void selectBackup(entry)}
                            >
                              <Icon name="history" />
                              <span className="editor-import-backup-date">{formattedDate}</span>
                              <span className="editor-import-backup-size">{formattedSize}</span>
                              {loadingDetail?.kind === 'backup' &&
                                loadingDetail.id === entry.id && <Spinner size="tiny" />}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              )}
            </div>
          )}
        </div>
        <footer className="donor-picker-footer">
          {controller.rawDonors.length > 0 && (
            <Button
              appearance="subtle"
              disabled={controller.busy}
              onClick={() => controller.clearDonors()}
            >
              {t('donor.clearAll')}
            </Button>
          )}
          <Button appearance="primary" onClick={() => dialog.current?.close()}>
            {t('donor.done')}
          </Button>
        </footer>
      </dialog>
    </>
  );
}
