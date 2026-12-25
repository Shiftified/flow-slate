import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeDefinition } from '../../.cache/node/core/analysis.js';
import { applyAnswer } from '../../.cache/node/core/patch.js';
import {
  reviewPatchChanges as compare,
  hasTerminateChange,
  reviewPatch,
  reviewPatchContext,
  reviewUploadConnections,
} from '../../.cache/node/core/patch-review.js';

function reviewPatchChanges(before, after) {
  return compare(
    analyzeDefinition(JSON.stringify(before)),
    analyzeDefinition(JSON.stringify(after)),
  );
}
const flow = (fields = {}) => ({
  $schema: 'test',
  contentVersion: '1',
  triggers: {},
  actions: {},
  ...fields,
});
const connector = (connectionName) => ({
  type: 'OpenApiConnection',
  inputs: { host: { connectionName, apiId: 'shared_sharepointonline' } },
});

test('upload compares the original and final bindings, omitting ordinary and reverted edits', () => {
  const original = flow({
    parameters: { $connections: { defaultValue: { primary: { id: 'old' } } } },
    actions: { Save: connector('restored') },
  });
  const modified = structuredClone(original);
  const before = analyzeDefinition(JSON.stringify(original));
  const review = () => reviewUploadConnections(before, analyzeDefinition(JSON.stringify(modified)));
  modified.actions.Save.inputs.host.connectionName = 'other';
  modified.actions.Save.inputs.host.operationId = 'save';
  assert.equal(review()[0].after, 'other');
  modified.actions.Save.inputs.host.connectionName = 'restored';
  assert.deepEqual(review(), []);
  modified.parameters.$connections.defaultValue.primary.id = 'new';
  assert.deepEqual(review(), [
    {
      path: '/parameters/$connections/defaultValue/primary/id',
      before: 'old',
      after: 'new',
      kind: 'changed',
      connection: true,
    },
  ]);
});

test('upload isolates added and removed connection values from enclosing action payloads', () => {
  const original = flow({ triggers: { Manual: connector('old') } });
  const modified = flow({ actions: { 'New/~': connector('new') } });
  modified.actions['New/~'].inputs.body = 'ordinary payload';
  const changes = reviewUploadConnections(
    analyzeDefinition(JSON.stringify(original)),
    analyzeDefinition(JSON.stringify(modified)),
  );
  assert.deepEqual(
    changes.map(({ path, kind, before, after }) => [path, kind, before, after]),
    [
      ['/triggers/Manual/inputs/host/connectionName', 'removed', 'old', undefined],
      ['/triggers/Manual/inputs/host/apiId', 'removed', 'shared_sharepointonline', undefined],
      ['/actions/New~1~0/inputs/host/connectionName', 'added', undefined, 'new'],
      ['/actions/New~1~0/inputs/host/apiId', 'added', undefined, 'shared_sharepointonline'],
    ],
  );
});

test('upload shows newly added binding leaves once, including nested connection nodes', () => {
  const original = analyzeDefinition(JSON.stringify(flow()));
  const changed = analyzeDefinition(
    JSON.stringify(
      flow({
        parameters: { $connections: { defaultValue: { primary: { $connection: { id: 'new' } } } } },
      }),
    ),
  );
  const path = '/parameters/$connections/defaultValue/primary/$connection/id';
  assert.deepEqual(reviewUploadConnections(original, changed), [
    { path, kind: 'added', connection: true, before: undefined, after: 'new' },
  ]);
  assert.deepEqual(reviewUploadConnections(changed, original), [
    { path, kind: 'removed', connection: true, before: 'new', after: undefined },
  ]);
});

test('review reports actual net changes to connection fields inside a root replacement', () => {
  const before = flow({
    parameters: { $connections: { defaultValue: { SharePoint: 'original' } } },
  });
  const root = flow({ parameters: { $connections: { defaultValue: { SharePoint: 'changed' } } } });
  const result = applyAnswer(
    before,
    { baseSha256: 'test', summary: '', patch: [{ op: 'replace', path: '', value: root }] },
    'test',
  );
  assert.equal(result.ok, true);
  assert.deepEqual(reviewPatchChanges(before, result.definition), [
    {
      path: '/parameters/$connections/defaultValue/SharePoint',
      before: 'original',
      after: 'changed',
      kind: 'changed',
      connection: true,
    },
  ]);
});

test('review marks added and removed connector steps and escaped nested executable pointers', () => {
  const before = flow({
    triggers: { Removed: connector('old') },
    actions: { Condition: { type: 'If', else: { actions: { 'Send/~': connector('old') } } } },
  });
  const after = flow({
    triggers: { Added: connector('new') },
    actions: { Condition: { type: 'If', else: { actions: { 'Send/~': connector('new') } } } },
  });
  assert.deepEqual(reviewPatchChanges(before, after), [
    {
      path: '/triggers/Removed',
      before: before.triggers.Removed,
      after: undefined,
      kind: 'removed',
      connection: true,
    },
    {
      path: '/triggers/Added',
      before: undefined,
      after: after.triggers.Added,
      kind: 'added',
      connection: true,
    },
    {
      path: '/actions/Condition/else/actions/Send~1~0/inputs/host/connectionName',
      before: 'old',
      after: 'new',
      kind: 'changed',
      connection: true,
    },
  ]);
});

