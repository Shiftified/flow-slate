import { Button, Spinner } from '@fluentui/react-components';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { BackupEntry } from '../../../contracts/editor.js';
import { HTTP_LIMITS } from '../../../contracts/protocol.js';
import {
  type BackupTarget,
  matchesBackupTarget,
  readImportedDefinition,
} from '../../../core/definition.js';
import { flowFileStem } from '../../../core/prompt.js';
import { ApiFailure, api } from '../../api/client.js';
import { Icon } from '../../Icons.js';
import type { EditorController } from './controller.js';
import { EditorTool } from './EditorTool.js';
import { downloadTextFile } from './JsonExport.js';
import './local-import.css';

export function formatBackupDate(savedAt: string, language: string): string {
  const date = new Date(savedAt);
  if (!Number.isFinite(date.getTime())) return savedAt;
  return date.toLocaleString(language, {
    calendar: 'gregory',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function LocalImport({
  controller,
  owner,
  environmentId,
  environmentUrl,
  flowId,
  connected,
}: {
  controller: EditorController | null;
  owner: string;
  environmentId: string;
  environmentUrl?: string | undefined;
  flowId: string;
  connected: boolean;
}) {
  const { t, i18n } = useTranslation();
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const sessionRef = useRef(0);
  const [backups, setBackups] = useState<BackupEntry[]>([]);
  const [loadingBackups, setLoadingBackups] = useState(false);
  const [loadingBackupId, setLoadingBackupId] = useState<string | null>(null);
  const [pending, setPending] = useState<{ text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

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
      abortRef.current?.abort();
    };
  }, []);

  const limitMiB = HTTP_LIMITS.definitionBytes / 1048576;
  const actionBusy = Boolean(controller?.busy || loadingBackupId !== null);

  function open() {
    if (
      !controller ||
      controller.busy ||
      controller.writing ||
      controller.uploadState === 'unknown' ||
      controller.document.capability === 'draft'
    )
      return;
    sessionRef.current += 1;
    const currentSession = sessionRef.current;
    returnFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    abortRef.current?.abort();
    setPending(null);
    setError(null);
    setLoadingBackupId(null);
    if (fileInput.current) fileInput.current.value = '';
    if (connected) {
      const abort = new AbortController();
      abortRef.current = abort;
      setLoadingBackups(true);
      setBackups([]);
      void api
        .backups({ account: owner, environmentId, flowId }, abort.signal)
        .then((result) => {
          if (sessionRef.current !== currentSession || abort.signal.aborted) return;
          setBackups(result.backups);
          setLoadingBackups(false);
        })
        .catch((failure: unknown) => {
          if (sessionRef.current !== currentSession || abort.signal.aborted) return;
          setLoadingBackups(false);
          setError(
            failure instanceof ApiFailure
              ? t(`error.${failure.code}`, { limitMiB })
              : t('error.EDITOR_FAILED'),
          );
        });
    } else {
      abortRef.current = null;
      setLoadingBackups(false);
      setBackups([]);
    }
    dialog.current?.showModal();
  }

  async function applyImport(candidateText: string) {
    if (!controller) return;
    const currentSession = sessionRef.current;
    setError(null);
    await controller.importDefinition(candidateText, () => sessionRef.current !== currentSession);
    if (sessionRef.current !== currentSession || !dialog.current?.open) return;
    if (controller.error) {
      setError(t(`error.${controller.error}` as never, { limitMiB }));
      setPending(null);
      return;
    }
    dialog.current.close();
  }

  function stageCandidate(candidateText: string) {
    if (!controller) return;
    setError(null);
    if (controller.hasTextChanges) {
      setPending({ text: candidateText });
      return;
    }
    void applyImport(candidateText);
  }

  async function handleFileChange(file: File | undefined) {
    if (!file) return;
    setError(null);
    if (file.size > HTTP_LIMITS.definitionBytes) {
      setError(t('error.REQUEST_TOO_LARGE', { limitMiB }));
      return;
    }
    const currentSession = sessionRef.current;
    let raw: string;
    try {
      raw = await file.text();
    } catch {
      if (sessionRef.current === currentSession) setError(t('error.INVALID_JSON'));
      return;
    }
    if (sessionRef.current !== currentSession || !dialog.current?.open) return;
    if (new TextEncoder().encode(raw).byteLength > HTTP_LIMITS.definitionBytes) {
      setError(t('error.REQUEST_TOO_LARGE', { limitMiB }));
      return;
    }
    const parsed = readImportedDefinition(raw);
    if (!parsed.ok) {
      setError(t(`error.${parsed.issue}`));
      return;
    }
    if (parsed.format !== 'definition') {
      const expectedTarget: BackupTarget | null = flowId.startsWith('flowrp~')
        ? { provider: 'flowrp', environment: environmentId, workflowId: flowId.slice(7) }
        : environmentUrl
          ? { provider: 'dataverse', environment: environmentUrl, workflowId: flowId }
          : null;
      if (!expectedTarget || !matchesBackupTarget(parsed.target, expectedTarget)) {
        setError(t('error.BACKUP_FLOW_MISMATCH'));
        return;
      }
    }
    stageCandidate(parsed.text);
  }

  async function selectBackup(backupId: string) {
    if (!controller || actionBusy) return;
    const currentSession = sessionRef.current;
    abortRef.current?.abort();
    const abort = new AbortController();
    abortRef.current = abort;
    setLoadingBackupId(backupId);
    setError(null);
    try {
      const result = await api.backup(
        { account: owner, environmentId, flowId, backupId },
        abort.signal,
      );
      if (sessionRef.current !== currentSession || abort.signal.aborted || !dialog.current?.open)
        return;
      setLoadingBackupId(null);
      stageCandidate(result.text);
    } catch (failure) {
      if (sessionRef.current !== currentSession || abort.signal.aborted) return;
      setLoadingBackupId(null);
      setError(
        failure instanceof ApiFailure
          ? t(`error.${failure.code}`, { limitMiB })
          : t('error.EDITOR_FAILED'),
      );
    }
  }

  return (
    <div className="editor-local-import">
      <EditorTool
        glyph="folderOpen"
        label={t('editor.import')}
        aria-haspopup="dialog"
        disabled={
          !controller ||
          controller.busy ||
          controller.writing ||
          controller.uploadState === 'unknown' ||
          controller.document.capability === 'draft'
        }
        onClick={(event) => {
          event.currentTarget.focus();
          open();
        }}
      />
      <dialog
        className="editor-import-dialog"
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
            sessionRef.current += 1;
            abortRef.current?.abort();
            abortRef.current = null;
            setPending(null);
            setError(null);
            setLoadingBackupId(null);
            const target = returnFocus.current;
            returnFocus.current = null;
            if (target?.isConnected) target.focus();
          }
        }}
      >
        <header className="editor-import-header">
          <h2 id={titleId}>{t('editor.importTitle')}</h2>
          <EditorTool
            glyph="dismiss"
            label={t('settings.close')}
            onClick={() => dialog.current?.close()}
          />
        </header>
        <p className="editor-import-notice">{t('editor.importNotice')}</p>
        {error && (
          <div className="editor-import-error" role="alert">
            <Icon name="warning" />
            <span>{error}</span>
          </div>
        )}
        {pending ? (
          <section className="editor-import-dirty">
            <h3>{t('editor.importDirtyTitle')}</h3>
            <p>{t('editor.importDirtyPrompt')}</p>
            <div className="editor-import-dirty-actions">
              <Button
                appearance="primary"
                icon={<Icon name="download" />}
                disabled={actionBusy}
                onClick={() => {
                  if (!controller) return;
                  const filename = `FlowSlate-${flowFileStem(controller.document.name)}.json`;
                  downloadTextFile(
                    filename,
                    controller.modified.getValue(),
                    'application/json;charset=utf-8',
                  );
                  void applyImport(pending.text);
                }}
              >
                {t('editor.importSaveAndLoad')}
              </Button>
              <Button
                appearance="secondary"
                disabled={actionBusy}
                onClick={() => void applyImport(pending.text)}
              >
                {t('editor.importDiscardAndLoad')}
              </Button>
              <Button
                appearance="subtle"
                disabled={actionBusy}
                onClick={() => dialog.current?.close()}
              >
                {t('editor.reviewCancel')}
              </Button>
            </div>
          </section>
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
                disabled={actionBusy}
                onClick={() => {
                  if (fileInput.current) fileInput.current.value = '';
                  fileInput.current?.click();
                }}
              >
                {t('editor.importChooseFile')}
              </Button>
            </section>
            <section className="editor-import-section">
              <h3>{t('editor.importBackupsSection')}</h3>
              {loadingBackups ? (
                <div className="editor-import-empty" role="status">
                  <Spinner size="tiny" label={t('browse.loading')} />
                </div>
              ) : backups.length === 0 ? (
                <p className="editor-import-empty">{t('editor.importBackupsEmpty')}</p>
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
                          disabled={actionBusy}
                          onClick={() => void selectBackup(entry.id)}
                        >
                          <Icon name="history" />
                          <span className="editor-import-backup-date">{formattedDate}</span>
                          <span className="editor-import-backup-size">{formattedSize}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
        )}
      </dialog>
    </div>
  );
}
