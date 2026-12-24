import { Button } from '@fluentui/react-components';
import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { pairActions } from '../../../core/analysis.js';
import {
  type ChangeKind,
  compareGraphs,
  type FlowGraph,
  graphFromAnalysis,
  projectGraph,
  visibleSelection,
} from '../../../core/graph.js';
import { hasTerminateChange } from '../../../core/patch-review.js';
import { Icon } from '../../Icons.js';
import type { GraphProps } from './Graph.js';
import { GraphDetails } from './GraphDetails.js';
import { GraphPicker } from './GraphPicker.js';
import { readGraphPreferences, saveGraphPreferences } from './preferences.js';
import './graph-controls.css';
import { GraphEngine } from './graph-engine.js';
import { graphIdentity } from './graph-layout.js';
import { type GraphMode, GraphRenderer, type GraphSide, type Scene } from './graph-renderer.js';

const placements = { left: 'panelLeft', bottom: 'panelBottom', hidden: 'eyeOff' } as const;
type Placement = keyof typeof placements;

function mayHaveRenamedActions(before: FlowGraph, after: FlowGraph) {
  const beforeIds = new Set(before.nodes.map((node) => node.id));
  const afterIds = new Set(after.nodes.map((node) => node.id));
  return (
    before.nodes.some((node) => node.kind !== 'branch' && !afterIds.has(node.id)) &&
    after.nodes.some((node) => node.kind !== 'branch' && !beforeIds.has(node.id))
  );
}
const changeIcons: Record<Exclude<ChangeKind, 'unchanged'>, ReactNode> = {
  added: '+',
  removed: '−',
  modified: <Icon name="edit" />,
  renamed: <Icon name="arrowRight" />,
};
const emptyChanges: ReadonlyMap<string, ChangeKind> = new Map();
const emptySet: ReadonlySet<string> = new Set();
const emptyCounterparts: ReadonlyMap<string, string> = new Map();
type Proposal = {
  base: FlowGraph;
  graph: FlowGraph;
  hidden: Set<string>;
  eligible: Set<string>;
  collapsed: ReadonlySet<string>;
  counterparts: ReadonlyMap<string, string>;
  key: string;
};
type Committed = { proposal: Proposal; mode: GraphMode; scenes: Scene[] };
type Selection = { id: string | null; side: GraphSide };