test('only connector host identity changes mark real selectors, not nearby or payload data', () => {
  const before = flow({
    actions: {
      Send: connector('sharepoint'),
      Compose: { type: 'Compose', inputs: { host: { apiId: 'payload' }, label: 'before' } },
    },
  });
  const after = structuredClone(before);
  after.actions.Send.inputs.host.apiId = 'shared_onedrive';
  after.actions.Send.inputs.host.operationId = 'operation';
  after.actions.Compose.inputs.host.apiId = 'other payload';
  after.actions.Compose.inputs.label = 'after';
  assert.deepEqual(
    reviewPatchChanges(before, after).map(({ path, connection }) => [path, connection]),
    [
      ['/actions/Send/inputs/host/apiId', true],
      ['/actions/Send/inputs/host/operationId', false],
      ['/actions/Compose/inputs/host/apiId', false],
      ['/actions/Compose/inputs/label', false],
    ],
  );
});

test('changing only a step type reports a connection when it activates or deactivates a host', () => {
  for (const [before, after, path] of [
    [
      flow({ actions: { Send: { ...connector('existing'), type: 'Compose' } } }),
      flow({ actions: { Send: connector('existing') } }),
      '/actions/Send/type',
    ],
    [
      flow({ actions: { Wrap: { type: 'Compose', actions: { Send: connector('existing') } } } }),
      flow({ actions: { Wrap: { type: 'Scope', actions: { Send: connector('existing') } } } }),
      '/actions/Wrap/type',
    ],
  ]) {
    for (const [oldDefinition, newDefinition] of [
      [before, after],
      [after, before],
    ]) {
      assert.deepEqual(
        reviewPatchChanges(oldDefinition, newDefinition).map(({ path, connection }) => [
          path,
          connection,
        ]),
        [[path, true]],
      );
    }
  }
});

test('a container type change with the same executable host stays unmarked', () => {
  const before = flow({
    actions: { Wrap: { type: 'Scope', actions: { Send: connector('existing') } } },
  });
  const after = structuredClone(before);
  after.actions.Wrap.type = 'Foreach';
  assert.equal(reviewPatchChanges(before, after)[0].connection, false);
});

test('array edits are one review item and unchanged connection nodes stay unmarked', () => {
  const before = flow({
    custom: [{ $connection: { first: 'bind', second: 'other' }, value: 'before' }],
  });
  const after = flow({
    custom: [{ value: 'after', $connection: { second: 'other', first: 'bind' } }],
  });
  const [item] = reviewPatchChanges(before, after);
  assert.deepEqual(item, {
    path: '/custom',
    before: before.custom,
    after: after.custom,
    kind: 'changed',
    connection: false,
  });
  after.custom[0].$connection.first = 'modified';
  assert.equal(reviewPatchChanges(before, after)[0].connection, true);
  after.custom[0].$connection.first = 'bind';
  after.custom[0].value = 'before';
  assert.deepEqual(reviewPatchChanges(before, after), []);
});

const contextOf = (before, after) => {
  const [left, right] = [before, after].map((value) => analyzeDefinition(JSON.stringify(value)));
  const context = reviewPatchContext(left, right);
  const changes = compare(left, right);
  const paths = (kind) => changes.filter((row) => row.kind === kind).map((row) => row.path);
  for (const { beforePath, afterPath } of context.renames) {
    assert.ok(paths('removed').includes(beforePath));
    assert.ok(paths('added').includes(afterPath));
  }
  for (const path of context.codepoints.keys())
    assert.ok(
      changes.some((row) => row.path === path),
      path,
    );
  return context;
};
const actionContext = (before, after) =>
  contextOf(flow({ actions: before }), flow({ actions: after }));
const notesOf = (kind, before, after) =>
  actionContext(before, after).notes.filter((note) => note.kind === kind);
const compose = (inputs, fields = {}) => ({ type: 'Compose', inputs, ...fields });
const runAfter = (name, ...statuses) => ({ runAfter: { [name]: statuses } });

test('context folds only the topmost pure renames that match review rows', () => {
  const scope = (value) => ({
    type: 'Scope',
    description: 'work',
    actions: { Child: compose(value) },
  });
  const renames = (before, after) =>
    actionContext(before, after).renames.map((row) => [row.beforePath, row.afterPath]);
  assert.deepEqual(renames({ '001_Scope': scope(1) }, { '002_Scope': scope(1) }), [
    ['/actions/001_Scope', '/actions/002_Scope'],
  ]);
  assert.deepEqual(renames({ '001_Scope': scope(1) }, { '002_Scope': scope(2) }), []);
  assert.deepEqual(renames({ Child: compose(1) }, { Wrapper: scope(1) }), []);
  assert.deepEqual(renames({ '001_A': compose(1) }, { '002_A': compose(2) }), []);
  assert.deepEqual(actionContext({ '001/~': compose(1) }, { '002/~': compose(1) }).renames, [
    {
      beforePath: '/actions/001~1~0',
      afterPath: '/actions/002~1~0',
      beforeName: '001/~',
      afterName: '002/~',
      before: compose(1),
      after: compose(1),
    },
  ]);
});

