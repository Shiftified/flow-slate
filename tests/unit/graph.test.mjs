import assert from 'node:assert/strict';
import test from 'node:test';
import ELK from 'elkjs/lib/elk.bundled.js';
import { analyzeDefinition, pairActions } from '../../.cache/node/core/analysis.js';
import {
  compareGraphs,
  graphFromAnalysis,
  projectGraph,
  visibleSelection,
} from '../../.cache/node/core/graph.js';
import {
  graphIdentity,
  graphLabels,
  layoutGraph,
} from '../../.cache/node/web/features/editor/graph-layout.js';

function definition() {
  return {
    $schema: 'x',
    contentVersion: '1',
    triggers: { Start: { type: 'Request' } },
    actions: {
      Scope: {
        type: 'Scope',
        actions: {
          Decide: {
            type: 'If',
            expression: { equals: [true, true] },
            actions: {
              Nested: {
                type: 'Scope',
                actions: {
                  Compose: { type: 'Compose', inputs: 'before' },
                  Follow: {
                    type: 'Compose',
                    inputs: 'second',
                    runAfter: { Compose: ['Succeeded'] },
                  },
                },
              },
              Switch: {
                type: 'Switch',
                expression: 1,
                runAfter: { Nested: ['Succeeded'] },
                cases: {
                  '名前/~': {
                    case: 1,
                    actions: {
                      Deep: {
                        type: 'If',
                        actions: { Leaf: { type: 'Compose', inputs: 1 } },
                        else: { actions: {} },
                      },
                    },
                  },
                  Empty: { case: 2, actions: {} },
                },
                default: { actions: {} },
              },
            },
            else: {
              actions: {
                Alternative: {
                  type: 'FutureOperation',
                  inputs: { actions: { Fake: { type: 'Compose' } } },
                },
              },
            },
          },
          Next: {
            type: 'Compose',
            inputs: { actions: { Fake: { type: 'Compose' } } },
            runAfter: { Decide: ['Succeeded'] },
          },
        },
      },
      Finish: { type: 'Compose', inputs: 'end', runAfter: { Scope: ['Succeeded'] } },
    },
  };
}
const graphOf = (value) =>
  graphFromAnalysis(analyzeDefinition(typeof value === 'string' ? value : JSON.stringify(value)));
const comparePaired = (beforeValue, afterValue) => {
  const [before, after] = [beforeValue, afterValue].map((value) =>
    analyzeDefinition(JSON.stringify(value)),
  );
  return compareGraphs(
    graphFromAnalysis(before),
    graphFromAnalysis(after),
    pairActions(before, after),
  );
};
const prefix = '/actions/Scope/actions/Decide/actions';
const nested = `${prefix}/Nested`;
const compose = `${nested}/actions/Compose`;

test('diagram projection owns no second executable walk and preserves source identities', () => {
  const text = JSON.stringify(definition(), null, 2);
  const analysis = analyzeDefinition(text);
  const graph = graphFromAnalysis(analysis);
  assert.equal(
    graph.nodes.filter((node) => node.kind !== 'branch' && node.kind !== 'trigger').length,
    analysis.actions.length,
  );
  for (const action of analysis.actions) {
    const node = graph.nodes.find((node) => node.id === action.pointer);
    assert.ok(node);
    assert.equal(JSON.parse(text.slice(node.span.start, node.span.end)), action.name);
    assert.equal(node.raw, action.value);
  }
  assert.equal(
    graph.nodes.some((node) => node.name === 'Fake'),
    false,
  );
  assert.equal(graph.nodes.find((node) => node.name === 'Alternative').type, 'FutureOperation');
  assert.equal(graph.nodes.find((node) => node.id === nested).parent, `${prefix}`);
  assert.equal(
    graph.nodes.find((node) => node.name === 'Alternative').parent,
    '/actions/Scope/actions/Decide/else',
  );
  const branch = graph.nodes.find((node) => node.kind === 'branch' && node.name === '名前/~');
  assert.equal(branch.id, `${prefix}/Switch/cases/名前~1~0`);
  assert.equal(graph.nodes.find((node) => node.name === 'Deep').parent, branch.id);
  assert.equal(graph.edges.filter((edge) => edge.source === '/triggers/Start').length, 1);
  const empty = graphOf({ $schema: 'x', contentVersion: '1', triggers: {}, actions: {} });
  assert.deepEqual(empty, { nodes: [], edges: [] });
  assert.equal(graphOf('{'), null);
});

