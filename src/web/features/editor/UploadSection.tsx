import { Button, Spinner } from '@fluentui/react-components';
import { type ComponentProps, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { UploadRejection } from '../../../contracts/editor.js';
import { HTTP_LIMITS } from '../../../contracts/protocol.js';
import type { PromptDeliveryMode } from '../../../core/prompt.js';
import { Icon } from '../../Icons.js';
import type { EditorController } from './controller.js';
import { EditorTool } from './EditorTool.js';
import { ManualCopy } from './ManualCopy.js';
import { UploadConfirmation } from './UploadConfirmation.js';
import { WorkflowStep } from './WorkflowStep.js';
import './upload.css';

type UploadPresentation = {
  icon: ComponentProps<typeof Icon>['name'];
  tone: 'success' | 'pending' | 'compare' | 'neutral' | 'error';
  next: 'none' | 'retry' | 'reconcile' | 'compare' | 'reload' | 'review';
};

const outcomes = {
  verified: { icon: 'checkCircle', tone: 'success', next: 'none' },
  unknown: { icon: 'clock', tone: 'pending', next: 'reconcile' },
  conflict: { icon: 'branch', tone: 'compare', next: 'compare' },
  drift: { icon: 'branch', tone: 'compare', next: 'compare' },
  expired: { icon: 'refresh', tone: 'neutral', next: 'reload' },
  unchanged: { icon: 'refresh', tone: 'neutral', next: 'review' },
  failed: { icon: 'warning', tone: 'error', next: 'retry' },
} as const satisfies Record<Exclude<EditorController['uploadState'], 'idle'>, UploadPresentation>;

const nextTitle = {
  retry: 'workflow.reviewUpload',
  reconcile: 'workflow.checkUpload',
  reload: 'workflow.resumeEditing',
  review: 'workflow.reviewUpload',
} as const;

function reasonKey(reason: UploadRejection) {
  if (reason.kind === 'auth') return 'error.AUTH_REQUIRED';
  if (reason.kind !== 'definition') return `save.${reason.kind}` as const;
  switch (reason.code) {
    case 'OpenApiOperationParameterValidationFailed':
      return 'save.parameter';
    case 'InvalidWorkflowRunActionName':
      return 'save.actionName';
    case 'InvalidWorkflowTriggerName':
      return 'save.triggerName';
    default:
      return 'save.definition';
  }
}

export function UploadSection({
  controller,
  connected,
  delivery,
  recoveryActions,
  onCompareEdits,
  onRebaseWithAi,
  environmentName,
  portalUrl,
}: {
  controller: EditorController;
  connected: boolean;
  delivery: PromptDeliveryMode;
  recoveryActions: ReactNode;
  onCompareEdits: () => void;
  onRebaseWithAi: () => void;
  environmentName: string;
  portalUrl: string;
}) {
  const { t, i18n } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const [confirmingUnchanged, setConfirmingUnchanged] = useState(false);
  const { uploadState, uploadError, handoff, rejection, busy, writing } = controller;
  const activeRecovery = handoff.kind === 'prompt' && handoff.recovery;
  const protectedFlow = controller.document.capability !== 'writable';
  const showPortal =
    protectedFlow ||
    controller.needsReload ||
    controller.uncertain ||
    uploadState === 'unchanged' ||
    uploadError === 'FLOW_WRITE_PROTECTED';
  const { current, recovery } = controller.workflow;
  const outcome = uploadState === 'idle' ? null : outcomes[uploadState];
  const rejected = uploadState === 'unchanged' && rejection !== null;
  const repairAvailable =
    rejected && (rejection.kind === 'definition' || rejection.kind === 'local');
  const next = outcome?.next;
  const tone = rejected ? 'error' : outcome?.tone;
  const uploadButton = connected &&
    (controller.offerUpload || (!protectedFlow && uploadState === 'idle' && !writing)) && (
      <Button
        className="step-primary"
        appearance={current === 4 || next === 'retry' ? 'primary' : 'secondary'}
        disabled={!controller.writable}
        icon={<Icon name="cloud" />}
        onClick={() => setConfirming(true)}
      >
        {t('editor.upload')}
      </Button>
    );

  function recoveryTitle(action: Exclude<UploadPresentation['next'], 'none'>) {
    if (action === 'compare')
      return (
        <Button appearance="primary" icon={<Icon name="compare" />} onClick={onCompareEdits}>
          {t('save.compareEdits')}
        </Button>
      );
    if (action === 'reconcile' && connected)
      return (
        <Button
          appearance="primary"
          icon={<Icon name="refresh" />}
          disabled={busy}
          onClick={() => void controller.reconcile()}
        >
          {t('editor.reconcile')}
        </Button>
      );
    return t(repairAvailable ? 'workflow.fixUpload' : nextTitle[action]);
  }
  function recover(recovery: 'upload' | 'designer') {
    void controller.generate({
      language: i18n.language,
      recovery,
      delivery,
      describeIssue: (issue) => t(`assist.${issue.code}`, { subject: issue.subject }),
    });
  }
  return (
    <div className="editor-upload" data-result={uploadState} data-tone={tone}>
      <WorkflowStep step={4} controller={controller} title={t('workflow.upload')}>
        <div className="editor-upload-result" role="status">
          {writing ? (
            <Spinner size="tiny" label={t('editor.uploading')} />
          ) : (
            uploadState !== 'idle' &&
            outcome && (
              <>
                <Icon name={rejected ? 'warning' : outcome.icon} />
                <span>{t(rejected ? 'workflow.unchanged' : `editor.${uploadState}`)}</span>
              </>
            )
          )}
        </div>

        {!protectedFlow &&
          uploadState === 'idle' &&
          !writing &&
          controller.requiresBaseConfirmation && (
            <p className="upload-base-note">{t('editor.uploadBasePending')}</p>
          )}
        {next !== 'retry' && uploadButton}

        {!recovery && showPortal && <PortalLink url={portalUrl} />}
      </WorkflowStep>
      {recovery && next && next !== 'none' && (
        <WorkflowStep
          step={5}
          controller={controller}
          title={recoveryTitle(next)}
          tools={
            rejection &&
            !controller.uncertain && (
              <Button
                appearance="subtle"
                size="small"
                disabled={busy}
                onClick={() => controller.dismissRejection()}
                aria-label={t('save.dismiss')}
                title={t('save.dismiss')}
                icon={<Icon name="dismiss" />}
              />
            )
          }
        >
          {rejection && <p role="alert">{t(reasonKey(rejection))}</p>}
          {activeRecovery && <ManualCopy controller={controller} />}
          {repairAvailable && (
            <>
              <div className="upload-reason">
                {rejection.kind === 'local' ? (
                  t(`assist.${rejection.code}`, { subject: rejection.subject })
                ) : (
                  <>
                    {rejection.action && <strong>{rejection.action}</strong>}
                    {rejection.parameter && <code>{rejection.parameter}</code>}
                    <code>{rejection.code}</code>
                  </>
                )}
              </div>
              {(['upload', 'designer'] as const).map((mode) => {
                const patch = mode === 'upload';
                const active = activeRecovery === mode;
                const copied = active && handoff.kind === 'prompt' && handoff.copied;
                if (copied)
                  return (
                    <div key={mode} className="handoff-row upload-copied" role="status">
                      <span>
                        <Icon name="check" />
                        {t(patch ? 'save.fixCopied' : 'save.designerCopied')}
                      </span>
                      <EditorTool
                        glyph="copy"
                        label={t('handoff.recopy')}
                        disabled={busy}
                        onClick={() => void controller.copyManual()}
                      />
                    </div>
                  );
                if (active) return null;
                const primary =
                  patch &&
                  !activeRecovery &&
                  !['review', 'question', 'repair'].includes(handoff.kind);
                return (
                  <Button
                    key={mode}
                    appearance={primary ? 'primary' : 'subtle'}
                    className={primary ? undefined : 'upload-alternative'}
                    icon={<Icon name={patch ? 'copy' : 'list'} />}
                    disabled={busy}
                    onClick={() => recover(mode)}
                  >
                    {t(patch ? 'save.fix' : 'save.designer')}
                  </Button>
                );
              })}
            </>
          )}
          {uploadError && (
            <p role="alert">
              {t(`error.${uploadError}`, { limitMiB: HTTP_LIMITS.definitionBytes / 1048576 })}
            </p>
          )}
          {next === 'retry' && uploadButton}
          {next === 'compare' && connected && !protectedFlow && (
            <Button
              appearance="secondary"
              icon={<Icon name="branch" />}
              disabled={busy || !controller.valid}
              onClick={onRebaseWithAi}
            >
              {t('save.rebaseAi')}
            </Button>
          )}
          {(next === 'compare' || next === 'reload') && (
            <div className="actions">{recoveryActions}</div>
          )}
          {showPortal && <PortalLink url={portalUrl} />}
          {connected && next === 'reconcile' && controller.document.provider === 'flowrp' && (
            <Button
              appearance="subtle"
              disabled={busy}
              icon={<Icon name="check" />}
              onClick={() => setConfirmingUnchanged(true)}
            >
              {t('editor.acknowledgeProviderUnchanged')}
            </Button>
          )}
        </WorkflowStep>
      )}
      {confirming && (
        <UploadConfirmation
          environmentName={environmentName}
          controller={controller}
          onCancel={() => setConfirming(false)}
        />
      )}
      {confirmingUnchanged && (
        <UnchangedConfirmation
          onCancel={() => setConfirmingUnchanged(false)}
          onConfirm={() => {
            setConfirmingUnchanged(false);
            void controller.reconcile(true);
          }}
        />
      )}
    </div>
  );
}

function UnchangedConfirmation({
  onCancel,
  onConfirm,
}: {
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const messageId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="leave-dialog"
      aria-labelledby={titleId}
      aria-describedby={messageId}
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      <h2 id={titleId}>{t('editor.acknowledgeProviderUnchanged')}</h2>
      <p id={messageId} style={{ whiteSpace: 'pre-line' }}>
        {t('editor.confirmProviderUnchanged')}
      </p>
      <div className="actions">
        <Button onClick={onCancel}>{t('editor.reviewCancel')}</Button>
        <Button appearance="primary" onClick={onConfirm}>
          {t('editor.acknowledgeProviderUnchanged')}
        </Button>
      </div>
    </dialog>
  );
}

function PortalLink({ url }: { url: string }) {
  const { t } = useTranslation();
  return (
    <a className="upload-portal" href={url} target="_blank" rel="noopener noreferrer">
      <Icon name="openExternal" />
      {t('browse.openPortal')}
    </a>
  );
}
