import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ReachabilityItem, ReachabilityReport } from '../../../core/analysis.js';
import { Icon } from '../../Icons.js';
import './reachability.css';

const SECTIONS = [
  ['data', 'reachability.data'],
  ['controlOnly', 'reachability.controlOnly'],
  ['unreachable', 'reachability.unreachable'],
] as const;

function ReachabilityRow({
  item,
  internal = false,
}: {
  item: ReachabilityItem;
  internal?: boolean;
}) {
  const { t } = useTranslation();
  const meta = internal ? item.type : item.operationLabel;
  return (
    <li>
      <strong className="reachability-item-name">{item.name}</strong>
      <span className="reachability-badge" data-boundary={item.boundary}>
        {t(`reachability.boundary.${item.boundary}`)}
      </span>
      {meta && <code className="reachability-meta">{meta}</code>}
    </li>
  );
}

export function ReachabilityBody({ report }: { report: ReachabilityReport }) {
  const { t } = useTranslation();
  return (
    <div className="reachability-body">
      {(report.terminateChanged || report.hasDynamicReferences) && (
        <ul className="reachability-notes">
          {report.terminateChanged && (
            <li>
              <Icon name="warning" />
              <span>{t('reachability.noteTerminate')}</span>
            </li>
          )}
          {report.hasDynamicReferences && (
            <li>
              <Icon name="warning" />
              <span>{t('reachability.noteDynamic')}</span>
            </li>
          )}
        </ul>
      )}
      {SECTIONS.map(([key, labelKey]) => {
        const items = report[key];
        const highlighted = items.filter((item) => item.boundary !== 'internal');
        const internal = items.filter((item) => item.boundary === 'internal');
        const inlineInternal = internal.length > 0 && internal.length <= 4;
        return (
          <div key={key} className="reachability-section" data-reachability-group={key}>
            <h3 className="reachability-heading">{t(labelKey, { count: items.length })}</h3>
            {items.length === 0 ? (
              <p className="reachability-empty">{t('reachability.none')}</p>
            ) : (
              <>
                {(highlighted.length > 0 || inlineInternal) && (
                  <ul className="reachability-items">
                    {highlighted.map((item) => (
                      <ReachabilityRow key={item.pointer} item={item} />
                    ))}
                    {inlineInternal &&
                      internal.map((item) => (
                        <ReachabilityRow key={item.pointer} item={item} internal />
                      ))}
                  </ul>
                )}
                {internal.length > 4 && (
                  <details className="reachability-internal">
                    <summary>
                      <Icon name="chevronRight" />
                      <span>{t('reachability.internalCount', { count: internal.length })}</span>
                    </summary>
                    <ul className="reachability-items">
                      {internal.map((item) => (
                        <ReachabilityRow key={item.pointer} item={item} internal />
                      ))}
                    </ul>
                  </details>
                )}
              </>
            )}
          </div>
        );
      })}
      <p className="reachability-disclaimer">{t('reachability.disclaimer')}</p>
    </div>
  );
}

export function ReachabilityView({
  report,
  className,
}: {
  report: ReachabilityReport;
  className?: string | undefined;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const classes = ['reachability-disclosure', className].filter(Boolean).join(' ');
  return (
    <details className={classes} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <Icon name="chevronRight" />
        <span>{t('reachability.title')}</span>
      </summary>
      {open && <ReachabilityBody report={report} />}
    </details>
  );
}