test('malformed execution data points back to the source instead of drawing normal routes or empty branches', () => {
  for (const [actions, path, badValue] of [
    [{ B: { runAfter: [] } }, '/actions/B/runAfter', []],
    [{ A: {}, B: { runAfter: { A: 'Succeeded' } } }, '/actions/B/runAfter/A', 'Succeeded'],
    [{ A: {}, B: { runAfter: { A: [] } } }, '/actions/B/runAfter/A', []],
    [{ A: {}, B: { runAfter: { A: [' '] } } }, '/actions/B/runAfter/A', [' ']],
    [{ B: { runAfter: { 'a/b~': [null] } } }, '/actions/B/runAfter/a~1b~0', [null]],
    [{ B: { type: 'If', actions: [] } }, '/actions/B/actions', []],
    [{ B: { type: 'If', else: false } }, '/actions/B/else', false],
    [{ B: { type: 'Switch', cases: { C: null } } }, '/actions/B/cases/C', null],
    [{ B: { type: 'Scope', actions: { Bad: 42 } } }, '/actions/B/actions/Bad', 42],
  ]) {
    const text = JSON.stringify({ ...definition(), actions });
    const snapshot = analyzeDefinition(text);
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.graphIssue, path);
    const span = snapshot.source.values.get(path);
    assert.deepEqual(JSON.parse(text.slice(span.start, span.end)), badValue);
    assert.equal(graphFromAnalysis(snapshot), null);
  }
  assert.equal(graphOf({ ...definition(), triggers: { Bad: false } }), null);
  assert.ok(
    graphOf({
      ...definition(),
      actions: { Future: { type: 'Custom', inputs: { runAfter: 1 }, actions: [] } },
    }),
  );
});

test('comparison ignores JSON formatting, retains added and removed identities and preserves union containers', () => {
  const value = definition();
  const before = graphOf(value);
  const formatted = graphOf(JSON.stringify(value, null, 4));
  const same = compareGraphs(before, formatted);
  assert.equal(same.mode, 'identical');
  assert.ok([...same.nodeChanges.values()].every((change) => change === 'unchanged'));
  assert.equal(graphIdentity(before), graphIdentity(formatted));
  const changed = structuredClone(value);
  changed.actions.Scope.actions.Decide.actions.Nested.actions.Compose.inputs = 'after';
  changed.actions.Renamed = changed.actions.Finish;
  delete changed.actions.Finish;
  const diff = comparePaired(value, changed);
  assert.equal(diff.nodeChanges.get(compose), 'modified');
  assert.equal(diff.nodeChanges.get('/actions/Scope'), 'modified');
  assert.equal(diff.nodeChanges.get('/actions/Finish'), 'renamed');
  assert.equal(diff.nodeChanges.get('/actions/Renamed'), 'renamed');
  assert.equal(diff.counterparts.get('/actions/Finish'), '/actions/Renamed');
  assert.equal(diff.counterparts.get('/actions/Renamed'), '/actions/Finish');
  assert.equal(new Set(diff.union.nodes.map((node) => node.id)).size, diff.union.nodes.length);
  assert.ok(diff.union.nodes.some((node) => node.id === '/actions/Finish'));
  assert.ok(diff.union.nodes.some((node) => node.id === '/actions/Renamed'));
  const replaced = structuredClone(value);
  replaced.actions.Scope = { type: 'Compose', inputs: 'replaced a container' };
  const after = graphOf(replaced);
  const replacement = compareGraphs(before, after);
  assert.equal(
    replacement.union.nodes.find((node) => node.id === '/actions/Scope').kind,
    'container',
  );
  assert.equal(after.nodes.find((node) => node.id === '/actions/Scope').kind, 'action');
  assert.equal(after.nodes.find((node) => node.id === '/actions/Scope').type, 'Compose');
  assert.equal(replacement.nodeChanges.get('/actions/Scope'), 'modified');
});