function GraphPanel({ controller, reveal, active }: GraphProps & { active: boolean }) {
  const { t } = useTranslation();
  const [preferences, setPreferences] = useState(readGraphPreferences);
  const [saved, setSaved] = useState(true);
  const placement = preferences.inspectorVisible ? preferences.inspectorPosition : 'hidden';
  function moveInspector(value: Placement) {
    const next = {
      inspectorVisible: value !== 'hidden',
      inspectorPosition: value === 'hidden' ? preferences.inspectorPosition : value,
    };
    setPreferences(next);
    setSaved(saveGraphPreferences(next));
  }
  const pendingFocus = useRef<string | null>(null);
  const first = useRef<HTMLDivElement>(null);
  const second = useRef<HTMLDivElement>(null);
  const engine = useRef<GraphEngine | null>(null);
  const renderer = useRef<GraphRenderer | null>(null);
  const [ready, setReady] = useState(0);
  const [preferredMode, setPreferredMode] = useState<GraphMode | null>(null);
  const [collapsed, setCollapsed] = useState({
    before: new Set<string>(),
    after: new Set<string>(),
  });
  const [selection, setSelection] = useState<Selection>({ id: null, side: 'after' });
  const selectionRef = useRef(selection);
  const [scene, setScene] = useState<Committed | null>(null);
  const sceneRef = useRef(scene);
  sceneRef.current = scene;
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  // ready is also the explicit retry epoch; neither canvas is recreated.
  const anchor = useRef<{ id: string; baseline: string } | null>(null);
  const handlers = useRef({
    choose: (_id: string, _side: GraphSide) => {},
    toggle: (_id: string) => {},
  });
  const label = useRef((branch: 'true' | 'false' | 'case' | 'default') => t(`graph.${branch}`));
  label.current = (branch) => t(`graph.${branch}`);
  // Keep the last scene and its inputs while the dialog is closed. Re-read
  // both snapshots when it opens so source spans and layout use current text.
  const snapshots = useRef<{
    before: typeof controller.originalAnalysis;
    after: typeof controller.analysis;
  } | null>(null);
  const beforeSnapshot = active ? controller.originalAnalysis : snapshots.current?.before;
  const afterSnapshot = active ? controller.analysis : snapshots.current?.after;
  useEffect(() => {
    if (active && beforeSnapshot && afterSnapshot)
      snapshots.current = { before: beforeSnapshot, after: afterSnapshot };
  }, [active, beforeSnapshot, afterSnapshot]);
  const before = useMemo(
    () => (beforeSnapshot ? graphFromAnalysis(beforeSnapshot) : null),
    [beforeSnapshot],
  );
  const after = useMemo(
    () => (afterSnapshot ? graphFromAnalysis(afterSnapshot) : null),
    [afterSnapshot],
  );
  const pairs = useMemo(
    () =>
      before &&
      after &&
      beforeSnapshot?.ok &&
      afterSnapshot?.ok &&
      mayHaveRenamedActions(before, after)
        ? pairActions(beforeSnapshot, afterSnapshot)
        : undefined,
    [before, after, beforeSnapshot, afterSnapshot],
  );
  const comparison = useMemo(
    () => (before && after ? compareGraphs(before, after, pairs) : null),
    [before, after, pairs],
  );
  const terminateChanged = useMemo(
    () =>
      beforeSnapshot?.ok && afterSnapshot?.ok
        ? hasTerminateChange(beforeSnapshot, afterSnapshot)
        : false,
    [beforeSnapshot, afterSnapshot],
  );
  const available = { before, after, compare: comparison };
  const mode: GraphMode =
    preferredMode && available[preferredMode]
      ? preferredMode
      : !after
        ? 'before'
        : comparison && comparison.mode !== 'identical'
          ? 'compare'
          : 'after';
  const proposal = useMemo<Proposal | null>(() => {
    const base = mode === 'compare' ? comparison?.union : mode === 'before' ? before : after;
    if (!base) return null;
    const state = mode === 'compare' ? emptySet : collapsed[mode];
    const projected = projectGraph(base, state);
    return {
      base,
      ...projected,
      collapsed: state,
      counterparts:
        mode === 'compare' ? (comparison?.counterparts ?? emptyCounterparts) : emptyCounterparts,
      key: `${graphIdentity(base)}:${JSON.stringify([...projected.hidden].sort())}`,
    };
  }, [mode, before, after, comparison, collapsed]);
  const stale = !scene || scene.proposal !== proposal || scene.mode !== mode;
  const select = (value: Selection) => {
    selectionRef.current = value;
    setSelection(value);
  };
  function findNode(id: string) {
    if (!proposal || stale) return;
    const side =
      mode === 'before' || (mode === 'compare' && !after?.nodes.some((node) => node.id === id))
        ? 'before'
        : 'after';
    pendingFocus.current = id;
    if (mode !== 'compare' && proposal.hidden.has(id)) {
      const parents = new Map(proposal.base.nodes.map((node) => [node.id, node.parent]));
      const next = new Set(collapsed[mode]);
      for (let parent = parents.get(id); parent; parent = parents.get(parent)) next.delete(parent);
      setCollapsed({ ...collapsed, [mode]: next });
    }
    select({ id, side });
  }
  handlers.current = {
    choose: (id, side) => {
      if (!stale) select({ id, side });
    },
    toggle: (id) => {
      const visible = sceneRef.current;
      if (
        mode === 'compare' ||
        !visible ||
        visible.mode !== mode ||
        !proposal ||
        !visible.proposal.eligible.has(id) ||
        graphIdentity(proposal.base) !== graphIdentity(visible.proposal.base)
      )
        return;
      anchor.current = { id, baseline: graphIdentity(proposal.base) };
      setCollapsed((current) => {
        const next = new Set(current[mode]);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return { ...current, [mode]: next };
      });
    },
  };

  // The controller is this view's lifetime owner. Locale, selection, panel
  // width and ordinary React renders never recreate either canvas instance.
  useEffect(() => {
    if (!first.current || !second.current) return;
    const localEngine = new GraphEngine();
    const localRenderer = new GraphRenderer(
      [first.current, second.current],
      (id, side) => handlers.current.choose(id, side),
      (id) => handlers.current.toggle(id),
    );
    engine.current = localEngine;
    renderer.current = localRenderer;
    setReady((value) => value + 1);
    return () => {
      localEngine.dispose();
      localRenderer.dispose();
      engine.current = null;
      renderer.current = null;
    };
  }, []);

  useEffect(() => {
    if (!active || !ready) return;
    if (!proposal) {
      setScene(null);
      setLoading(false);
      setFailed(false);
      return;
    }
    if (sceneRef.current?.proposal === proposal && sceneRef.current.mode === mode) {
      setLoading(false);
      setFailed(false);
      return;
    }
    let alive = true;
    setLoading(true);
    setFailed(false);
    void Promise.resolve()
      .then(() => engine.current?.request(proposal.key, proposal.graph, proposal.hidden.size === 0))
      .then((layout) => {
        if (!alive || !layout || !renderer.current) return;
        const id = visibleSelection(proposal.base, proposal.hidden, selectionRef.current.id);
        const side: GraphSide =
          mode === 'before'
            ? 'before'
            : mode === 'after'
              ? 'after'
              : id && !after?.nodes.some((node) => node.id === id)
                ? 'before'
                : selectionRef.current.side;
        const make = (side: GraphSide): Scene => ({
          graph: proposal.graph,
          present:
            mode === 'compare'
              ? ((side === 'before' ? before : after) as FlowGraph)
              : proposal.graph,
          layout,
          changes: comparison?.nodeChanges ?? emptyChanges,
          edgeChanges: comparison?.edgeChanges ?? emptyChanges,
          eligible: proposal.eligible,
          collapsed: proposal.collapsed,
          side,
        });
        const scenes = mode === 'compare' ? [make('before'), make('after')] : [make(mode)];
        const anchored =
          anchor.current?.baseline === graphIdentity(proposal.base) ? anchor.current.id : null;
        renderer.current.setScenes(mode, scenes, label.current, id, anchored);
        anchor.current = null;
        selectionRef.current = { id, side };
        setSelection({ id, side });
        setScene({ proposal, mode, scenes });
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (!alive || (error instanceof DOMException && error.name === 'AbortError')) return;
        setLoading(false);
        setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [proposal, mode, before, after, comparison, active, ready]);

  useEffect(() => {
    renderer.current?.present((branch) => t(`graph.${branch}`), selection.id);
  }, [selection.id, t]);

  useEffect(() => {
    if (!active || stale || !pendingFocus.current) return;
    if (pendingFocus.current === selection.id) renderer.current?.focus(selection.id);
    pendingFocus.current = null;
  }, [active, stale, selection]);

  const options = useMemo(
    () => scene?.proposal.graph.nodes.filter((node) => node.kind !== 'branch') ?? [],
    [scene],
  );
  const selectedSide = scene?.scenes.find((candidate) => candidate.side === selection.side);
  const selected =
    selectedSide?.present.nodes.find((node) => node.id === selection.id) ??
    options.find((node) => node.id === selection.id);
  const counterpart = (side: GraphSide) => {
    if (!selection.id || !scene) return undefined;
    const graph =
      scene.mode === 'compare'
        ? scene.scenes.find((candidate) => candidate.side === side)?.present
        : side === scene.mode
          ? scene.proposal.graph
          : undefined;
    const renamedId = scene.proposal.counterparts.get(selection.id);
    return (
      graph?.nodes.find((node) => node.id === selection.id) ??
      graph?.nodes.find((node) => node.id === renamedId)
    );
  };
  const jump = (side: GraphSide) => {
    const node = counterpart(side);
    if (!stale && !loading && node?.span) reveal(side, node.span);
  };
  const status =
    selectedSide?.changes.get(selection.id ?? '') ??
    scene?.scenes[0]?.changes.get(selection.id ?? '') ??
    'unchanged';
  const showInspector = !!selected && placement !== 'hidden';
  const sides = scene?.scenes.map((item) => item.side) ?? [];
  const jumpControl = (side: GraphSide) => {
    const title = t(side === 'before' ? 'graph.sourceBefore' : 'graph.sourceAfter');
    return (
      <button
        type="button"
        key={side}
        title={title}
        aria-label={title}
        disabled={stale || loading || controller.busy || !counterpart(side)?.span}
        onClick={() => jump(side)}
      >
        <Icon name="code" />
        {mode === 'compare' ? t(`graph.${side}`) : 'JSON'}
      </button>
    );
  };
  const editableTarget =
    controller.document.capability !== 'draft' ? counterpart('after') : undefined;
  const canLockScope =
    !!editableTarget && editableTarget.kind !== 'trigger' && editableTarget.kind !== 'branch';
  const isLocked = canLockScope && controller.isScopeLocked(editableTarget.id);
  const lockLabel = editableTarget
    ? t(isLocked ? 'scope.unlockTarget' : 'scope.lockTarget', { name: editableTarget.name })
    : '';
  const canCollapse =
    scene?.mode !== 'compare' && selected && scene?.proposal.eligible.has(selected.id);
  const isCollapsed = !!selected && scene?.proposal.collapsed.has(selected.id);
  const toggleLabel = t(isCollapsed ? 'graph.expand' : 'graph.collapse');
  const selectionTools = selected && (
    <>
      {canLockScope && (
        <button
          type="button"
          title={lockLabel}
          aria-label={lockLabel}
          aria-pressed={isLocked}
          disabled={stale || loading || controller.busy}
          onClick={() => controller.toggleScopeLock(editableTarget.id)}
        >
          <Icon name={isLocked ? 'lockClosed' : 'lockOpen'} />
        </button>
      )}
      {canCollapse && (
        <button
          type="button"
          title={toggleLabel}
          aria-label={toggleLabel}
          aria-expanded={!isCollapsed}
          disabled={stale}
          onClick={() => handlers.current.toggle(selected.id)}
        >
          <Icon name={isCollapsed ? 'chevronDown' : 'chevronUp'} />
        </button>
      )}
      <button
        type="button"
        title={t('graph.clear')}
        aria-label={t('graph.clear')}
        onClick={() => select({ id: null, side: selection.side })}
      >
        <Icon name="dismiss" />
      </button>
    </>
  );
  const invalidSide = !after ? 'after' : !before ? 'before' : null;
  const invalidSnapshot = invalidSide === 'after' ? afterSnapshot : beforeSnapshot;
  const path = invalidSnapshot?.ok ? invalidSnapshot.graphIssue : null;
  const span = invalidSnapshot?.ok && path ? invalidSnapshot.source.values.get(path) : null;
  return (
    <section className="graph-content" aria-label={t('graph.title')}>
      <div className="graph-toolbar">
        <fieldset className="graph-mode" aria-label={t('graph.mode')}>
          {(['before', 'after', 'compare'] as const).map((value) => (
            <label key={value}>
              <input
                type="radio"
                name="graph-mode"
                value={value}
                checked={!!proposal && mode === value}
                disabled={!available[value]}
                onChange={() => {
                  anchor.current = null;
                  setPreferredMode(value);
                }}
              />
              <span>{t(`graph.${value}`)}</span>
            </label>
          ))}
        </fieldset>
        <GraphPicker
          nodes={proposal?.base.nodes ?? []}
          hidden={proposal?.hidden ?? emptySet}
          selected={selected}
          disabled={stale || !options.length}
          choose={findNode}
        />
        {loading && <span role="status">{t('graph.loading')}</span>}
        {!saved && <span role="status">{t('graph.unsaved')}</span>}
        <div className="graph-dock">
          {placement === 'hidden' && selected && (
            <div className="graph-actions">
              {sides.map(jumpControl)}
              {selectionTools}
            </div>
          )}
          <div className="graph-actions graph-positions">
            {(['left', 'bottom', 'hidden'] as const).map((value) => (
              <button
                type="button"
                key={value}
                aria-label={t(`graph.${value}`)}
                title={t(`graph.${value}`)}
                aria-pressed={placement === value}
                onClick={() => moveInspector(value)}
              >
                <Icon name={placements[value]} />
              </button>
            ))}
          </div>
        </div>
      </div>
      {invalidSide && (
        <div className="graph-issue" role="status">
          <Icon name="warning" />
          {proposal && <strong>{t(`graph.${invalidSide}`)}</strong>}
          {t(path ? 'graph.invalidStructure' : 'graph.unavailable')}
          {span && (
            <button
              type="button"
              onClick={() => reveal(invalidSide, span)}
              title={t(invalidSide === 'after' ? 'graph.sourceAfter' : 'graph.sourceBefore')}
            >
              <code>{path}</code>
            </button>
          )}
        </div>
      )}
      {failed && (
        <p role="alert">
          {t('graph.failed')}{' '}
          <Button onClick={() => setReady((value) => value + 1)}>{t('graph.retry')}</Button>
        </p>
      )}
      {!stale && !options.length && <p>{t('graph.empty')}</p>}
      <div
        hidden={!proposal}
        data-placement={showInspector ? placement : 'hidden'}
        style={{ visibility: scene?.proposal.base !== proposal?.base ? 'hidden' : undefined }}
        className={`graph-workbench${stale ? ' graph-stale' : ''}`}
      >
        <div className={`graph-canvases${mode === 'compare' ? ' graph-compare' : ''}`}>
          <div className="graph-pane">
            {mode === 'compare' && <h2>{t('graph.before')}</h2>}
            <div
              className="graph-canvas"
              role="img"
              aria-label={t(mode === 'after' ? 'graph.afterCanvas' : 'graph.beforeCanvas')}
              ref={first}
            />
          </div>
          <div className="graph-pane" hidden={mode !== 'compare'}>
            <h2>{t('graph.after')}</h2>
            <div
              className="graph-canvas"
              role="img"
              aria-label={t('graph.afterCanvas')}
              ref={second}
            />
          </div>
          <fieldset
            className="graph-viewport-controls"
            aria-label={t('graph.controls')}
            disabled={!scene || stale}
          >
            <button
              type="button"
              aria-label={t('graph.zoomIn')}
              title={t('graph.zoomIn')}
              onClick={() => renderer.current?.zoom(1.2)}
            >
              <Icon name="zoomIn" />
            </button>
            <button
              type="button"
              aria-label={t('graph.zoomOut')}
              title={t('graph.zoomOut')}
              onClick={() => renderer.current?.zoom(1 / 1.2)}
            >
              <Icon name="zoomOut" />
            </button>
            <button
              type="button"
              aria-label={t('graph.fit')}
              title={t('graph.fit')}
              onClick={() => renderer.current?.fit()}
            >
              <Icon name="fit" />
            </button>
            <button
              type="button"
              aria-label={t('graph.reset')}
              title={t('graph.reset')}
              onClick={() => renderer.current?.reset()}
            >
              <Icon name="resetZoom" />
            </button>
          </fieldset>
        </div>
        {showInspector && (
          <aside key={selected.id} className="graph-inspector" aria-label={t('graph.inspector')}>
            <div className="graph-inspector-title">
              <strong>{selected.name}</strong>
              <div className="graph-actions">
                {mode !== 'compare' && sides.map(jumpControl)}
                {selectionTools}
              </div>
            </div>
            {status !== 'unchanged' && (
              <div className={`graph-change graph-${status}`}>
                {changeIcons[status]} {t(`graph.${status}`)}
              </div>
            )}
            <div className="graph-properties">
              {sides.map((side) => {
                const node = counterpart(side);
                const sideSnapshot =
                  side === 'before'
                    ? beforeSnapshot?.ok
                      ? beforeSnapshot
                      : undefined
                    : afterSnapshot?.ok
                      ? afterSnapshot
                      : undefined;
                return (
                  <div key={side} className="graph-detail-side">
                    {mode === 'compare' && <div className="graph-actions">{jumpControl(side)}</div>}
                    {node ? (
                      <GraphDetails
                        node={node}
                        snapshot={sideSnapshot}
                        terminateChanged={side === 'after' && terminateChanged}
                      />
                    ) : (
                      <p>{t('graph.absent')}</p>
                    )}
                  </div>
                );
              })}
            </div>
          </aside>
        )}
      </div>
    </section>
  );
}

export default memo(
  GraphPanel,
  (previous, next) => !previous.active && !next.active && previous.controller === next.controller,
);