test('guardrails report removed and changed operational settings across renames', () => {
  const guardrails = (before, after) => {
    const base = { type: 'Http', metadata: { operationMetadataId: 'm' } };
    return notesOf(
      'guardrail',
      { Old: { ...base, ...before } },
      { New: { ...base, ...after } },
    ).map(({ path, name, setting, change }) => {
      assert.deepEqual([path, name], ['/actions/New', 'New']);
      return [setting, change];
    });
  };
  const runtime = (key, value) => ({ runtimeConfiguration: { [key]: value } });
  for (const [setting, before, after] of [
    [
      'secureData',
      runtime('secureData', { properties: ['inputs', 'outputs'] }),
      runtime('secureData', { properties: ['inputs'] }),
    ],
    [
      'paginationPolicy',
      runtime('paginationPolicy', { minimumItemCount: 5000 }),
      runtime('paginationPolicy', { minimumItemCount: 100 }),
    ],
    ['concurrency', runtime('concurrency', { runs: 1 }), runtime('concurrency', { runs: 2 })],
    [
      'retryPolicy',
      { inputs: { retryPolicy: { type: 'fixed' } } },
      { inputs: { retryPolicy: { type: 'none' } } },
    ],
    [
      'retryPolicy',
      runtime('retryPolicy', { type: 'fixed' }),
      runtime('retryPolicy', { type: 'none' }),
    ],
    ['timeout', { limit: { timeout: 'PT1H' } }, { limit: { timeout: 'PT2H' } }],
    ['timeout', { timeout: 'PT1H' }, { timeout: 'PT2H' }],
    ['trackedProperties', { trackedProperties: { id: 1 } }, { trackedProperties: { id: 2 } }],
  ]) {
    assert.deepEqual(guardrails(before, after), [[setting, 'changed']]);
    assert.deepEqual(guardrails(before, {}), [[setting, 'removed']]);
    assert.deepEqual(guardrails(before, before), []);
    assert.deepEqual(guardrails({}, after), [], 'adding a setting is an ordinary edit');
  }
  assert.deepEqual(
    guardrails(
      runtime('secureData', { properties: ['outputs', 'inputs'] }),
      runtime('secureData', { properties: ['inputs', 'outputs', 'inputs'] }),
    ),
    [],
  );
  assert.deepEqual(
    guardrails({ limit: { timeout: 'PT1H' }, timeout: 'PT1H' }, { timeout: 'PT1H' }),
    [['timeout', 'changed']],
  );
  assert.deepEqual(guardrails({ timeout: 'PT1H' }, { limit: { timeout: 'PT2H' } }), [
    ['timeout', 'changed'],
  ]);
});

test('a Compose payload is not a retry policy, but its real settings are guarded', () => {
  const settings = (inputs, before, after) =>
    notesOf('guardrail', { Data: compose(inputs, before) }, { Data: compose({}, after) }).map(
      ({ setting, change }) => [setting, change],
    );
  assert.deepEqual(settings({ retryPolicy: 'payload' }), []);
  assert.deepEqual(settings({}, { trackedProperties: { id: 1 } }), [
    ['trackedProperties', 'removed'],
  ]);
  const secure = { runtimeConfiguration: { secureData: { properties: ['inputs'] } } };
  assert.deepEqual(settings({}, secure), [['secureData', 'removed']]);
});

test('guardrails follow renamed references and same-type triggers', () => {
  const tracked = (name) => compose(1, { trackedProperties: { id: `@outputs('${name}')` } });
  assert.deepEqual(
    notesOf(
      'guardrail',
      { '010_A': compose('a'), Use: tracked('010_A') },
      { '020_A': compose('a'), Use: tracked('020_A') },
    ),
    [],
  );
  assert.equal(
    notesOf(
      'guardrail',
      { '010_A': compose('a'), B: compose('b'), Use: tracked('010_A') },
      { '020_A': compose('a'), B: compose('b'), Use: tracked('B') },
    ).length,
    1,
  );
  const trigger = (type, runs) => ({
    Start: { type, runtimeConfiguration: { concurrency: { runs } } },
    Broken: null,
  });
  const before = flow({ triggers: trigger('Request', 1) });
  assert.deepEqual(contextOf(before, flow({ triggers: trigger('Request', 5) })).notes, [
    {
      kind: 'guardrail',
      path: '/triggers/Start',
      name: 'Start',
      setting: 'concurrency',
      change: 'changed',
    },
  ]);
  assert.deepEqual(contextOf(before, flow({ triggers: trigger('Recurrence', 5) })).notes, []);
});

test('unchanged item() is reported when its Foreach binding changes', () => {
  const loop = (foreach, actions, fields = {}) => ({
    type: 'Foreach',
    foreach,
    actions,
    ...fields,
  });
  const step = { type: 'Http', metadata: { operationMetadataId: 'm' }, inputs: "@item()?['Id']" };
  const loops = (before, after) =>
    notesOf('loopItem', before, after).map(({ name, loop }) => [name, loop]);
  const original = { Each: loop("@variables('a')", { Use: step }) };
  assert.deepEqual(loops(original, { Each: loop("@variables('b')", { Use: step }) }), [
    ['Use', 'Each'],
  ]);
  assert.deepEqual(loops(original, { Each: loop("@variables('a')", {}), Use: step }), [
    ['Use', null],
  ]);
  const shadowed = {
    Each: loop("@variables('a')", { Inner: loop("@variables('a')", { Use: step }) }),
  };
  assert.deepEqual(loops(original, shadowed), [['Use', 'Inner']]);
  assert.deepEqual(loops(shadowed, original), [['Use', 'Each']]);
  assert.deepEqual(loops(original, { '002_Each': loop("@variables('a')", { Use: step }) }), []);
  assert.deepEqual(
    loops(original, {
      Each: loop("@variables('b')", { Use: { ...step, inputs: "@item()?['Name']" } }),
    }),
    [],
  );
  const nested = (outer) => ({
    Outer: loop(outer, { Inner: loop("@item()?['rows']", { Use: step }) }),
  });
  assert.deepEqual(loops(nested("@variables('a')"), nested("@variables('b')")), [
    ['Inner', 'Outer'],
  ]);
  const keyed = (foreach) => ({
    Each: loop(foreach, { Use: compose({ '@{item()}': 1 }) }),
  });
  assert.deepEqual(loops(keyed("@variables('a')"), keyed("@variables('b')")), [['Use', 'Each']]);
});