test('pure renames carry their edges and branches while real additions and removals stay distinct', () => {
  const flow = (prefix, extra) => ({
    ...definition(),
    actions: {
      Start: { type: 'Compose', inputs: 'start' },
      [`${prefix}_If`]: {
        type: 'If',
        expression: '@equals(1, 1)',
        runAfter: { Start: ['Succeeded'] },
        actions: { Yes: { type: 'Compose', inputs: 'yes' } },
        else: { actions: {} },
      },
      [`${prefix}_Switch`]: {
        type: 'Switch',
        expression: 1,
        runAfter: { [`${prefix}_If`]: ['Failed', 'Succeeded'] },
        cases: { 'A/B': { case: 1, actions: {} } },
        default: { actions: {} },
      },
      ...extra,
    },
  });
  const before = flow('010', { Gone: { type: 'Compose', inputs: 'gone' } });
  const after = flow('020', { Fresh: { type: 'Http', inputs: 'fresh' } });
  const { nodeChanges, edgeChanges, counterparts, union, mode } = comparePaired(before, after);
  for (const suffix of [
    '_If',
    '_If/actions',
    '_If/actions/Yes',
    '_If/else',
    '_Switch',
    '_Switch/cases/A~1B',
    '_Switch/default',
  ]) {
    const [from, to] = [`/actions/010${suffix}`, `/actions/020${suffix}`];
    assert.equal(counterparts.get(from), to);
    assert.equal(counterparts.get(to), from);
    assert.equal(nodeChanges.get(from), 'renamed');
    assert.equal(nodeChanges.get(to), 'renamed');
    assert.ok([from, to].every((id) => union.nodes.some((node) => node.id === id)));
  }
  assert.equal(nodeChanges.get('/actions/Gone'), 'removed');
  assert.equal(nodeChanges.get('/actions/Fresh'), 'added');
  assert.equal(nodeChanges.get('/actions/Start'), 'unchanged');
  assert.equal(mode, 'structure');
  for (const edge of union.edges) {
    const renamed = counterparts.has(edge.source) || counterparts.has(edge.target);
    const expected = renamed
      ? 'renamed'
      : edge.target === '/actions/Gone'
        ? 'removed'
        : edge.target === '/actions/Fresh'
          ? 'added'
          : 'unchanged';
    assert.equal(edgeChanges.get(edge.id), expected, edge.id);
  }
  const rewired = flow('020');
  rewired.actions['020_Switch'].runAfter['020_If'] = ['Succeeded'];
  const partial = comparePaired(flow('010'), rewired);
  assert.equal(partial.nodeChanges.get('/actions/020_If'), 'renamed');
  assert.equal(partial.nodeChanges.get('/actions/020_Switch'), 'added');
  const edge = partial.union.edges.find(({ target }) => target === '/actions/020_Switch');
  assert.equal(partial.edgeChanges.get(edge.id), 'added');
  const unpaired = compareGraphs(graphOf(before), graphOf(after));
  assert.equal(unpaired.counterparts.size, 0);
  assert.equal(unpaired.nodeChanges.get('/actions/010_If'), 'removed');
  assert.equal(unpaired.nodeChanges.get('/actions/020_If'), 'added');
});

test('collapse identities follow visible projections and never resurrect hidden selections', () => {
  const graph = graphOf(definition());
  const outer = '/actions/Scope';
  const collapsed = projectGraph(graph, new Set([outer]));
  const latent = projectGraph(graph, new Set([outer, nested]));
  assert.deepEqual(collapsed.hidden, latent.hidden);
  assert.equal(graphIdentity(collapsed.graph), graphIdentity(latent.graph));
  assert.equal(visibleSelection(graph, collapsed.hidden, compose), outer);
  const expandedOuter = projectGraph(graph, new Set([nested]));
  assert.equal(expandedOuter.hidden.has(nested), false);
  assert.equal(expandedOuter.hidden.has(compose), true);
  assert.equal(visibleSelection(graph, expandedOuter.hidden, compose), nested);
  assert.equal(visibleSelection(graph, expandedOuter.hidden, outer), outer);
  const { eligible } = collapsed;
  assert.equal(eligible.has('/actions/Finish'), false);
  assert.equal(eligible.has(`${prefix}/Switch/cases/Empty`), false);
  assert.equal(eligible.has(nested), true);
  assert.equal(
    latent.graph.edges.some(
      (edge) => latent.hidden.has(edge.source) || latent.hidden.has(edge.target),
    ),
    false,
  );
});

test('branch-local runAfter targets do not become cross-branch edges', () => {
  const value = {
    $schema: 'x',
    contentVersion: '1',
    triggers: {},
    actions: {
      If: {
        type: 'If',
        actions: { A: { type: 'Compose' } },
        else: { actions: { B: { type: 'Compose', runAfter: { A: ['Succeeded'] } } } },
      },
    },
  };
  const snapshot = analyzeDefinition(JSON.stringify(value));
  assert.ok(snapshot.issues.some((issue) => issue.code === 'RUN_AFTER_TARGET_MISSING'));
  const graph = graphFromAnalysis(snapshot);
  assert.equal(
    graph.edges.some((edge) => edge.source.endsWith('/A') && edge.target.endsWith('/B')),
    false,
  );
});

test('the canvas wraps long identifiers at separators while retaining every character', () => {
  const name = 'Compile_Approval_Record_';
  const graph = graphOf({ ...definition(), actions: { [name]: { type: 'Compose' } } });
  const label = graphLabels(graph, (text) => [...text].length * 8).get(`/actions/${name}`);
  assert.equal(label.label, 'Compile_Approval_\nRecord_');
});

