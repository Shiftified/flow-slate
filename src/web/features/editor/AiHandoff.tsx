import {
  Button,
  MenuList,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Tooltip,
} from '@fluentui/react-components';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CHAT_PRESETS, customChatUrl } from '../../../contracts/ai-chat.js';
import { type AnswerChoice, MAX_PATCH_OPERATIONS } from '../../../core/patch.js';
import { PROMPT_DELIVERY_MODES } from '../../../core/prompt.js';
import { Icon } from '../../Icons.js';
import { AnswerDetails, AnswerMarkdown } from './AnswerDetails.js';
import type { EditorController } from './controller.js';
import { DonorPicker } from './DonorPicker.js';
import { EditorTool } from './EditorTool.js';
import { ManualCopy, PromptText } from './ManualCopy.js';
import { type ChatPreference, saveChat } from './preferences.js';
import { WorkflowStep } from './WorkflowStep.js';
import './ai-handoff.css';

const examples = [
  ['optimize', 'flash'],
  ['rename', 'edit'],
  ['parallel', 'flow'],
  ['errors', 'warning'],
  ['simplify', 'wordWrap'],
  ['clean', 'filter'],
  ['reliability', 'refresh'],
  ['pagination', 'arrowRight'],
] as const;
function chatName(url?: string | null) {
  if (!url) return null;
  const preset = CHAT_PRESETS.find((item) => item.url === url);
  return preset?.id === 'copilot' ? 'Copilot' : (preset?.label ?? new URL(url).hostname);
}
export function AiHandoff({
  controller,
  owner,
  environmentId,
  flowId,
  connected,
  chat,
  onChatChange,
}: {
  controller: EditorController;
  owner: string;
  environmentId: string;
  flowId: string;
  connected: boolean;
  chat: ChatPreference;
  onChatChange: (next: ChatPreference) => void;
}) {
  const { t, i18n } = useTranslation();
  const [sampleMenu, setSampleMenu] = useState<'preview' | 'open' | null>(null);
  const [manual, setManual] = useState(false);
  const request = useRef<HTMLTextAreaElement>(null);
  const answer = useRef<HTMLTextAreaElement>(null);
  const preset = CHAT_PRESETS.find((item) => item.id === chat.id);
  const url = chat.id === 'custom' ? customChatUrl(chat.custom) : (preset?.url ?? null);
  const disabled = controller.busy || !controller.valid;
  const state = controller.handoff;
  const applied = state.kind === 'applied';
  useEffect(() => {
    if (applied) setManual(false);
  }, [applied]);
  const prompt = state.kind === 'prompt' ? state : null;
  const failedCopy = prompt && !prompt.copied;

  const { current } = controller.workflow;
  const target = chatName(url) ?? t('editor.chat');
  const recipient = chatName(controller.sentPrompt?.openUrl) ?? target;
  const sent =
    controller.sentPrompt?.version === controller.modified.getVersionId()
      ? controller.sentPrompt
      : null;
  const another = applied || state.kind === 'empty' || state.kind === 'unchanged';
  const canPaste = prompt?.recovery !== 'designer';
  const composing = state.kind === 'compose' || state.kind === 'edited';
  const copyError = controller.error === 'CHAT_URL_INVALID';

  const failedPaste = controller.error === 'CLIPBOARD_FAILED' && !failedCopy;
  const attachment = controller.activeAttachment;
  const reply = useRef<HTMLTextAreaElement>(null);
  function generate(normal = false) {
    setManual(false);
    void controller.generate({
      language: i18n.language,
      normal,
      url,
      delivery: chat.delivery,
      describeIssue: (issue) => t(`assist.${issue.code}`, { subject: issue.subject }),
      supplement: reply.current?.value,
    });
  }
  function editRequest(another = false) {
    setManual(false);
    controller.editRequest(another);
    requestAnimationFrame(() => request.current?.focus());
  }
  function openManual() {
    setManual(true);
    requestAnimationFrame(() => {
      answer.current?.focus();
      answer.current?.select();
    });
  }
  async function review(clipboard: boolean, choice?: AnswerChoice) {
    await controller.preparePatch(clipboard, choice);
    if (controller.error === 'CLIPBOARD_FAILED' || controller.error === 'CLIPBOARD_EMPTY')
      openManual();
    else if (controller.handoff.kind !== 'review' || clipboard) setManual(false);
    if (controller.handoff.kind === 'question') requestAnimationFrame(() => reply.current?.focus());
  }
  return (
    <section className="ai-handoff" aria-label={t('editor.chat')}>
      <WorkflowStep
        step={1}
        controller={controller}
        title={t('workflow.request')}
        tools={
          <>
            {!composing && (
              <EditorTool
                glyph="edit"
                label={t('handoff.editRequest')}
                disabled={controller.busy}
                onClick={() => editRequest()}
              />
            )}
            {another && (
              <EditorTool
                glyph="chat"
                label={t('handoff.another')}
                disabled={controller.busy}
                onClick={() => editRequest(true)}
              />
            )}
            <DonorPicker
              controller={controller}
              owner={owner}
              environmentId={environmentId}
              flowId={flowId}
              connected={connected}
            />
            <Popover
              positioning="below-end"
              open={sampleMenu !== null}
              openOnHover={sampleMenu !== 'open'}
              unstable_disableAutoFocus={sampleMenu === 'preview'}
              mouseLeaveDelay={220}
              onOpenChange={(event, data) => {
                if (event.type === 'mouseenter') setSampleMenu('preview');
                else if (event.type === 'click' && sampleMenu === 'preview') setSampleMenu('open');
                else setSampleMenu(data.open ? 'open' : null);
              }}
            >
              <PopoverTrigger disableButtonEnhancement>
                <Button
                  size="small"
                  appearance="subtle"
                  className="step-tool"
                  aria-label={t('handoff.samples')}
                  aria-haspopup="menu"
                  aria-expanded={sampleMenu !== null}
                  disabled={controller.busy}
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowDown') {
                      event.preventDefault();
                      setSampleMenu('open');
                    }
                  }}
                  icon={<Icon name="flash" />}
                />
              </PopoverTrigger>
              <PopoverSurface className="request-samples" role="presentation">
                <MenuList aria-label={t('handoff.samples')}>
                  {examples.map(([key, icon]) => (
                    <Button
                      role="menuitem"
                      appearance="subtle"
                      key={key}
                      icon={<Icon name={icon} />}
                      onClick={() => {
                        setSampleMenu(null);
                        controller.changeRequest(
                          [controller.request, t(`handoff.${key}Text`)].filter(Boolean).join('\n'),
                        );
                        requestAnimationFrame(() => {
                          const field = request.current;
                          if (!field) return;
                          field.focus();
                          field.setSelectionRange(field.value.length, field.value.length);
                        });
                      }}
                    >
                      {t(`handoff.${key}`)}
                    </Button>
                  ))}
                </MenuList>
              </PopoverSurface>
            </Popover>
          </>
        }
      >
        {controller.scopeLock && (
          <div className="handoff-scope-lock" role="status">
            <div className="handoff-scope-lock-head">
              <span>
                <Icon name="lockClosed" />
                {t('scope.active')}
              </span>
              <Button
                size="small"
                appearance="subtle"
                icon={<Icon name="dismiss" />}
                disabled={controller.busy}
                onClick={() => controller.clearScopeLock()}
              >
                {t('scope.clear')}
              </Button>
            </div>
            <div className="handoff-scope-targets">
              {controller.scopeLock.targets.map((target) => (
                <code key={target.pointer} title={target.pointer}>
                  {target.name}
                </code>
              ))}
            </div>
          </div>
        )}
        {controller.donorAttachments.length > 0 && (
          <div className="handoff-donors">
            <div className="handoff-donors-head">
              <span>
                <Icon name="plug" />
                {t('donor.active', { count: controller.donorAttachments.length })}
              </span>
              {controller.donorAttachments.length > 1 && (
                <Button
                  size="small"
                  appearance="subtle"
                  icon={<Icon name="dismiss" />}
                  disabled={controller.busy}
                  onClick={() => controller.clearDonors()}
                >
                  {t('donor.clearAll')}
                </Button>
              )}
            </div>
            <ul className="handoff-donors-list">
              {controller.donorAttachments.map((donor) => (
                <li key={donor.key} className="handoff-donor-row">
                  <div className="handoff-donor-top">
                    <code
                      className="handoff-donor-op"
                      title={`${donor.actionName} (${donor.sourceLabel})`}
                    >
                      {`${donor.connector} · ${donor.operationId}`}
                    </code>
                    <button
                      type="button"
                      className="handoff-donor-remove"
                      aria-label={t('donor.remove', { name: donor.actionName })}
                      title={t('donor.remove', { name: donor.actionName })}
                      disabled={controller.busy}
                      onClick={() => controller.removeDonor(donor.key)}
                    >
                      <Icon name="dismiss" />
                    </button>
                  </div>
                  {donor.status === 'missing' ? (
                    <p className="handoff-donor-missing">
                      <Icon name="warning" />
                      <span>{t('donor.missingConnection', { connector: donor.connector })}</span>
                    </p>
                  ) : donor.options.length === 1 && donor.status === 'ready' ? (
                    <code className="handoff-donor-bound">{donor.connectionName}</code>
                  ) : (
                    <select
                      className="handoff-donor-select"
                      aria-label={t('donor.selectConnection', { name: donor.actionName })}
                      value={donor.status === 'ready' ? donor.connectionName : ''}
                      disabled={controller.busy}
                      onChange={(event) =>
                        controller.selectDonorConnection(donor.key, event.target.value)
                      }
                    >
                      {donor.status === 'choose' && (
                        <option value="">{t('donor.chooseConnection')}</option>
                      )}
                      {donor.options.map((option) => (
                        <option key={option.connectionName} value={option.connectionName}>
                          {option.connectionName}
                        </option>
                      ))}
                    </select>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
        <textarea
          id="ai-request"
          aria-label={t('editor.request')}
          placeholder={t('editor.request')}
          ref={request}
          rows={5}
          value={controller.request}
          disabled={controller.busy}
          onChange={(e) => {
            if (sampleMenu === 'preview') setSampleMenu(null);
            controller.changeRequest(e.target.value);
          }}
        />
      </WorkflowStep>
      <WorkflowStep
        step={2}
        controller={controller}
        title={t('workflow.send', { chat: target })}
        tools={
          <>
            {sent && (
              <>
                <StepPopover label={t('editor.manualCopy')} icon="list">
                  <PromptText text={sent.text} />
                </StepPopover>
                <EditorTool
                  glyph="copy"
                  label={t('workflow.recopy')}
                  disabled={controller.busy}
                  onClick={() => void controller.recopyRequest()}
                />
              </>
            )}
            <ChatSettings chat={chat} onChange={onChatChange} busy={controller.busy} />
          </>
        }
      >
        <Button
          className="step-primary"
          appearance={current === 2 ? 'primary' : 'secondary'}
          icon={<Icon name="copy" />}
          disabled={disabled || !controller.request.trim() || !controller.donorsReady}
          onClick={() => generate(true)}
        >
          {t('editor.copy')}
        </Button>
        {attachment &&
          (() => {
            const suffixIndex = attachment.filename.lastIndexOf('-');
            const prefix =
              suffixIndex > 0 ? attachment.filename.slice(0, suffixIndex) : attachment.filename;
            const suffix = suffixIndex > 0 ? attachment.filename.slice(suffixIndex) : '';
            return (
              <div className="handoff-attachment" role="status">
                <div className="handoff-attachment-file">
                  <Icon name="code" />
                  <code className="handoff-attachment-name" title={attachment.filename}>
                    <span>{prefix}</span>
                    {suffix}
                  </code>
                </div>
                <p>{t('handoff.attachNotice')}</p>
                <Button
                  size="small"
                  appearance="secondary"
                  icon={<Icon name="download" />}
                  disabled={controller.busy}
                  onClick={() => controller.downloadAttachment()}
                >
                  {t('handoff.redownload')}
                </Button>
              </div>
            );
          })()}
        {!chat.saved && <p role="status">{t('editor.preferenceWarning')}</p>}
        {copyError && <p role="alert">{t('error.CHAT_URL_INVALID')}</p>}
        {prompt?.openUrl && <ManualCopy controller={controller} />}
        {sent?.recopyFailed && (
          <>
            <p role="alert">{t('handoff.copyFailure')}</p>
            <PromptText text={sent.text} />
          </>
        )}
      </WorkflowStep>
      <WorkflowStep
        step={3}
        controller={controller}
        title={t('workflow.receive', { chat: recipient })}
        tools={
          <>
            {applied && (state.messageMarkdown || state.summary) && (
              <StepPopover label={t('editor.reviewExplanation')} icon="chat">
                {state.messageMarkdown &&
                  state.summary &&
                  state.summary.trim() !== state.messageMarkdown.trim() && (
                    <strong>{state.summary}</strong>
                  )}
                <AnswerMarkdown text={state.messageMarkdown ?? state.summary} />
              </StepPopover>
            )}
            {sent && (
              <Tooltip
                content={t('editor.openChat')}
                appearance="inverted"
                relationship="label"
                positioning="below"
              >
                <a
                  href={sent.openUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="step-tool"
                  aria-label={t('editor.openChat')}
                >
                  <Icon name="openExternal" />
                </a>
              </Tooltip>
            )}
            {canPaste && (
              <EditorTool
                glyph="keyboard"
                label={t('handoff.manualPaste')}
                aria-expanded={manual}
                onClick={() => (manual ? setManual(false) : openManual())}
                disabled={controller.busy}
              />
            )}
          </>
        }
      >
        {!prompt?.openUrl && !prompt?.recovery && <ManualCopy controller={controller} />}
        {controller.error && !copyError && controller.error !== 'CLIPBOARD_FAILED' && (
          <div role="alert" className="handoff-error">
            <Icon name="warning" />
            <div>
              {controller.error === 'PATCH_PATH_INVALID' && controller.errorPath
                ? t('handoff.badPath')
                : t(`error.${controller.error}` as never, { limit: MAX_PATCH_OPERATIONS })}
              {controller.errorPath && <code>{controller.errorPath}</code>}
            </div>
          </div>
        )}
        {state.choices && state.kind !== 'review' && (
          <div className="answer-choices">
            <strong>{t('handoff.choose')}</strong>
            {state.choices.map((choice, index) => (
              <button
                key={choice.text}
                type="button"
                disabled={disabled}
                onClick={() => void review(false, choice)}
              >
                <b>{index + 1}</b>
                <span>{choice.summary}</span>
                <small>
                  {choice.firstPath === '' ? t('editor.reviewRoot') : choice.firstPath}
                  {choice.firstValue !== undefined && (
                    <code>
                      {' '}
                      →{' '}
                      {choice.firstValue.length > 48
                        ? `${choice.firstValue.slice(0, 47)}…`
                        : choice.firstValue}
                    </code>
                  )}
                  {choice.count > 1 ? ` · ${t('handoff.operations', { count: choice.count })}` : ''}
                </small>
                <Icon name="chevronRight" />
              </button>
            ))}
          </div>
        )}
        {state.kind === 'question' && (
          <form
            className="answer-question"
            onSubmit={(event) => {
              event.preventDefault();
              if (!controller.canGenerateFollowUp) return;
              if (reply.current?.value.trim()) generate();
              else reply.current?.focus();
            }}
          >
            <div>
              <Icon name="chat" />
              <AnswerMarkdown text={state.question} />
            </div>
            <textarea
              aria-label={t('handoff.reply')}
              placeholder={t('handoff.reply')}
              ref={reply}
              rows={2}
              required
              disabled={controller.busy}
            />
            <Button
              appearance="primary"
              icon={<Icon name="copy" />}
              disabled={disabled || !controller.canGenerateFollowUp}
              type="submit"
            >
              {t('handoff.copyReply')}
            </Button>
          </form>
        )}
        {(state.kind === 'empty' || state.kind === 'unchanged') && (
          <>
            <strong role="status">{t(`handoff.${state.kind}`)}</strong>
            <AnswerMarkdown text={state.messageMarkdown ?? state.summary} />
          </>
        )}
        {state.kind === 'review' && (
          <Button
            appearance="primary"
            icon={<Icon name="search" />}
            disabled={disabled}
            onClick={() => controller.reopenPatch()}
          >
            {t('handoff.reopen')}
          </Button>
        )}
        {(state.kind === 'repair' || state.kind === 'stale') && (
          <Button
            appearance="primary"
            icon={<Icon name="copy" />}
            disabled={disabled || !controller.canGenerateFollowUp}
            onClick={() => generate()}
          >
            {t(state.kind === 'repair' ? 'editor.retry' : 'handoff.refresh')}
          </Button>
        )}
        {controller.error === 'PATCH_OUTSIDE_SCOPE' && (
          <Button
            appearance="secondary"
            icon={<Icon name="lockOpen" />}
            disabled={disabled}
            onClick={() => void controller.unlockScopeAndReview()}
          >
            {t('scope.unlockAndReview')}
          </Button>
        )}
        {prompt?.copied && !prompt.openUrl && !prompt.recovery && (
          <div className="handoff-row copied" role="status">
            <span>
              <Icon name="check" />
              {t('handoff.copied')}
            </span>
            <EditorTool
              glyph="copy"
              label={t('handoff.recopy')}
              onClick={() => void controller.copyManual()}
              disabled={controller.busy}
            />
          </div>
        )}

        {controller.designerExplanation && (
          <AnswerDetails
            summary={controller.designerExplanation.summary}
            messageMarkdown={controller.designerExplanation.messageMarkdown}
          />
        )}
        {canPaste && (
          <Button
            className="step-primary"
            appearance={
              current === 3 && !manual && (prompt?.copied || state.kind === 'compose')
                ? 'primary'
                : 'secondary'
            }
            title={t('editor.reviewClipboard')}
            icon={<Icon name="paste" />}
            disabledFocusable={controller.busy}
            disabled={disabled}
            onClick={() => void review(true)}
          >
            {t('handoff.answerAction')}
          </Button>
        )}
        {manual && canPaste && (
          <>
            {failedPaste && <p role="alert">{t('handoff.pasteFailure')}</p>}
            <textarea
              ref={answer}
              aria-label={t('editor.answer')}
              placeholder={t('handoff.pasteHint')}
              value={controller.answer}
              disabled={controller.busy}
              onChange={(e) => controller.changeAnswer(e.target.value)}
            />
            <Button
              appearance="primary"
              disabledFocusable={controller.busy}
              disabled={disabled || !controller.answer.trim()}
              onClick={() => void review(false)}
            >
              {t('editor.review')}
            </Button>
          </>
        )}
      </WorkflowStep>
    </section>
  );
}

function StepPopover({
  label,
  icon,
  children,
}: {
  label: string;
  icon: 'list' | 'chat';
  children: ReactNode;
}) {
  return (
    <Popover positioning="below-end">
      <PopoverTrigger disableButtonEnhancement>
        <Tooltip content={label} appearance="inverted" relationship="label" positioning="below">
          <Button
            appearance="subtle"
            className="step-tool"
            aria-label={label}
            icon={<Icon name={icon} />}
          />
        </Tooltip>
      </PopoverTrigger>
      <PopoverSurface className="workflow-popover" aria-label={label}>
        {children}
      </PopoverSurface>
    </Popover>
  );
}

function ChatSettings({
  chat,
  busy,
  onChange,
}: {
  chat: ChatPreference;
  busy: boolean;
  onChange: (next: ChatPreference) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(chat.id === 'custom');
  const [draft, setDraft] = useState(chat.custom);
  const valid = customChatUrl(draft);
  const invalid = !!draft && !valid;
  const label = t('workflow.settings');
  return (
    <Popover
      positioning="below-end"
      open={open}
      onOpenChange={(_, data) => {
        if (data.open) {
          setCustom(chat.id === 'custom');
          setDraft(chat.custom);
        }
        setOpen(data.open);
      }}
    >
      <PopoverTrigger disableButtonEnhancement>
        <Tooltip content={label} appearance="inverted" relationship="label" positioning="below">
          <Button
            appearance="subtle"
            className="step-tool"
            aria-label={label}
            icon={<Icon name="settings" />}
          />
        </Tooltip>
      </PopoverTrigger>
      <PopoverSurface className="workflow-popover" aria-label={label}>
        <label className="chat-field">
          <span className="chat-field-label">
            <Icon name="chat" />
            {t('editor.chat')}
          </span>
          <select
            value={custom ? 'custom' : chat.id}
            disabled={busy}
            onChange={(e) => {
              const id = e.target.value;
              setCustom(id === 'custom');
              if (id !== 'custom') onChange(saveChat(id, chat.custom, chat.delivery));
            }}
          >
            {CHAT_PRESETS.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
            <option value="custom">{t('editor.custom')}</option>
          </select>
        </label>
        {custom && (
          <form
            className="chat-address"
            onSubmit={(e) => {
              e.preventDefault();
              if (!valid || busy) return;
              onChange(saveChat('custom', draft.trim(), chat.delivery));
              setOpen(false);
            }}
          >
            <input
              inputMode="url"
              autoComplete="url"
              spellCheck={false}
              aria-label={t('editor.chatUrl')}
              placeholder={t('editor.chatUrl')}
              disabled={busy}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              aria-invalid={invalid}
            />
            <Button
              type="submit"
              appearance="primary"
              icon={<Icon name="check" />}
              disabled={busy || !valid}
              aria-label={t('workflow.saveAddress')}
              title={t('workflow.saveAddress')}
            />
            {invalid && <small role="alert">{t('error.CHAT_URL_INVALID')}</small>}
          </form>
        )}
        <label className="chat-field">
          <span className="chat-field-label">
            <Icon name="code" />
            {t('handoff.delivery')}
          </span>
          <select
            value={chat.delivery}
            disabled={busy}
            onChange={(e) => {
              const delivery = PROMPT_DELIVERY_MODES.find((mode) => mode === e.target.value);
              if (delivery) onChange(saveChat(chat.id, chat.custom, delivery));
            }}
          >
            <option value="auto">{t('handoff.deliveryAuto')}</option>
            <option value="inline">{t('handoff.deliveryInline')}</option>
            <option value="attachment">{t('handoff.deliveryAttachment')}</option>
          </select>
        </label>
      </PopoverSurface>
    </Popover>
  );
}