test('an untouched loop reports item() only when its list reference is rebound', () => {
  const get = (type, id) => ({ type, inputs: 'rows', metadata: { operationMetadataId: id } });
  const each = {
    Each: { type: 'Foreach', foreach: "@body('Get')", actions: { Use: compose('@item()') } },
  };
  const loops = (before, after) =>
    notesOf('loopItem', { ...before, ...each }, { ...after, ...each }).map(({ name }) => name);
  assert.deepEqual(
    loops({ Get: get('Http', 'a') }, { Get: get('OpenApiConnection', 'a') }),
    [],
    'an in-place type change keeps the list',
  );
  assert.deepEqual(
    loops({ Get: get('Http', 'a') }, { Get: get('Http', 'b'), Get_2: get('Http', 'a') }),
    ['Use'],
    'the old name now belongs to another step',
  );
  assert.deepEqual(loops({}, { Get: get('Http', 'a') }), ['Use'], 'the name was unbound before');
});

test('item() that data operations bind to their own rows is not a loop reference', () => {
  for (const [type, own] of [
    ['Select', 'select'],
    ['Query', 'where'],
    ['Table', 'columns'],
  ]) {
    const each = (foreach, key) => ({
      Each: {
        type: 'Foreach',
        foreach,
        actions: { Use: { type, inputs: { [key]: ['@item()'] } } },
      },
    });
    const count = (key) => notesOf('loopItem', each('@a', key), each('@b', key)).length;
    assert.equal(count(own), 0, type);
    assert.equal(count('from'), 1, type);
  }
});

const write = (name = 'Total') => ({ type: 'SetVariable', inputs: { name, value: 1 } });
const parallel = (repetitions) => ({ runtimeConfiguration: { concurrency: { repetitions } } });
const each = (actions, fields = {}) => ({ type: 'Foreach', foreach: '@x', actions, ...fields });
const overlaps = (before, after) =>
  notesOf('variableOverlap', before, after).map(({ path, variable, mode }) => [
    path,
    variable,
    mode,
  ]);

test('a newly parallel outermost Foreach reports the variables it writes', () => {
  const writes = { Check: { type: 'If', actions: { Set: write() } }, Again: write('TOTAL') };
  const loop = (fields) => ({ Each: each(writes, fields) });
  const self = [['/actions/Each', 'Total', { kind: 'self', name: 'Each', repetitions: 20 }]];
  assert.deepEqual(overlaps(loop(), loop(parallel(20))), self);
  assert.deepEqual(overlaps(loop(parallel(1)), loop(parallel(20))), self);
  for (const [before, after] of [
    [loop(parallel(1)), loop()],
    [loop(parallel(5)), loop(parallel(20))],
    [loop(), loop({ ...parallel(20), operationOptions: 'Sequential' })],
    [loop(), { Outer: each({ Each: each(writes, parallel(20)) }) }],
    [loop(), { Each: each({ Set: write("@parameters('x')") }, parallel(20)) }],
  ])
    assert.deepEqual(overlaps(before, after), []);
  assert.deepEqual(
    overlaps(loop(parallel(20)), {
      Other: { ...each({ Set: write() }, parallel(20)), foreach: '@y' },
    }),
    [],
    'the same overlap under an unrelated name and list is not new',
  );
});