async function place(graph) {
  const engine = new ELK();
  return layoutGraph(
    graph,
    graphLabels(graph, (text) => [...text].length * 8),
    (input) => engine.layout(input),
  );
}
function verifyGeometry(graph, layout) {
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  for (const node of graph.nodes) {
    const box = layout.boxes.get(node.id);
    assert.ok(box && Object.values(box).every(Number.isFinite), node.id);
    assert.ok(box.width > 0 && box.height > 0);
    if (node.parent) {
      const parent = layout.boxes.get(node.parent);
      assert.ok(box.x >= parent.x - 1 && box.y >= parent.y - 1, `child origin: ${node.id}`);
      assert.ok(
        box.x + box.width <= parent.x + parent.width + 1 &&
          box.y + box.height <= parent.y + parent.height + 1,
        `child bounds: ${node.id}`,
      );
      if (node.kind === 'branch') {
        const parentHeader = layout.labels.get(node.parent)?.header ?? 0;
        assert.ok(box.y - (parent.y + parentHeader) >= 34, `branch fork clearance: ${node.id}`);
      }
    }
  }
  for (let left = 0; left < graph.nodes.length; left++) {
    const first = graph.nodes[left];
    for (const second of graph.nodes.slice(left + 1)) {
      if (first.parent !== second.parent) continue;
      const a = layout.boxes.get(first.id);
      const b = layout.boxes.get(second.id);
      const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      assert.ok(width <= 1 || height <= 1, `overlapping siblings: ${first.id} and ${second.id}`);
      if (first.kind === 'branch' && second.kind === 'branch')
        assert.ok(
          Math.abs(a.height - b.height) <= 2,
          `unequal branches: ${first.id} and ${second.id}`,
        );
    }
  }
  for (const edge of graph.edges.filter((edge) => edge.kind === 'execution')) {
    const points = layout.routes.get(edge.id);
    assert.ok(points?.length >= 2, edge.id);
    for (let index = 1; index < points.length; index++) {
      const a = points[index - 1];
      const b = points[index];
      assert.ok(
        Math.abs(a.x - b.x) < 0.5 || Math.abs(a.y - b.y) < 0.5,
        `non-orthogonal route: ${edge.id}`,
      );
    }
    assert.ok(nodeById.has(edge.source) && nodeById.has(edge.target));
  }
  assert.ok(layout.passes <= 8);
}

test('actual pinned ELK preserves nested equal-height branches, long titles and non-overlapping orthogonal geometry', async () => {
  const value = definition();
  value.actions['日本語とภาษาไทยの長いアクション名'.repeat(5)] = {
    type: 'Compose',
    inputs: 'long',
    runAfter: { Finish: ['Succeeded'] },
  };
  const graph = graphOf(value);
  const layout = await place(graph);
  verifyGeometry(graph, layout);
  const long = graph.nodes.find((node) => node.name.startsWith('日本語'));
  assert.ok(layout.labels.get(long.id).lines > 2);
  assert.ok(layout.boxes.get(long.id).height >= layout.labels.get(long.id).lines * 17 + 24);
  const collapsed = projectGraph(graph, new Set(['/actions/Scope'])).graph;
  const compact = await place(collapsed);
  verifyGeometry(collapsed, compact);
  assert.ok(compact.boxes.get('/actions/Scope').height < layout.boxes.get('/actions/Scope').height);
});

for (const [from, to] of [
  ['If', 'Scope'],
  ['Scope', 'If'],
]) {
  test(`union layout keeps shared actions inside both parents when ${from} becomes ${to}`, async () => {
    const Read = { type: 'Compose', inputs: 'x' };
    const Save = { type: 'Compose', runAfter: { Read: ['Succeeded'] } };
    const graph = (type) =>
      graphOf({
        ...definition(),
        actions: { Work: { type, actions: type === 'If' ? { Read, Save } : { Read } } },
      });
    const before = graph(from);
    const after = graph(to);
    const { union, nodeChanges } = compareGraphs(before, after);
    const layout = await place(union);
    verifyGeometry(before, layout);
    verifyGeometry(after, layout);
    assert.equal(nodeChanges.get('/actions/Work/actions/Read'), 'modified');
    assert.equal(
      nodeChanges.get('/actions/Work/actions/Save'),
      from === 'If' ? 'removed' : 'added',
    );
  });
}

test('one union geometry accommodates removed children when a container becomes a leaf', async () => {
  const original = definition();
  const changed = structuredClone(original);
  changed.actions.Scope = { type: 'Compose', inputs: 'new operation' };
  changed.actions.New = { type: 'Compose', inputs: 1, runAfter: { Finish: ['Succeeded'] } };
  const comparison = compareGraphs(graphOf(original), graphOf(changed));
  const layout = await place(comparison.union);
  verifyGeometry(comparison.union, layout);
  for (const graph of [graphOf(original), graphOf(changed)])
    for (const node of graph.nodes) assert.ok(layout.boxes.has(node.id));
});
