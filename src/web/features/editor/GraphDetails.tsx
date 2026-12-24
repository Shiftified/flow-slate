import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type Analysis, analyzeReachability } from '../../../core/analysis.js';
import { isRecord } from '../../../core/definition.js';
import { expressionRanges } from '../../../core/expression-references.js';
import type { GraphNode } from '../../../core/graph.js';
import { Icon } from '../../Icons.js';
import { ReachabilityBody } from './ReachabilityView.js';
import './graph-details.css';

type Field = readonly [label: string, value: unknown];

function present(value: unknown) {
  return value !== undefined && value !== '' && (!isRecord(value) || Object.keys(value).length > 0);
}

function Value({ value, literal = false }: { value: unknown; literal?: boolean }) {
  if (Array.isArray(value) || isRecord(value)) {
    const data = JSON.stringify(value);
    return data.length <= 90 ? (
      <code>{data}</code>
    ) : (
      <pre>
        <code>{JSON.stringify(value, null, 2)}</code>
      </pre>
    );
  }
  return (
    <code>
      {!literal && typeof value === 'string' && value !== '' ? value : JSON.stringify(value)}
    </code>
  );
}

function Fields({
  fields,
  technical = false,
  literal = false,
}: {
  fields: Field[];
  technical?: boolean;
  literal?: boolean;
}) {
  return (
    <dl className="graph-node-fields">
      {fields.map(([label, value]) => (
        <div key={label}>
          <dt>{technical ? <code>{label}</code> : label}</dt>
          <dd>
            <Value value={value} literal={literal} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

function collectExpressions(value: unknown, expressions: Set<string>, depth = 0) {
  if (depth > 20) return;
  if (typeof value === 'string') {
    if (expressionRanges(value).ranges.length) expressions.add(value);
  } else if (Array.isArray(value) || isRecord(value)) {
    for (const item of Object.values(value)) collectExpressions(item, expressions, depth + 1);
  }
}

function RawJson({ raw }: { raw: unknown }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <details className="graph-node-raw" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <Icon name="chevronRight" />
        {t('graph.details')}
      </summary>
      {open && (
        <pre>
          <code>{JSON.stringify(raw, null, 2)}</code>
        </pre>
      )}
    </details>
  );
}

function GraphReachability({
  snapshot,
  originPointer,
  terminateChanged,
}: {
  snapshot: Analysis;
  originPointer: string;
  terminateChanged: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const report = useMemo(
    () => (open ? analyzeReachability(snapshot, [originPointer], { terminateChanged }) : null),
    [open, snapshot, originPointer, terminateChanged],
  );
  return (
    <details
      className="graph-node-raw graph-node-reachability"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <Icon name="chevronRight" />
        {t('reachability.title')}
      </summary>
      {open && report && <ReachabilityBody report={report} />}
    </details>
  );
}

export function GraphDetails({
  node,
  snapshot,
  terminateChanged,
}: {
  node: GraphNode;
  snapshot?: Analysis | undefined;
  terminateChanged?: boolean | undefined;
}) {
  const { t } = useTranslation();
  const raw = isRecord(node.raw) ? node.raw : {};
  const inputs = isRecord(raw.inputs) ? raw.inputs : null;
  const host = isRecord(inputs?.host) ? inputs.host : null;
  const operation = typeof host?.operationId === 'string' ? host.operationId : '';
  const parameters = isRecord(inputs?.parameters) ? Object.entries(inputs.parameters) : [];
  const inputFields = inputs
    ? Object.entries(inputs).filter(
        ([key]) =>
          !(key === 'host' && (node.connector || operation)) &&
          !(key === 'parameters' && parameters.length),
      )
    : [];
  const identity: Field[] = [
    [t('graph.type'), node.kind === 'branch' ? undefined : node.type || t('graph.unknown')],
    [t('graph.connector'), node.connector],
    [t('graph.detailOperation'), operation],
  ];
  const settings: Field[] = [
    [
      t(node.type === 'Switch' ? 'graph.detailSwitchValue' : 'graph.detailCondition'),
      raw.expression,
    ],
    [t('graph.detailLoopItems'), raw.foreach],
    [t('graph.detailLoopLimit'), raw.limit],
    [t('graph.detailTriggerConditions'), raw.conditions],
    [t('graph.detailSplitOn'), raw.splitOn],
    [t('graph.detailCaseValue'), raw.case],
  ];
  const recurrence = isRecord(raw.recurrence) ? Object.entries(raw.recurrence) : [];
  const dependencies: Field[] = isRecord(raw.runAfter)
    ? Object.entries(raw.runAfter).map(([name, statuses]) => [
        name,
        Array.isArray(statuses) && statuses.length ? statuses.join(', ') : statuses,
      ])
    : [];
  const expressions = new Set<string>();
  if (inputs || Array.isArray(raw.inputs)) collectExpressions(raw.inputs, expressions);
  collectExpressions(raw.recurrence, expressions);
  const identityFields = identity.filter(([, value]) => present(value));
  const executionFields = settings.filter(
    ([, value]) => present(value) && (!Array.isArray(value) || value.length > 0),
  );
  const source: Field[] = [[t('graph.detailPath'), node.id]];
  if (typeof host?.apiId === 'string' && host.apiId !== node.connector) {
    source.push([t('graph.detailApiId'), host.apiId]);
  }

  return (
    <div className="graph-node-details">
      {identityFields.length > 0 && <Fields fields={identityFields} />}
      {typeof raw.description === 'string' && raw.description.trim() && (
        <p className="graph-node-description">{raw.description}</p>
      )}
      {parameters.length > 0 && (
        <div className="graph-node-section">
          <h3>
            <Icon name="list" />
            {t('graph.detailParameters')}
          </h3>
          <Fields fields={parameters} technical literal />
        </div>
      )}
      {(inputFields.length > 0 || (!inputs && raw.inputs !== undefined)) && (
        <div className="graph-node-section">
          <h3>
            <Icon name="list" />
            {t('graph.detailInputs')}
          </h3>
          {inputs ? (
            <Fields fields={inputFields} technical literal />
          ) : (
            <Value value={raw.inputs} literal />
          )}
        </div>
      )}
      {recurrence.length > 0 && (
        <div className="graph-node-section">
          <h3>
            <Icon name="clock" />
            {t('graph.detailRecurrence')}
          </h3>
          <Fields fields={recurrence} technical literal />
        </div>
      )}
      {executionFields.length > 0 && (
        <div className="graph-node-section graph-node-conditions">
          <Fields fields={executionFields} literal />
        </div>
      )}
      {expressions.size > 0 && (
        <div className="graph-node-section">
          <h3>
            <span aria-hidden="true" className="graph-node-function">
              ƒx
            </span>
            {t('graph.detailExpressions')}
          </h3>
          <ul className="graph-node-expressions">
            {[...expressions].map((value) => (
              <li key={value}>
                <code>{value}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
      {dependencies.length > 0 && (
        <div className="graph-node-section">
          <h3>
            <Icon name="flow" />
            {t('graph.detailRunAfter')}
          </h3>
          <Fields fields={dependencies} technical />
        </div>
      )}
      <div className="graph-node-section graph-node-source">
        <Fields fields={source} />
      </div>
      {snapshot && node.kind !== 'branch' && (
        <GraphReachability
          key={`reach-${node.id}`}
          snapshot={snapshot}
          originPointer={node.id}
          terminateChanged={Boolean(terminateChanged)}
        />
      )}
      <RawJson key={node.id} raw={node.raw} />
    </div>
  );
}