test('loops on parallel branches that write one variable are grouped in one note', () => {
  const loop = (value, fields = {}) => ({ ...each({ Set: write() }, fields), foreach: value });
  const until = { type: 'Until', expression: '@true', actions: { Add: write('total') } };
  const sequential = { A: loop('@a'), B: loop('@b', runAfter('A', 'Succeeded')) };
  assert.deepEqual(overlaps(sequential, { A: loop('@a'), B: loop('@b'), C: until }), [
    ['/actions/A', 'Total', { kind: 'branches', loops: ['A', 'B', 'C'] }],
  ]);
  assert.deepEqual(
    overlaps(
      {},
      { Scope: { type: 'Scope', actions: { Outer: each({ Inner: loop('@a') }) } }, B: until },
    ),
    [['/actions/Scope/actions/Outer', 'Total', { kind: 'branches', loops: ['Outer', 'B'] }]],
  );
  const start = compose(1);
  const branch = (name, status) => compose(name, runAfter(name, status));
  for (const after of [
    sequential,
    {
      A: loop('@a'),
      Mid: compose(1, runAfter('A', 'Succeeded')),
      B: loop('@b', runAfter('Mid', 'Succeeded')),
    },
    { If: { type: 'If', actions: { A: loop('@a') }, else: { actions: { B: loop('@b') } } } },
    {
      Switch: {
        type: 'Switch',
        cases: { One: { actions: { A: loop('@a') } } },
        default: { actions: { B: loop('@b') } },
      },
    },
    {
      Start: start,
      A: loop('@a', runAfter('Start', 'Succeeded')),
      B: loop('@b', runAfter('Start', 'Failed', 'TimedOut')),
    },
    {
      Try: start,
      Notify: branch('Try', 'Succeeded'),
      LoopA: loop('@a', runAfter('Notify', 'Succeeded', 'Failed', 'TimedOut')),
      LoopB: loop('@b', runAfter('Try', 'Failed')),
    },
    {
      Start: start,
      Ok: branch('Start', 'Succeeded'),
      Ng: branch('Start', 'Failed'),
      A: loop('@a', runAfter('Ok', 'Succeeded')),
      B: loop('@b', runAfter('Ng', 'Succeeded')),
    },
  ])
    assert.deepEqual(overlaps({}, after), [], JSON.stringify(after));
  assert.equal(
    overlaps(
      {},
      {
        Start: start,
        A: loop('@a', runAfter('Start', 'Succeeded')),
        B: loop('@b', runAfter('Start', 'Succeeded', 'Failed')),
      },
    ).length,
    1,
  );
  const handled = (...statuses) => ({
    Try: start,
    Catch: branch('Try', 'Failed'),
    A: loop('@a', runAfter('Try', ...statuses)),
    B: loop('@b', runAfter('Catch', 'Skipped')),
  });
  assert.deepEqual(overlaps({}, handled('Failed')), [], 'Catch is skipped only without a failure');
  assert.deepEqual(overlaps({}, handled('Succeeded', 'Failed')), [
    ['/actions/A', 'Total', { kind: 'branches', loops: ['A', 'B'] }],
  ]);
  const both = { A: loop('@a'), B: loop('@b') };
  assert.deepEqual(overlaps(both, { ...both, C: until }), [
    ['/actions/A', 'Total', { kind: 'branches', loops: ['A', 'B', 'C'] }],
  ]);
  assert.deepEqual(overlaps(both, { ...both, Extra: compose(1) }), []);
  assert.deepEqual(
    overlaps({ A: loop('@a'), OldB: loop('@b') }, { A: loop('@a'), NewB: until }),
    [],
    'a rewritten loop keeps the overlap it already had',
  );
  assert.deepEqual(
    overlaps(
      { ...both, C: loop('@c', runAfter('A', 'Succeeded')) },
      { A: loop('@a'), Y: loop('@y'), Z: loop('@z') },
    ),
    [['/actions/A', 'Total', { kind: 'branches', loops: ['A', 'Y', 'Z'] }]],
    'two rewritten loops cannot both stand for the one that overlapped',
  );
  const failedThenSucceeded = { runAfter: { P: ['Failed'], Q: ['Succeeded'] } };
  const joined = (fields) => ({
    P: start,
    Q: start,
    Catch: compose('c', failedThenSucceeded),
    A: loop('@a', fields),
    B: loop('@b', runAfter('Catch', 'Skipped')),
  });
  assert.deepEqual(overlaps({}, joined(failedThenSucceeded)), [], 'A running forces Catch to run');
  assert.deepEqual(overlaps({}, joined(runAfter('P', 'Failed'))), [
    ['/actions/A', 'Total', { kind: 'branches', loops: ['A', 'B'] }],
  ]);
  assert.deepEqual(
    overlaps(
      {},
      {
        Try: start,
        Catch: compose('c', runAfter('Try', 'Succeeded', 'Failed', 'Skipped', 'TimedOut')),
        A: loop('@a'),
        B: loop('@b', runAfter('Catch', 'Skipped')),
      },
    ),
    [],
    'a step that follows every status is never skipped',
  );
  assert.deepEqual(
    overlaps(
      {},
      {
        P: start,
        Q: start,
        Catch: compose('c', failedThenSucceeded),
        D: branch('Q', 'Succeeded'),
        A: loop('@a', runAfter('P', 'Failed')),
        B: loop('@b', { runAfter: { D: ['Succeeded'], Catch: ['Skipped'] } }),
      },
    ),
    [],
    'both loops together satisfy every prerequisite of the skipped step',
  );
});

test('rewritten parallel loops keep their overlap unless a new one appears', () => {
  const loop = (value, fields = {}) => ({ ...each({ Set: write() }, fields), foreach: value });
  const group = (prefix, size) =>
    Object.fromEntries(
      Array.from({ length: size }, (_, index) => [`${prefix}${index}`, loop(`@${prefix}${index}`)]),
    );
  for (const size of [6, 8]) assert.deepEqual(overlaps(group('X', size), group('Y', size)), []);
  const ordered = { ...group('X', 6), X1: loop('@X1', runAfter('X0', 'Succeeded')) };
  assert.deepEqual(overlaps(ordered, group('Y', 6)), [
    ['/actions/Y0', 'Total', { kind: 'branches', loops: Object.keys(group('Y', 6)) }],
  ]);
  assert.deepEqual(
    overlaps(
      { A: loop('@a'), B: loop('@b', runAfter('A', 'Succeeded')), Old: loop('@old') },
      { A: loop('@a'), B: loop('@b'), New: loop('@new') },
    ),
    [['/actions/A', 'Total', { kind: 'branches', loops: ['A', 'B'] }]],
    'a rewritten loop does not hide a new overlap between kept loops',
  );
});

