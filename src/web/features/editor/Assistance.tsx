import { Button } from '@fluentui/react-components';
import { Fragment, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ActionRecord, Advisory, SourceSpan } from '../../../core/analysis.js';
import { Icon } from '../../Icons.js';
import type { EditorController } from './controller.js';
import { EditorTool } from './EditorTool.js';
import { ToolbarPopover } from './ToolbarPopover.js';

function OutlineContent({
  controller,
  actions,
  preview,
  close,
  reveal,
}: {
  controller: EditorController;
  actions: readonly ActionRecord[];
  preview: boolean;
  close: (restoreFocus?: boolean) => void;
  reveal: (span: SourceSpan) => void;
}) {
  const { t } = useTranslation();
  const [selectingScope, setSelectingScope] = useState(false);

  return (
    <>
      <h2>{t('assist.actions', { count: actions.length })}</h2>
      <ul className="action-outline">
        {actions.map((action) => {
          const directLocked = controller.isScopeLocked(action.pointer);
          const enclosedLocked = !directLocked && controller.isWithinLockedScope(action.pointer);
          return (
            <li
              key={action.pointer}
              data-scope-locked={directLocked ? 'root' : enclosedLocked ? 'inside' : undefined}
              style={{ paddingInlineStart: Math.min(action.depth, 8) * 12 }}
            >
              <Button
                appearance="subtle"
                title={action.pointer}
                aria-label={action.name}
                {...(selectingScope ? { 'aria-pressed': directLocked } : {})}
                tabIndex={preview ? -1 : undefined}
                disabled={selectingScope && controller.busy}
                onClick={() => {
                  if (selectingScope) {
                    controller.toggleScopeLock(action.pointer);
                    return;
                  }
                  close();
                  reveal(action.span);
                }}
              >
                <span className="outline-name">
                  {Array.from(action.name.matchAll(/[^_]+_*|_+/gu), (part) => (
                    <Fragment key={part.index}>
                      {part[0]}
                      <wbr />
                    </Fragment>
                  ))}
                </span>
                <span className="outline-meta" aria-hidden="true">
                  {(directLocked || selectingScope) && (
                    <span className="outline-lock">
                      <Icon name={directLocked ? 'lockClosed' : 'lockOpen'} />
                    </span>
                  )}
                  <span className="outline-type">{action.type}</span>
                </span>
              </Button>
            </li>
          );
        })}
      </ul>
      {controller.document.capability !== 'draft' && actions.length > 0 && (
        <div className="editor-outline-footer">
          <Button
            size="small"
            appearance="subtle"
            aria-pressed={selectingScope}
            icon={<Icon name={selectingScope ? 'lockClosed' : 'lockOpen'} />}
            tabIndex={preview ? -1 : undefined}
            disabled={controller.busy}
            onClick={() => setSelectingScope((value) => !value)}
          >
            {t(selectingScope ? 'scope.doneSelecting' : 'scope.selectMode')}
          </Button>
          {controller.scopeLock !== null && (
            <Button
              size="small"
              appearance="subtle"
              icon={<Icon name="dismiss" />}
              tabIndex={preview ? -1 : undefined}
              disabled={controller.busy}
              onClick={() => controller.clearScopeLock()}
            >
              {t('scope.clear')}
            </Button>
          )}
        </div>
      )}
    </>
  );
}

export function Assistance({
  controller,
  reveal,
}: {
  controller: EditorController;
  reveal: (span: SourceSpan) => void;
}) {
  const { t } = useTranslation();
  const analysis = controller.analysis;
  const count = analysis.ok ? analysis.issues.length : 0;
  const checks = analysis.ok ? t('assist.findings', { count }) : t('assist.checks');
  const checksLabel = count ? `${t('assist.checks')} ${count}` : checks;

  function addIssue(issue: Advisory, close: () => void) {
    const request = t('assist.fixRequest', {
      issue: `[${issue.code}] ${t(`assist.${issue.code}`, { subject: issue.subject })}`,
      path: issue.action.pointer,
    });
    controller.changeRequest([controller.request, request].filter(Boolean).join('\n\n'));
    close();
    requestAnimationFrame(() => {
      const field = document.getElementById('ai-request');
      if (field instanceof HTMLTextAreaElement) {
        field.focus();
        field.setSelectionRange(field.value.length, field.value.length);
      }
    });
  }

  return (
    <>
      <ToolbarPopover
        glyph="list"
        label={t('assist.title')}
        surfaceLabel={t('assist.title')}
        surfaceClassName="editor-assistance editor-outline"
      >
        {({ preview, close }) =>
          analysis.ok ? (
            <OutlineContent
              controller={controller}
              actions={analysis.actions}
              preview={preview}
              close={close}
              reveal={reveal}
            />
          ) : (
            <p>{t('assist.suspended')}</p>
          )
        }
      </ToolbarPopover>
      <ToolbarPopover
        glyph={count || !analysis.ok ? 'warning' : 'checkCircle'}
        label={checksLabel}
        triggerText={count || undefined}
        triggerClassName={count ? 'editor-findings' : undefined}
        surfaceLabel={checks}
        surfaceClassName="editor-assistance"
      >
        {({ preview, close }) =>
          analysis.ok ? (
            <>
              <h2 title={t('assist.advisory')}>{checks}</h2>
              {!count && <p>{t('assist.clear')}</p>}
              <ul className="analysis-issues">
                {analysis.issues.map((issue) => (
                  <li
                    key={JSON.stringify([
                      issue.action.pointer,
                      issue.code,
                      issue.span.start,
                      issue.span.end,
                    ])}
                  >
                    <Button
                      appearance="subtle"
                      tabIndex={preview ? -1 : undefined}
                      onClick={() => {
                        close();
                        reveal(issue.span);
                      }}
                      title={issue.action.pointer}
                    >
                      {!issue.code.startsWith('RUN_AFTER_') && (
                        <span className="issue-owner" aria-hidden="true">
                          {issue.action.name}
                        </span>
                      )}
                      {t(`assist.${issue.code}`, { subject: issue.subject })}
                    </Button>
                    <EditorTool
                      glyph="chat"
                      label={t('assist.fix')}
                      tabIndex={preview ? -1 : undefined}
                      disabled={controller.busy}
                      onClick={() => addIssue(issue, () => close())}
                    />
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p>{t('assist.suspended')}</p>
          )
        }
      </ToolbarPopover>
    </>
  );
}
