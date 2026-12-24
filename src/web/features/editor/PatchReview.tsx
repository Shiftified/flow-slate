import { Button } from '@fluentui/react-components';
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  PatchReviewChange,
  PatchReviewContext,
  ReviewNote,
  ReviewRename,
} from '../../../core/patch-review.js';
import { Icon } from '../../Icons.js';
import { AnswerDetails } from './AnswerDetails.js';
import { ReachabilityView } from './ReachabilityView.js';

export function PatchReview({
  changes,
  context,
  summary,
  messageMarkdown,
  onApply,
  onCancel,
}: {
  changes: readonly PatchReviewChange[] | null;
  context?: PatchReviewContext | undefined;
  summary?: string | undefined;
  messageMarkdown?: string | undefined;
  onApply: () => void;
  onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const { t } = useTranslation();
  const open = changes !== null;
  const compact = changes !== null && changes.length > 8;
  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (open && !element.open) {
      element.querySelector('button[value="cancel"]')?.setAttribute('autofocus', '');
      element.showModal();
    }
    if (!open && element.open) element.close();
  }, [open]);

  return (
    <dialog
      ref={dialog}
      className="patch-review"
      aria-labelledby={title}
      onClose={({ currentTarget }) => {
        if (currentTarget.open) return;
        const choice = currentTarget.returnValue;
        currentTarget.returnValue = '';
        if (!open) return;
        if (choice === 'apply') onApply();
        else onCancel();
      }}
    >
      <header className="patch-review-head">
        <h2 id={title}>{t('editor.review')}</h2>
      </header>
      {changes && (
        <section className="patch-review-scroll" aria-label={t('editor.reviewChanges')}>
          <AnswerDetails summary={summary} messageMarkdown={messageMarkdown} />
          {context && context.notes.length > 0 && <ReviewNotes notes={context.notes} />}
          {context?.reachability && (
            <ReachabilityView
              key="reachability"
              report={context.reachability}
              className="patch-review-reachability"
            />
          )}
          <ChangeList changes={changes} context={context} compact={compact} />
        </section>
      )}
      <form method="dialog" className="actions patch-review-actions">
        <Button type="submit" value="cancel">
          {t('editor.reviewCancel')}
        </Button>
        <Button type="submit" value="apply" appearance="primary">
          {compact
            ? t('editor.reviewApplyAll', { total: changes.length })
            : t('editor.reviewApply')}
        </Button>
      </form>
    </dialog>
  );
}

function ReviewNotes({ notes }: { notes: readonly ReviewNote[] }) {
  const { t } = useTranslation();
  function message(note: ReviewNote) {
    switch (note.kind) {
      case 'guardrail':
        return t(
          note.change === 'removed'
            ? 'editor.reviewNoteGuardrailRemoved'
            : 'editor.reviewNoteGuardrailChanged',
          { name: note.name, setting: note.setting },
        );
      case 'loopItem':
        return note.loop === null
          ? t('editor.reviewNoteLoopItemUnbound', { name: note.name })
          : t('editor.reviewNoteLoopItemChanged', { name: note.name, loop: note.loop });
      case 'variableOverlap':
        return note.mode.kind === 'self'
          ? t('editor.reviewNoteVariableOverlapSelf', {
              name: note.mode.name,
              repetitions: note.mode.repetitions,
              variable: note.variable,
            })
          : t('editor.reviewNoteVariableOverlapBranches', {
              loops: note.mode.loops.join(', '),
              variable: note.variable,
            });
      case 'runAfter':
        return t('editor.reviewNoteRunAfterChanged', {
          name: note.name,
          prerequisite: note.prerequisite,
          changes: [
            ...note.removed.map((status) => `−${status}`),
            ...note.added.map((status) => `+${status}`),
          ].join(', '),
        });
    }
  }
  return (
    <ul className="patch-review-notes">
      {notes.map((note) => {
        const text = message(note);
        return (
          <li key={`${note.path}:${text}`}>
            <Icon name="warning" />
            <span>{text}</span>
          </li>
        );
      })}
    </ul>
  );
}