test('a long chain of sequential loops writing one variable is reviewed quickly', () => {
  const chain = Object.fromEntries(
    Array.from({ length: 200 }, (_, index) => [
      `Loop${index}`,
      each({ Set: write() }, index ? runAfter(`Loop${index - 1}`, 'Succeeded') : {}),
    ]),
  );
  const [before, after] = [{}, chain].map((actions) =>
    analyzeDefinition(JSON.stringify(flow({ actions }))),
  );
  const started = performance.now();
  const { notes } = reviewPatchContext(before, after);
  const elapsed = performance.now() - started;
  assert.deepEqual(notes, []);
  assert.ok(elapsed < 1000, `took ${elapsed} ms`);
});

test('runAfter notes compare status sets across a renamed prerequisite', () => {
  const steps = (prefix, ...statuses) => ({
    [`${prefix}/Get`]: compose('source'),
    Use: compose('use', runAfter(`${prefix}/Get`, ...statuses)),
  });
  const notes = (before, after) => notesOf('runAfter', before, after);
  assert.deepEqual(
    notes(steps('010', 'Succeeded', 'TimedOut'), steps('020', 'succeeded', 'Failed', 'Skipped')),
    [
      {
        kind: 'runAfter',
        path: '/actions/Use/runAfter/020~1Get',
        name: 'Use',
        prerequisite: '020/Get',
        added: ['Failed', 'Skipped'],
        removed: ['TimedOut'],
      },
    ],
  );
  assert.deepEqual(notes(steps('010', 'Failed'), steps('020', 'FAILED')), []);
  assert.deepEqual(notes(steps('010', 'Succeeded'), { ...steps('010'), Use: compose('use') }), []);
});

const codepoints = (before, after) => Object.fromEntries(actionContext(before, after).codepoints);
const substitutions = [
  ['A\u3000B', 'A B', 'U+3000 → U+0020'],
  ['1\uFF5E2', '1~2', 'U+FF5E → U+007E'],
  ['1\u301C2', '1~2', 'U+301C → U+007E'],
  ['デ\u30FCタ', 'デ-タ', 'U+30FC → U+002D'],
  ['น\u0E33', 'น\u0E4D\u0E32', 'U+0E33 → U+0E4D U+0E32'],
  ['น\u0E4D\u0E32', 'น\u0E33', 'U+0E4D U+0E32 → U+0E33'],
  ['A\u200BB', 'AB', '−U+200B'],
  ['AB', 'A\u200BB', '+U+200B'],
  ['A\u200BB', 'A B', 'U+200B → U+0020'],
  ['A\u200BB', 'A\u3000B', 'U+200B → U+3000'],
  ['A\u3000B\u30FC\u3000', 'A B- ', 'U+3000 → U+0020, U+30FC → U+002D'],
];
const unrelated = [
  ['1\uFF5E2', '1\u301C2'],
  ['A\u3000B', 'A C'],
  ['ABC', 'ABD'],
  ['Ａ', 'A'],
];

test('confusable codepoints are named in case values, comparison literals and property keys', () => {
  const locations = [
    [
      (value) => ({ Pick: { type: 'Switch', expression: 1, cases: { One: { case: value } } } }),
      () => ['/actions/Pick/cases/One/case'],
    ],
    [
      (value) => ({
        Check: { type: 'If', expression: { and: [{ equals: ["@body('X')", value] }] } },
      }),
      () => ['/actions/Check/expression/and'],
    ],
    [
      (value) => ({ Wait: { type: 'Until', expression: `@equals(variables('v'), '${value}')` } }),
      () => ['/actions/Wait/expression'],
    ],
    [
      (value) => ({ Save: compose({ row: { [value]: 'same' } }) }),
      (before, after) =>
        [before, after].map((key) => `/actions/Save/inputs/row/${key.replaceAll('~', '~0')}`),
    ],
  ];
  for (const [step, paths] of locations) {
    for (const [before, after, label] of substitutions)
      assert.deepEqual(
        codepoints(step(before), step(after)),
        Object.fromEntries(paths(before, after).map((path) => [path, label])),
      );
    for (const [before, after] of unrelated)
      assert.deepEqual(codepoints(step(before), step(after)), {});
  }
});

test('repeated confusable codepoints end the comparison without a label', () => {
  const pick = (value) => ({
    Pick: {
      type: 'Switch',
      expression: 1,
      cases: Object.fromEntries(
        Array.from({ length: 40 }, (_, index) => [`Case${index}`, { case: value }]),
      ),
    },
  });
  for (const length of [500, 1000]) {
    const started = performance.now();
    const found = codepoints(pick('\u200B'.repeat(length)), pick(`${' '.repeat(length)}x`));
    const elapsed = performance.now() - started;
    assert.deepEqual(found, {});
    assert.ok(elapsed < 1000, `${length} characters took ${elapsed} ms`);
  }
});

test('codepoint notes stay out of ordinary text and mixed edits', () => {
  assert.deepEqual(codepoints({ A: compose('A\u3000B') }, { A: compose('A B') }), {});
  assert.deepEqual(codepoints({ A: compose({ 'A\u3000B': 1 }) }, { A: compose({ 'A B': 2 }) }), {});
  const check = (expression) => ({ Check: { type: 'If', expression } });
  assert.deepEqual(
    codepoints(
      check("@equals(variables('A\u3000B'), 'x')"),
      check("@equals(variables('A B'), 'x')"),
    ),
    {},
  );
  assert.deepEqual(
    codepoints(check("@equals(body('X'), 'A\u3000B')"), check("@less(body('X'), 'A B')")),
    {},
  );
  for (const [before, after] of [
    [
      "@equals(formatDateTime(utcNow(), 'yyyy MM'), '2026 12')",
      "@equals(formatDateTime(utcNow(), 'yyyy\u3000MM'), '2026 12')",
    ],
    ["@equals(body('X')?['a b'], 'ok')", "@equals(body('X')?['a\u3000b'], 'ok')"],
  ])
    assert.deepEqual(codepoints(check(before), check(after)), {}, before);
});

test('many changed keys sharing a prefix are compared quickly', () => {
  const save = (suffix) => ({
    Save: compose(
      Object.fromEntries(
        Array.from({ length: 200 }, (_, index) => [`${'column'.repeat(40)}${index}${suffix}`, 1]),
      ),
    ),
  });
  const [before, after] = ['a', 'b'].map((suffix) =>
    analyzeDefinition(JSON.stringify(flow({ actions: save(suffix) }))),
  );
  const started = performance.now();
  const found = reviewPatchContext(before, after).codepoints;
  const elapsed = performance.now() - started;
  assert.deepEqual(Object.fromEntries(found), {});
  assert.ok(elapsed < 1000, `took ${elapsed} ms`);
});

test('confusable property keys are named inside a paired trigger', () => {
  const trigger = (key) =>
    flow({
      triggers: {
        Start: {
          type: 'Request',
          inputs: { schema: { properties: { [key]: { type: 'string' } } } },
        },
      },
    });
  const path = '/triggers/Start/inputs/schema/properties';
  assert.deepEqual(Object.fromEntries(contextOf(trigger('a b'), trigger('a\u3000b')).codepoints), {
    [`${path}/a b`]: 'U+0020 → U+3000',
    [`${path}/a\u3000b`]: 'U+0020 → U+3000',
  });
});

test('codepoint notes on renamed steps attach to their enclosing review row', () => {
  const steps = (prefix, value) => ({
    [`${prefix}_Get`]: compose('x'),
    [`${prefix}_Check`]: {
      type: 'If',
      metadata: { operationMetadataId: 'm' },
      expression: `@equals(outputs('${prefix}_Get'), '${value}')`,
    },
  });
  assert.deepEqual(codepoints(steps('010', 'A\u3000B'), steps('020', 'A B')), {
    '/actions/020_Check': 'U+3000 → U+0020',
  });
  const trigger = (value) =>
    flow({
      triggers: {
        Start: { type: 'Request', conditions: [{ expression: `@equals(1, '${value}')` }] },
      },
    });
  assert.deepEqual(
    [...contextOf(trigger('A\u3000B'), trigger('A B')).codepoints],
    [['/triggers/Start/conditions', 'U+3000 → U+0020']],
  );
});