export function ChangeList({
  changes,
  context,
  compact,
}: {
  changes: readonly PatchReviewChange[];
  context?: PatchReviewContext | undefined;
  compact: boolean;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase();
  const hasQuery = term.length > 0;
  const searchable = useMemo(
    () =>
      hasQuery
        ? changes.map((change) => ({
            change,
            texts: [change.path, JSON.stringify(change.before), JSON.stringify(change.after)].map(
              (text) => text?.toLowerCase(),
            ),
          }))
        : [],
    [changes, hasQuery],
  );
  const matches = hasQuery
    ? searchable
        .filter(({ texts }) => texts.some((text) => text?.includes(term)))
        .map(({ change }) => change)
    : changes;
  const renames = hasQuery ? [] : (context?.renames ?? []);
  const foldedPaths = new Set(renames.flatMap((rename) => [rename.beforePath, rename.afterPath]));
  const rows = matches.filter((change) => !foldedPaths.has(change.path));
  return (
    <>
      {compact && (
        <div className="patch-review-search">
          <Icon name="search" />
          <input
            type="search"
            aria-label={t('editor.reviewSearch')}
            placeholder={t('editor.reviewSearch')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <span aria-live="polite">
            {matches.length} / {changes.length}
          </span>
        </div>
      )}
      {rows.length > 0 && (
        <ul className="patch-review-list">
          {rows.map((change) => (
            <ChangeRow
              key={change.path}
              change={change}
              codepoints={context?.codepoints.get(change.path)}
              compact={compact}
            />
          ))}
        </ul>
      )}
      {renames.length > 0 && (
        <details className="patch-review-renames">
          <summary>
            <strong>{t('editor.reviewRenamedGroup', { count: renames.length })}</strong>
          </summary>
          <ul className="patch-review-list patch-review-rename-items">
            {renames.map((rename) => (
              <RenameRow key={rename.afterPath} rename={rename} />
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

function isShortValue(value: unknown) {
  return (
    (value === null || typeof value !== 'object') &&
    (typeof value !== 'string' || value.length <= 240)
  );
}

function diffValue(value: unknown, other: unknown) {
  const text = JSON.stringify(value, null, 2);
  if (
    typeof value !== 'string' ||
    typeof other !== 'string' ||
    !isShortValue(value) ||
    !isShortValue(other)
  )
    return text;
  const chars = Array.from(text);
  const compared = Array.from(JSON.stringify(other));
  const limit = Math.min(chars.length, compared.length);
  let start = 0;
  while (start < limit && chars[start] === compared[start]) start++;
  let end = 0;
  while (end < limit - start && chars.at(-1 - end) === compared.at(-1 - end)) end++;
  const stop = chars.length - end;
  return (
    <>
      {chars.slice(0, start).join('')}
      <mark>{chars.slice(start, stop).join('')}</mark>
      {chars.slice(stop).join('')}
    </>
  );
}

function pathParts(path: string) {
  return path
    .slice(1)
    .split('/')
    .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));
}

function ChangeValues({
  change,
}: {
  change: Pick<PatchReviewChange, 'before' | 'after' | 'kind'>;
}) {
  const { t } = useTranslation();
  return (
    <dl className="patch-review-values">
      {(['before', 'after'] as const).map((side) => {
        if (
          (side === 'before' && change.kind === 'added') ||
          (side === 'after' && change.kind === 'removed')
        )
          return null;
        const before = side === 'before';
        return (
          <div key={side} data-side={side}>
            <dt>
              <span aria-hidden="true">{before ? '−' : '+'}</span>
              {t(before ? 'editor.reviewBefore' : 'editor.reviewAfter')}
            </dt>
            <dd>
              <pre>
                <code>{diffValue(change[side], change[before ? 'after' : 'before'])}</code>
              </pre>
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function RenameRow({ rename }: { rename: ReviewRename }) {
  const [open, setOpen] = useState(false);
  const parts = pathParts(rename.afterPath);
  return (
    <li>
      <details open={open} onToggle={({ currentTarget }) => setOpen(currentTarget.open)}>
        <summary>
          {parts.length > 2 && (
            <span className="patch-review-parent">{parts.slice(0, -1).join(' / ')} / </span>
          )}
          <strong>
            {rename.beforeName} → {rename.afterName}
          </strong>
        </summary>
        {open && (
          <>
            <ChangeValues
              change={{ before: rename.before, after: rename.after, kind: 'changed' }}
            />
            <code className="patch-review-path">
              {rename.beforePath} → {rename.afterPath}
            </code>
          </>
        )}
      </details>
    </li>
  );
}

function ChangeRow({
  change,
  codepoints,
  compact,
}: {
  change: PatchReviewChange;
  codepoints: string | undefined;
  compact: boolean;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(
    () =>
      (!compact || change.connection || codepoints !== undefined) &&
      isShortValue(change.before) &&
      isShortValue(change.after),
  );
  const parts = pathParts(change.path);
  const field = parts.at(-1);
  const binding =
    change.connection &&
    parts.at(-3) === 'defaultValue' &&
    ['id', 'connectionName', 'connectionId'].includes(field ?? '');
  const label = binding
    ? t('editor.reviewBinding', { name: parts.at(-2) })
    : field || t('editor.reviewRoot');
  return (
    <li>
      <details open={expanded} onToggle={({ currentTarget }) => setExpanded(currentTarget.open)}>
        <summary>
          {compact && !binding && parts.length > 1 && (
            <span className="patch-review-parent">{parts.slice(0, -1).join(' / ')} / </span>
          )}
          <strong>{label}</strong>
          {change.connection && (
            <span className="patch-review-connection">
              <Icon name="flow" />
              {t('editor.reviewConnection')}
            </span>
          )}
          {codepoints !== undefined && (
            <span className="patch-review-codepoints">
              {t('editor.reviewCodepoints', { codes: codepoints })}
            </span>
          )}
          <span className="patch-review-kind" data-kind={change.kind}>
            {t(`editor.reviewKind.${change.kind}`)}
          </span>
        </summary>
        {expanded && (
          <>
            <ChangeValues change={change} />
            <code className="patch-review-path">{change.path || t('editor.reviewRoot')}</code>
          </>
        )}
      </details>
    </li>
  );
}