test('reviewPatch populates reachability for multi-action, deleted-writer, and Terminate edits, and returns null for connections-only, pure-rename, and 1-action edits', () => {
  const analyzeFlow = (fields) => analyzeDefinition(JSON.stringify(flow(fields)));

  const connectionsBefore = analyzeFlow({
    parameters: { $connections: { defaultValue: { sp: { id: 'old' } } } },
    actions: { '010_A': compose('same'), '020_B': compose('same', runAfter('010_A', 'Succeeded')) },
  });
  const connectionsAfter = analyzeFlow({
    parameters: { $connections: { defaultValue: { sp: { id: 'new' } } } },
    actions: { '010_A': compose('same'), '020_B': compose('same', runAfter('010_A', 'Succeeded')) },
  });
  assert.equal(reviewPatch(connectionsBefore, connectionsAfter).context.reachability, null);

  const renameBefore = analyzeFlow({
    actions: {
      '010_Get': compose('source'),
      '020_Stop': {
        type: 'Terminate',
        inputs: { runStatus: 'Failed' },
        ...runAfter('010_Get', 'Failed'),
      },
    },
  });
  const renameAfter = analyzeFlow({
    actions: {
      '001_Get': compose('source'),
      '002_Stop': {
        type: 'Terminate',
        inputs: { runStatus: 'Failed' },
        ...runAfter('001_Get', 'Failed'),
      },
    },
  });
  assert.equal(hasTerminateChange(renameBefore, renameAfter), false);
  assert.equal(reviewPatch(renameBefore, renameAfter).context.reachability, null);

  const singleBefore = analyzeFlow({ actions: { Only: compose('v1') } });
  const singleAfter = analyzeFlow({ actions: { Only: compose('v2') } });
  assert.equal(reviewPatch(singleBefore, singleAfter).context.reachability, null);

  const singleTermAfter = analyzeFlow({
    actions: { Only: { type: 'Terminate', inputs: { runStatus: 'Cancelled' } } },
  });
  assert.equal(hasTerminateChange(singleBefore, singleTermAfter), true);
  assert.equal(
    reviewPatch(singleBefore, singleTermAfter).context.reachability?.terminateChanged,
    true,
  );

  const multiBefore = analyzeFlow({
    actions: {
      '001_Before': compose('untouched'),
      '010_If': {
        type: 'If',
        expression: '@equals(1, 1)',
        ...runAfter('001_Before', 'Succeeded'),
        actions: { '011_BranchA': compose('a') },
        else: { actions: { '012_BranchB': compose('b') } },
      },
      '020_Edit': compose('old', runAfter('010_If', 'Succeeded')),
      '030_ReadEdit': compose("@outputs('020_Edit')", runAfter('020_Edit', 'Succeeded')),
      '040_Send': {
        type: 'OpenApiConnection',
        inputs: {
          host: { apiId: '/apis/shared_office365', operationId: 'SendEmailV2' },
          body: 'notify',
        },
        ...runAfter('030_ReadEdit', 'Succeeded'),
      },
    },
  });
  const multiAfter = analyzeFlow({
    actions: {
      ...JSON.parse(multiBefore.text).actions,
      '020_Edit': compose('new', runAfter('010_If', 'Succeeded')),
    },
  });
  const multiReach = reviewPatch(multiBefore, multiAfter).context.reachability;
  assert.ok(multiReach);
  assert.equal(multiReach.terminateChanged, false);
  assert.deepEqual(multiReach.originPointers, ['/actions/020_Edit']);
  assert.deepEqual(
    multiReach.data.map((item) => item.name),
    ['030_ReadEdit'],
  );
  assert.deepEqual(
    multiReach.controlOnly.map((item) => [item.name, item.boundary, item.operationLabel]),
    [['040_Send', 'external', 'shared_office365 · SendEmailV2']],
  );
  assert.deepEqual(
    multiReach.unreachable.map((item) => item.name),
    ['001_Before', '010_If', '011_BranchA', '012_BranchB'],
  );

  const conditionEdited = analyzeFlow({
    actions: {
      ...JSON.parse(multiBefore.text).actions,
      '010_If': {
        ...JSON.parse(multiBefore.text).actions['010_If'],
        expression: '@equals(1, 2)',
      },
    },
  });
  const condReach = reviewPatch(multiBefore, conditionEdited).context.reachability;
  assert.deepEqual(condReach?.originPointers, ['/actions/010_If']);
  assert.deepEqual(
    condReach?.controlOnly.map((item) => item.name),
    ['011_BranchA', '012_BranchB', '020_Edit', '030_ReadEdit', '040_Send'],
  );

  const writerBefore = analyzeFlow({
    actions: {
      '001_Init': {
        type: 'InitializeVariable',
        inputs: { variables: [{ name: 'StatusText', type: 'string', value: 'draft' }] },
      },
      '010_SetStatus': {
        type: 'SetVariable',
        inputs: { name: 'StatusText', value: 'approved' },
        ...runAfter('001_Init', 'Succeeded'),
      },
      '020_ReadStatus': compose("@variables('statustext')", runAfter('001_Init', 'Succeeded')),
      '030_Unrelated': compose('plain', runAfter('001_Init', 'Succeeded')),
    },
  });
  const writerRemovedAfter = analyzeFlow({
    actions: {
      '001_Init': JSON.parse(writerBefore.text).actions['001_Init'],
      '020_ReadStatus': JSON.parse(writerBefore.text).actions['020_ReadStatus'],
      '030_Unrelated': JSON.parse(writerBefore.text).actions['030_Unrelated'],
    },
  });
  const removedWriterReach = reviewPatch(writerBefore, writerRemovedAfter).context.reachability;
  assert.ok(removedWriterReach);
  assert.deepEqual(removedWriterReach.originPointers, []);
  assert.deepEqual(
    removedWriterReach.data.map((item) => item.name),
    ['020_ReadStatus'],
  );

  const retargeted = structuredClone(writerBefore.definition);
  retargeted.actions['010_SetStatus'].inputs.name = 'Log';
  const moved = structuredClone(writerBefore.definition);
  delete moved.actions['010_SetStatus'];
  moved.actions['040_After'] = {
    type: 'Scope',
    ...runAfter('030_Unrelated', 'Succeeded'),
    actions: {
      '010_SetStatus': { ...writerBefore.definition.actions['010_SetStatus'], runAfter: {} },
    },
  };
  for (const after of [retargeted, moved]) {
    const lostWriteReach = reviewPatch(writerBefore, analyzeFlow(after)).context.reachability;
    assert.deepEqual(
      lostWriteReach?.data.map((item) => item.name),
      ['020_ReadStatus'],
    );
  }

  const termBase = analyzeFlow({
    actions: {
      '010_Work': compose('ok'),
      '020_If': {
        type: 'If',
        expression: '@true',
        ...runAfter('010_Work', 'Succeeded'),
        actions: {
          '021_Stop': { type: 'Terminate', inputs: { runStatus: 'Failed' } },
        },
        else: { actions: {} },
      },
    },
  });
  const termRemoved = analyzeFlow({
    actions: {
      '010_Work': compose('ok'),
      '020_If': {
        type: 'If',
        expression: '@true',
        ...runAfter('010_Work', 'Succeeded'),
        actions: {},
        else: { actions: {} },
      },
    },
  });
  const termStatusChanged = analyzeFlow({
    actions: {
      '010_Work': compose('ok'),
      '020_If': {
        type: 'If',
        expression: '@true',
        ...runAfter('010_Work', 'Succeeded'),
        actions: {
          '021_Stop': { type: 'Terminate', inputs: { runStatus: 'Cancelled' } },
        },
        else: { actions: {} },
      },
    },
  });
  const termMovedBranch = analyzeFlow({
    actions: {
      '010_Work': compose('ok'),
      '020_If': {
        type: 'If',
        expression: '@true',
        ...runAfter('010_Work', 'Succeeded'),
        actions: {},
        else: {
          actions: {
            '021_Stop': { type: 'Terminate', inputs: { runStatus: 'Failed' } },
          },
        },
      },
    },
  });
  for (const variant of [termRemoved, termStatusChanged, termMovedBranch]) {
    assert.equal(hasTerminateChange(termBase, variant), true);
    assert.equal(reviewPatch(termBase, variant).context.reachability?.terminateChanged, true);
  }
});
