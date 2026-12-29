import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeDefinition,
  analyzeReachability,
  classifyActionBoundary,
  describeScopeLock,
  formatOperationLabel,
  normalizeScopeLock,
  pairActions,
  toggleScopeLockPointers,
} from '../../.cache/node/core/analysis.js';
import { scanExpressionString } from '../../.cache/node/core/expression-references.js';

const text = (actions) =>
  JSON.stringify({ $schema: 'test', contentVersion: '1', triggers: {}, actions }, null, 2);
const leaf = { type: 'Compose', inputs: 'string with \\" and 日本語' };
test('one semantic walk includes only executable containers and indexes escaped source keys', () => {
  const source = text({
    '条件/~': { type: 'If', actions: { Same: leaf }, else: { actions: { Same: leaf } } },
    Switch: {
      type: 'Switch',
      cases: { One: { actions: { Case: leaf } } },
      default: { actions: { Default: leaf } },
    },
    Loop: { type: 'Foreach', actions: { Until: { type: 'Until', actions: { Inner: leaf } } } },
    Payload: {
      type: 'OpenApiConnection',
      inputs: { actions: { Fake: leaf }, nested: [null, true, 12.5] },
      actions: { AlsoFake: leaf },
    },
    Future: { type: 'UnknownControl', actions: { NotGuessed: leaf } },
  });
  const result = analyzeDefinition(source);
  assert.equal(result.ok, true);
  assert.deepEqual(
    result.actions.map((a) => a.name),
    [
      '条件/~',
      'Same',
      'Same',
      'Switch',
      'Case',
      'Default',
      'Loop',
      'Until',
      'Inner',
      'Payload',
      'Future',
    ],
  );
  assert.equal(result.actions[0].pointer, '/actions/条件~1~0');
  assert.equal(result.actions[1].parent, result.actions[0].pointer);
  assert.equal(result.actions[8].depth, 2);
  for (const action of result.actions)
    assert.equal(JSON.parse(source.slice(action.span.start, action.span.end)), action.name);
});
test('runAfter targets are checked within exact branches and payloads do not declare actions', () => {
  const source = text({
    Outer: leaf,
    Scope: {
      type: 'Scope',
      actions: {
        Inner: { type: 'Compose', runAfter: { Outer: ['Succeeded'], Inner: ['Succeeded'] } },
      },
    },
  });
  const result = analyzeDefinition(source);
  assert.deepEqual(
    result.issues.map((i) => i.code),
    ['RUN_AFTER_TARGET_MISSING', 'RUN_AFTER_SELF_REFERENCE'],
  );
  assert.deepEqual(
    result.issues.map((i) => JSON.parse(source.slice(i.span.start, i.span.end))),
    ['Outer', 'Inner'],
  );
});
test('cycles are reported independently of insertion order and acyclic diamonds are accepted', () => {
  const action = (...names) => ({
    type: 'Compose',
    runAfter: Object.fromEntries(names.map((name) => [name, ['Succeeded']])),
  });
  const result = analyzeDefinition(
    text({ A: action('B'), B: action('C'), C: action('A'), D: action('B') }),
  );
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].code, 'RUN_AFTER_CYCLE');
  assert.equal(
    analyzeDefinition(text({ D: action('B', 'C'), C: action('A'), B: action('A'), A: action() }))
      .issues.length,
    0,
  );
});
test('a long runAfter chain resolves even when every prerequisite comes later', () => {
  const actions = {};
  for (let i = 5000; i > 0; i--) actions[`A${i}`] = { ...leaf, ...after(`A${i - 1}`) };
  actions.A0 = leaf;
  const result = analyzeDefinition(text(actions));
  assert.equal(result.actions.length, 5001);
  assert.deepEqual(result.issues, []);
});
test('overlapping runAfter cycles identify each repeated action in dependency order', () => {
  const source = text({
    Root: { ...leaf, ...after('A') },
    A: { ...leaf, ...after('B') },
    B: { ...leaf, ...after('C') },
    C: { ...leaf, ...after('B', 'A') },
  });
  const result = analyzeDefinition(source);
  assert.deepEqual(
    result.issues.map(({ code, subject, action, span }) => [
      code,
      subject,
      action.name,
      span.start,
      source.slice(span.start, span.end),
    ]),
    [
      ['RUN_AFTER_CYCLE', 'B → C', 'B', source.indexOf('"B": {'), '"B"'],
      ['RUN_AFTER_CYCLE', 'A → B → C', 'A', source.indexOf('"A": {'), '"A"'],
    ],
  );
});
test('invalid JSON and non-definitions suspend analysis without fabricating an empty valid result', () => {
  for (const source of ['{', '{}', '[1,2]', text({}).replace('"actions": {}', '"actions": []')]) {
    assert.equal(analyzeDefinition(source).ok, false);
  }
});
test('source index uses the last duplicate key consistently with JSON.parse and preserves exact bytes', () => {
  const source =
    '{"$schema":"x","contentVersion":"1","triggers":{},"actions":{"A":{"type":"Compose"},"A":{"type":"Scope","actions":{"B":{}}}}}';
  const result = analyzeDefinition(source);
  assert.equal(result.actions[0].span.start, source.lastIndexOf('"A"'));
  assert.equal(result.actions[0].value.type, 'Scope');
  assert.equal(
    source.slice(
      result.source.values.get('/actions/A').start,
      result.source.values.get('/actions/A').end,
    ),
    '{"type":"Scope","actions":{"B":{}}}',
  );
});

test('static references report missing actions but ignore literal text, quoting and dynamic names', () => {
  const source = text({
    Existing: leaf,
    Use: {
      type: 'Compose',
      inputs: [
        "@outputs('existing')",
        "@outputs('Missing')",
        "Text @{body('Absent')}",
        "plain outputs('NotAnExpression')",
        "@@outputs('Escaped')",
        "@@{outputs('AlsoEscaped')}",
        "@concat('outputs(''Quoted'')', outputs('Missing2'))",
        "@outputs(parameters('dynamic'))",
        "@myoutputs('NotAFunction')",
        "@outputs('uncertain''quote')",
        "@{body('unfinished')",
      ],
      metadata: { text: "@outputs('NotExecutable')" },
    },
  });
  const result = analyzeDefinition(source);
  assert.deepEqual(
    result.issues.map((issue) => issue.subject),
    ['Missing', 'Absent', 'Missing2'],
  );
  for (const issue of result.issues)
    assert.match(source.slice(issue.span.start, issue.span.end), /^(outputs|body)\('/);
});
test('static references locate missing loop and scope calls in values and keys', () => {
  const source = text({
    Existing: leaf,
    Use: {
      type: 'Compose',
      inputs: [
        "@ItEmS('Loop')?['id']",
        "Text @{RESULT( 'Scope' )}",
        { "@{iterationIndexes('Until')}": "@items('EXISTING')" },
        "@result('existing')",
        "@iterationIndexes('Existing')",
        "@items(parameters('dynamic'))",
        "@result('Extra', 1)",
        "@iterationIndexes('uncertain''quote')",
        "@concat('items(''Quoted'')', 'result(''Quoted'')')",
        "@@{iterationIndexes('Escaped')}",
        "@item().items('Member')",
        "@item()?.result('Member')",
        "@myIterationIndexes('Prefix')",
      ],
    },
  });
  assert.deepEqual(
    analyzeDefinition(source).issues.map(({ code, subject, span }) => [
      code,
      subject,
      source.slice(span.start, span.end),
    ]),
    [
      ['ACTION_REFERENCE_MISSING', 'Loop', "ItEmS('Loop')"],
      ['ACTION_REFERENCE_MISSING', 'Scope', "RESULT( 'Scope' )"],
      ['ACTION_REFERENCE_MISSING', 'Until', "iterationIndexes('Until')"],
    ],
  );
});
test('trigger expressions are checked and nested owners do not duplicate references', () => {
  const definition = JSON.parse(
    text({
      Container: {
        type: 'If',
        expression: "@outputs('MissingParent')",
        actions: {
          Nested: { type: 'Compose', inputs: "@outputs('MissingNested')" },
        },
        else: { actions: {} },
      },
    }),
  );
  definition.triggers.Start = {
    type: 'Request',
    conditions: ["@equals(outputs('MissingTrigger'), 1)"],
  };
  const result = analyzeDefinition(JSON.stringify(definition));
  assert.deepEqual(
    result.issues.map((issue) => [issue.subject, issue.action.name]),
    [
      ['MissingTrigger', 'Start'],
      ['MissingParent', 'Container'],
      ['MissingNested', 'Nested'],
    ],
  );
});
test('variable checks combine static expressions and mutation names without inferring branch execution order', () => {
  const result = analyzeDefinition(
    text({
      Use: { type: 'SetVariable', inputs: { name: 'VALUE', value: "@variables('Missing')" } },
      Initial: {
        type: 'InitializeVariable',
        inputs: { variables: [{ name: 'Value', type: 'string' }] },
      },
      Duplicate: {
        type: 'InitializeVariable',
        inputs: { variables: [{ name: 'value', type: 'string' }] },
      },
      Mutate: { type: 'AppendToArrayVariable', inputs: { name: 'Undeclared' } },
      Dynamic: { type: 'SetVariable', inputs: { name: "@parameters('name')" } },
    }),
  );
  assert.deepEqual(
    result.issues.map((issue) => [issue.code, issue.subject]),
    [
      ['VARIABLE_DUPLICATE_INITIALIZATION', 'value'],
      ['VARIABLE_NOT_INITIALIZED', 'Undeclared'],
      ['VARIABLE_NOT_INITIALIZED', 'Missing'],
    ],
  );
});
test('reference spans remain exact across JSON Unicode escapes and surrogate pairs', () => {
  const source = text({ Use: { type: 'Compose', inputs: "ไทย😀 @{outputs('Missing')}" } }).replace(
    'ไทย',
    '\\u0e44\\u0e17\\u0e22',
  );
  const result = analyzeDefinition(source);
  assert.equal(result.issues.length, 1);
  const span = result.issues[0].span;
  assert.equal(source.slice(span.start, span.end), "outputs('Missing')");
});

test('Select keys count variable uses and locate missing references in the key', () => {
  const source = text({
    Initial: {
      type: 'InitializeVariable',
      inputs: { variables: [{ name: 'Header' }, { name: 'Unused' }] },
    },
    "@{variables('Unused')}": leaf,
    Map: {
      type: 'Select',
      runAfter: { "@{variables('Unused')}": ['Succeeded'] },
      inputs: {
        select: {
          "@{variables('Header')}": '@item()',
          "😀/~ @{outputs('Absent')}": null,
          "@variables('Unknown')": 1,
          "@@variables('Unused')": 2,
        },
      },
    },
  }).replace('@{outputs', '\\u0040{outputs');
  assert.deepEqual(
    analyzeDefinition(source).issues.map(({ code, subject, action, span }) => [
      code,
      subject,
      action.name,
      source.slice(span.start, span.end),
    ]),
    [
      ['ACTION_REFERENCE_MISSING', 'Absent', 'Map', "outputs('Absent')"],
      ['VARIABLE_NOT_INITIALIZED', 'Unknown', 'Map', "variables('Unknown')"],
      ['VARIABLE_UNUSED', 'Unused', 'Initial', '"Unused"'],
    ],
  );
});

test('unused-variable advice requires a provably static document and points to its declaration', () => {
  const initial = {
    type: 'InitializeVariable',
    inputs: { variables: [{ name: 'Kept/~', type: 'string' }] },
  };
  const findings = (other) => analyzeDefinition(text({ Initial: initial, ...other }));
  const result = findings({
    Literal: {
      type: 'Compose',
      inputs: [
        "variables('Kept/~')",
        "@@variables('Kept/~')",
        "@concat('variables(''Kept/~'')', 'text')",
      ],
    },
  });
  assert.deepEqual(
    result.issues.map((issue) => [issue.code, issue.subject]),
    [['VARIABLE_UNUSED', 'Kept/~']],
  );
  assert.equal(
    JSON.parse(result.text.slice(result.issues[0].span.start, result.issues[0].span.end)),
    'Kept/~',
  );
  for (const action of [
    { type: 'Compose', inputs: "@variables('kept/~')" },
    { type: 'SetVariable', inputs: { name: 'KEPT/~', value: 'used' } },
    { type: 'Compose', inputs: "@variables(parameters('name'))" },
    { type: 'Select', inputs: { select: { "@variables(parameters('name'))": '@item()' } } },
    { type: 'Compose', metadata: { "@variables('Unknown')": 0 } },
    { type: 'Compose', inputs: "@variables('It''s uncertain')" },
    { type: 'SetVariable', inputs: { name: "@parameters('name')" } },
    { type: 'Compose', inputs: "Text @{variables('unfinished')" },
    { type: 'Compose', inputs: "@concat('unfinished" },
    { type: 'Compose', metadata: { future: "@variables('Kept/~')" } },
    { type: 'FutureContainer', actions: { Hidden: { inputs: "@variables('Kept/~')" } } },
  ])
    assert.equal(
      findings({ Use: action }).issues.filter((issue) => issue.code === 'VARIABLE_UNUSED').length,
      0,
      JSON.stringify(action),
    );
  const duplicate = findings({
    Duplicate: initial,
    Use: { type: 'Compose', inputs: "@variables(parameters('name'))" },
  });
  assert.deepEqual(
    duplicate.issues.map((issue) => issue.code),
    ['VARIABLE_DUPLICATE_INITIALIZATION'],
  );
});
test('shadowed duplicate object and array values do not create stale reference findings', () => {
  for (const old of ['{"hidden":"@outputs(\'Missing\')"}', '["@outputs(\'Missing\')"]']) {
    const source =
      '{"$schema":"x","contentVersion":"1","triggers":{},"actions":{"Use":{"type":"Compose","inputs":' +
      old +
      ',"inputs":"retained"}}}';
    const result = analyzeDefinition(source);
    assert.deepEqual(result.issues, []);
    assert.equal(result.actions[0].value.inputs, 'retained');
  }
});

const pairsOf = (before, after) =>
  pairActions(analyzeDefinition(text(before)), analyzeDefinition(text(after)));
const pairing = (before, after) =>
  [...pairsOf(before, after).byBefore.values()]
    .map(({ before, after, pureRename }) => ({
      from: before.path.slice(1).join('/'),
      to: after.path.slice(1).join('/'),
      pureRename,
    }))
    .sort((left, right) => (left.from < right.from ? -1 : 1));
const compose = (inputs, fields = {}) => ({ type: 'Compose', inputs, ...fields });
const withId = (id, inputs, fields = {}) =>
  compose(inputs, { metadata: { operationMetadataId: id }, ...fields });
const after = (...names) => ({
  runAfter: Object.fromEntries(names.map((name) => [name, ['Succeeded']])),
});

test('a unique operationMetadataId pairs an edited step only with the same type and operation', () => {
  assert.deepEqual(pairing({ Old: withId('m', 1) }, { New: withId('m', 2) }), [
    { from: 'Old', to: 'New', pureRename: false },
  ]);
  const call = (operationId, body) => ({
    type: 'OpenApiConnection',
    metadata: { operationMetadataId: 'm' },
    inputs: { host: { operationId }, body },
  });
  assert.equal(pairing({ Old: call('Get', 1) }, { New: call('Get', 2) }).length, 1);
  assert.equal(pairing({ Old: call('Get', 1) }, { New: call('Send', 1) }).length, 0);
  assert.equal(
    pairing({ Old: withId('m', 1) }, { New: { ...withId('m', 1), type: 'Http' } }).length,
    0,
  );
  for (const [left, right] of [
    [{ A: withId('m', 1), B: withId('m', 2) }, { C: withId('m', 3) }],
    [{ A: withId('m', 1) }, { C: withId('m', 3), D: withId('m', 4) }],
  ])
    assert.deepEqual(pairing(left, right), []);
});

test('metadata identity overrides a pointer reused by a shifted step', () => {
  const pairs = pairing(
    { Step_1: withId('a', 1), Step_2: withId('b', 2), Step_3: withId('c', 3) },
    {
      Step_1: withId('a', 1),
      Step_2: withId('new', 9),
      Step_3: withId('b', 2),
      Step_4: withId('c', 3),
    },
  );
  assert.deepEqual(
    pairs.map(({ from, to }) => [from, to]),
    [
      ['Step_1', 'Step_1'],
      ['Step_2', 'Step_3'],
      ['Step_3', 'Step_4'],
    ],
  );
  assert.ok(
    pairs.every(({ pureRename }) => !pureRename),
    'old names taken by other steps are not plain renames',
  );
});

test('renames propagate through every static action reference and runAfter', () => {
  const chain = (prefix) => ({
    [`${prefix}_Get`]: compose('source'),
    [`${prefix}_It's`]: compose(`@outputs('${prefix}_Get')`, after(`${prefix}_Get`)),
    [`${prefix}_Loop`]: {
      type: 'Foreach',
      foreach: `@body('${prefix}_It''s')`,
      actions: {
        Item: compose(`@items('${prefix}_Loop')`),
        Text: compose(`Hi @{actionBody('${prefix}_get')} @{actionOutputs('${prefix}_Get')}`),
      },
      ...after(`${prefix}_It's`),
    },
    [`${prefix}_Until`]: {
      type: 'Until',
      expression: '@equals(1, 1)',
      actions: { Index: compose(`@iterationIndexes('${prefix}_Until')`) },
    },
    [`${prefix}_Final`]: compose(`@result('${prefix}_Loop')`, after(`${prefix}_Loop`)),
  });
  const pairs = pairing(chain('010'), chain('020'));
  assert.equal(pairs.length, 8);
  assert.ok(
    pairs.every(({ from, to, pureRename }) => pureRename && to === from.replace('010', '020')),
  );

  const missed = chain('020');
  missed['020_Final'].inputs = "@result('020_Get')";
  assert.equal(
    pairing(chain('010'), missed).some(({ from }) => from === '010_Final'),
    false,
  );
});

test('a dynamic or newly bound reference never fabricates a structural pair', () => {
  const dynamic = compose("@outputs(variables('name'))");
  assert.deepEqual(pairing({ '010_A': dynamic }, { '020_A': dynamic }), []);
  const dangling = compose("@outputs('Later')");
  assert.deepEqual(pairing({ '010_A': dangling }, { '020_A': dangling, Later: compose(1) }), []);
  assert.deepEqual(pairing({ '010_A': dangling }, { '020_A': dangling }), [
    { from: '010_A', to: '020_A', pureRename: true },
  ]);
});

test('bare scopes pair through all of their children or a unique empty stem', () => {
  const scope = (actions, fields = {}) => ({ type: 'Scope', actions, ...fields });
  assert.deepEqual(pairing({ Try: scope({}) }, { Catch: scope({}) }), []);
  assert.deepEqual(pairing({ '010_Try': scope({}) }, { '020_Try': scope({}) }), [
    { from: '010_Try', to: '020_Try', pureRename: true },
  ]);
  assert.deepEqual(
    pairing({ '010_Try': scope({}) }, { '020_Try': scope({}), '030_Try': scope({}) }),
    [],
  );
  const children = { A: compose('a'), B: compose('b') };
  assert.deepEqual(pairing({ Old: scope(children) }, { New: scope(children) }), [
    { from: 'Old', to: 'New', pureRename: true },
    { from: 'Old/actions/A', to: 'New/actions/A', pureRename: true },
    { from: 'Old/actions/B', to: 'New/actions/B', pureRename: true },
  ]);
  const extended = { ...children, C: compose('c') };
  assert.deepEqual(pairing({ Old: scope(children) }, { New: scope(extended) }), [
    { from: 'Old/actions/A', to: 'New/actions/A', pureRename: false },
    { from: 'Old/actions/B', to: 'New/actions/B', pureRename: false },
  ]);
  assert.deepEqual(
    pairing(
      { Old: scope(children) },
      { New: scope({ A: children.A }), Other: scope({ B: children.B }) },
    ).map(({ from }) => from),
    ['Old/actions/A', 'Old/actions/B'],
  );
  assert.deepEqual(
    pairing({ Old: scope({}, { description: 'x' }) }, { New: scope({}, { description: 'x' }) }),
    [{ from: 'Old', to: 'New', pureRename: true }],
  );
});

test('inserting a step at the head and renumbering a long sequence keeps every step identity', () => {
  const sequence = (names) =>
    Object.fromEntries(
      names.map((stem, index) => {
        const name = (position) => `${String(position + 1).padStart(3, '0')}_${names[position]}`;
        return [
          name(index),
          compose(
            /[1-9]$/.test(stem) ? `@outputs('${name(index - 1)}')` : `value ${stem}`,
            index ? after(name(index - 1)) : {},
          ),
        ];
      }),
    );
  const stems = Array.from({ length: 249 }, (_, index) => `Step${index}`);
  const pairs = pairing(sequence(stems), sequence(['Inserted', ...stems]));
  assert.equal(pairs.length, 249);
  for (const { from, to } of pairs) assert.equal(to.slice(4), from.slice(4));
  assert.deepEqual(
    pairs.filter(({ pureRename }) => !pureRename).map(({ from }) => from),
    ['001_Step0'],
    'only the first step gained a prerequisite',
  );
});

test('equal settings do not pair across stems while a step with the same stem remains', () => {
  assert.deepEqual(
    pairing({ '001_Init': compose('x') }, { '001_New': compose('x'), '002_Init': compose('y') }),
    [],
  );
  assert.deepEqual(pairing({ '001_Init': compose('x') }, { '001_New': compose('x') }), [
    { from: '001_Init', to: '001_New', pureRename: true },
  ]);
});

test('steps with equal settings keep their identity through renumbering by their stems', () => {
  const stop = { type: 'Terminate', inputs: { runStatus: 'Failed' } };
  const flowOf = (first, second) => ({
    [`${first}_Catch_Load`]: { type: 'Scope', actions: { [`${first}1_Stop_Load`]: stop } },
    [`${second}_Catch_Save`]: { type: 'Scope', actions: { [`${second}1_Stop_Save`]: stop } },
  });
  assert.deepEqual(pairing(flowOf('01', '02'), flowOf('02', '03')), [
    { from: '01_Catch_Load', to: '02_Catch_Load', pureRename: true },
    {
      from: '01_Catch_Load/actions/011_Stop_Load',
      to: '02_Catch_Load/actions/021_Stop_Load',
      pureRename: true,
    },
    { from: '02_Catch_Save', to: '03_Catch_Save', pureRename: true },
    {
      from: '02_Catch_Save/actions/021_Stop_Save',
      to: '03_Catch_Save/actions/031_Stop_Save',
      pureRename: true,
    },
  ]);
});

test('a surviving mention of the old name is not a pure rename', () => {
  const renamed = { New: compose('a') };
  const mentions = [
    { Use: compose("@body('OLD')") },
    { Use: compose(1, after('Old')) },
    { Outer: { type: 'Scope', description: 'd', actions: { old: compose('nested') } } },
    { Use: compose("@outputs(concat('Ol', 'd'))") },
  ];
  for (const extra of mentions)
    assert.deepEqual(
      pairing({ Old: compose('a') }, { ...renamed, ...extra }),
      [{ from: 'Old', to: 'New', pureRename: false }],
      JSON.stringify(extra),
    );
  assert.deepEqual(
    pairing({ Old: compose('a') }, { ...renamed, Use: compose("@concat('Ol', 'd')") }),
    [{ from: 'Old', to: 'New', pureRename: true }],
    'a computed string outside an action reference is not a mention',
  );
});

test('a deep tower of renamed bare scopes pairs completely and quickly', () => {
  const tower = (prefix) =>
    Array.from({ length: 200 }).reduce(
      (actions, _, depth) => ({ [`${prefix}_${depth}`]: { type: 'Scope', actions } }),
      { [`${prefix}_Leaf`]: compose('leaf') },
    );
  const [before, after] = ['Old', 'New'].map((prefix) => analyzeDefinition(text(tower(prefix))));
  const started = performance.now();
  const pairs = [...pairActions(before, after).byBefore.values()];
  const elapsed = performance.now() - started;
  assert.equal(pairs.length, 201);
  assert.ok(pairs.every(({ pureRename }) => pureRename));
  assert.ok(elapsed < 1000, `took ${elapsed} ms`);
});

test('container-like payload keys and container presence count as settings', () => {
  for (const key of ['actions', 'else', 'cases', 'default']) {
    const payload = (value) => compose('same', { [key]: { actions: { Fake: compose(value) } } });
    assert.deepEqual(pairing({ Old: payload(1) }, { New: payload(2) }), [], key);
    assert.deepEqual(pairing({ Old: payload(1) }, { New: payload(1) }), [
      { from: 'Old', to: 'New', pureRename: true },
    ]);
  }
  const condition = { type: 'If', expression: '@equals(1, 2)', actions: {} };
  assert.deepEqual(
    pairing({ Old: { ...condition, else: { actions: {} } } }, { New: condition }),
    [],
  );
});

test('a step moved to another branch is paired without being a pure rename', () => {
  const branches = (yes, no) => ({
    If: { type: 'If', expression: '@equals(1, 2)', actions: yes, else: { actions: no } },
  });
  assert.deepEqual(pairing(branches({ A: compose('a') }, {}), branches({}, { A: compose('a') })), [
    { from: 'If', to: 'If', pureRename: false },
    { from: 'If/actions/A', to: 'If/else/actions/A', pureRename: false },
  ]);
});

test('form data and multipart references fold with a rename only when they follow it', () => {
  const steps = (name, reference) => ({
    [name]: compose('source'),
    Use: compose(`@${reference}`),
  });
  for (const call of [
    (name) => `formDataValue('${name}', 'field')`,
    (name) => `formDataMultiValues('${name}' , 'field')`,
    (name) => `multipartBody('${name}', 0)`,
  ]) {
    const renamed = (reference) =>
      pairing(steps('Old', call('Old')), steps('New', reference)).find(
        ({ from }) => from === 'Old',
      );
    assert.equal(renamed(call('New')).pureRename, true, call('New'));
    assert.equal(renamed(call('Old')).pureRename, false, call('Old'));
  }
});

test('references in dynamic object keys follow the same rename rules as values', () => {
  const steps = (name, ...references) => ({
    [name]: compose('source'),
    Rows: {
      type: 'Select',
      inputs: {
        from: '@triggerBody()',
        select: Object.fromEntries(references.map((key) => [`@{outputs('${key}')}`, '@item()'])),
      },
    },
  });
  const folded = (...references) =>
    pairing(steps('Old', 'Old'), steps('New', ...references))
      .filter(({ from }) => from === 'Old')
      .map(({ pureRename }) => pureRename);
  assert.deepEqual(folded('New'), [true]);
  assert.deepEqual(folded('Old'), [false]);

  const rows = (name, reference) => {
    const { [name]: source, Rows } = steps(name, reference);
    return { [name]: source, [`${name}_Rows`]: Rows };
  };
  assert.deepEqual(pairing(rows('Old', 'Old'), rows('New', 'New')), [
    { from: 'Old', to: 'New', pureRename: true },
    { from: 'Old_Rows', to: 'New_Rows', pureRename: true },
  ]);

  const { equivalent } = pairsOf(steps('Old', 'Old'), steps('New', 'New'));
  assert.equal(equivalent({ "@{body('Old')}": 1 }, { "@{body('New')}": 1 }), true);
  assert.equal(equivalent({ "@{body('Old')}": 1 }, { "@{body('New')}": 2 }), false);
  assert.equal(
    equivalent({ "@{body('Old')}": 1, "@{body('OLD')}": 1 }, { "@{body('New')}": 1, other: 1 }),
    false,
    'two keys cannot collapse into one',
  );
  const dynamic = { "@{body(variables('name'))}": 1 };
  assert.equal(equivalent(dynamic, { ...dynamic }), true, 'an untouched dynamic key is unchanged');
});

test('scanExpressionString extracts variable, result, and trigger references alongside existing fields', () => {
  const staticScan = scanExpressionString(
    "@{equals(variables('Count'), 1)} @{result('010_Try')} @{outputs('020_Get')} @{triggerBody()?['id']} @{item()}",
  );
  assert.deepEqual(
    staticScan.references.map((r) => r.name),
    ['010_Try', '020_Get'],
  );
  assert.deepEqual(staticScan.resultReferences, ['010_Try']);
  assert.deepEqual(staticScan.variableReferences, ['Count']);
  assert.equal(staticScan.hasTriggerReference, true);
  assert.equal(staticScan.hasItemCall, true);
  assert.equal(staticScan.uncertainActionReferences, false);
  assert.equal(staticScan.uncertainVariableReferences, false);

  for (const triggerExpr of [
    '@trigger()',
    '@triggerOutputs()',
    "@{triggerBody()?['x']}",
    "@triggerFormDataValue('id')",
    "@triggerFormDataMultiValues('id')",
    '@triggerMultipartBody(0)',
  ]) {
    assert.equal(scanExpressionString(triggerExpr).hasTriggerReference, true, triggerExpr);
  }
  assert.equal(scanExpressionString('@obj.trigger()').hasTriggerReference, false);
  assert.equal(scanExpressionString('@mytriggerBody()').hasTriggerReference, false);

  const escapedVar = scanExpressionString("@variables('It''s_Var')");
  assert.deepEqual(escapedVar.variableReferences, ["It's_Var"]);
  assert.equal(escapedVar.uncertainVariableReferences, false);

  const dynamicVar = scanExpressionString("@variables(parameters('varName'))");
  assert.deepEqual(dynamicVar.variableReferences, []);
  assert.equal(dynamicVar.uncertainVariableReferences, true);
  assert.equal(dynamicVar.uncertainActionReferences, false);

  const unclosed = scanExpressionString("@{variables('unfinished");
  assert.equal(unclosed.uncertainVariableReferences, true);
  assert.equal(unclosed.uncertainActionReferences, true);
});

test('normalizeScopeLock and toggleScopeLockPointers maintain a valid action antichain', () => {
  const analyzed = analyzeDefinition(
    text({
      '010_Scope': {
        type: 'Scope',
        actions: {
          '011_Inner': compose('a'),
          '012_Nested': {
            type: 'If',
            expression: '@true',
            actions: { '013_Leaf': compose('b') },
            else: { actions: { '014_ElseLeaf': compose('c') } },
          },
        },
      },
      '010_Scope_Other': compose('sibling-prefix'),
      '020_Final': compose('end'),
    }),
  );

  assert.deepEqual(
    normalizeScopeLock(analyzed, [
      '/actions/Missing',
      '/actions/020_Final',
      '/actions/010_Scope/actions/012_Nested/actions/013_Leaf',
      '/actions/010_Scope',
      '/actions/010_Scope_Other',
    ]),
    ['/actions/010_Scope', '/actions/010_Scope_Other', '/actions/020_Final'],
  );

  let locked = new Set();
  assert.deepEqual([...toggleScopeLockPointers(analyzed, locked, '/actions/DoesNotExist')], []);

  locked = toggleScopeLockPointers(
    analyzed,
    locked,
    '/actions/010_Scope/actions/012_Nested/actions/013_Leaf',
  );
  locked = toggleScopeLockPointers(
    analyzed,
    locked,
    '/actions/010_Scope/actions/012_Nested/else/actions/014_ElseLeaf',
  );
  locked = toggleScopeLockPointers(analyzed, locked, '/actions/010_Scope_Other');
  assert.deepEqual(
    [...locked],
    [
      '/actions/010_Scope/actions/012_Nested/actions/013_Leaf',
      '/actions/010_Scope/actions/012_Nested/else/actions/014_ElseLeaf',
      '/actions/010_Scope_Other',
    ],
  );

  locked = toggleScopeLockPointers(analyzed, locked, '/actions/010_Scope');
  assert.deepEqual([...locked], ['/actions/010_Scope', '/actions/010_Scope_Other']);

  locked = toggleScopeLockPointers(analyzed, locked, '/actions/010_Scope/actions/011_Inner');
  assert.deepEqual(
    [...locked],
    ['/actions/010_Scope/actions/011_Inner', '/actions/010_Scope_Other'],
  );

  locked = toggleScopeLockPointers(analyzed, locked, '/actions/010_Scope/actions/011_Inner');
  assert.deepEqual([...locked], ['/actions/010_Scope_Other']);
});

test('scope locks and reachability ignore step annotations but retain payload and tracked references', () => {
  const reference = "@outputs('Source')";
  const annotations = {
    description: reference,
    metadata: { note: reference, dynamic: "@outputs(parameters('name'))" },
  };
  const analyzed = analyzeDefinition(
    JSON.stringify({
      $schema: 'test',
      contentVersion: '1',
      triggers: {
        Manual: { type: 'Request', ...annotations },
        WithInput: { type: 'Request', inputs: { metadata: reference } },
      },
      actions: {
        Source: compose('value'),
        Annotated: compose('literal', annotations),
        Description: compose({ description: reference }),
        Metadata: compose({ metadata: { note: reference } }),
        Tracked: compose('literal', { trackedProperties: { description: reference } }),
      },
    }),
  );
  const origins = ['/actions/Source'];
  const lock = describeScopeLock(analyzed, origins);
  assert.deepEqual(lock.referencedOutputs[0].referencedBy, [
    'Description',
    'Metadata',
    'Tracked',
    'WithInput',
  ]);
  assert.equal(lock.uncertainReferences, false);
  const report = analyzeReachability(analyzed, origins);
  assert.deepEqual(
    report.data.map((item) => item.name),
    ['Description', 'Metadata', 'Tracked'],
  );
  assert.deepEqual(
    report.unreachable.map((item) => item.name),
    ['Annotated'],
  );
  assert.equal(report.hasDynamicReferences, false);
});

test('describeScopeLock extracts cross-boundary outputs, runAfter, shared variables, and dynamic uncertainty', () => {
  const makeFlow = (extraOutside = {}, extraInside = {}) =>
    analyzeDefinition(
      JSON.stringify({
        $schema: 'test',
        contentVersion: '1',
        triggers: {
          Manual: {
            type: 'Request',
            conditions: ["@equals(variables('SharedFromTrigger'), 'go')"],
          },
        },
        actions: {
          '001_Init': {
            type: 'InitializeVariable',
            inputs: {
              variables: [
                { name: 'SharedTotal', type: 'integer', value: 0 },
                { name: 'SharedFromTrigger', type: 'string', value: 'go' },
                { name: 'OuterOnly', type: 'string', value: 'x' },
              ],
            },
          },
          '010_Scope': {
            type: 'Scope',
            ...after('001_Init'),
            actions: {
              '011_InitInner': {
                type: 'InitializeVariable',
                inputs: {
                  variables: [
                    { name: 'InnerDeclaredShared', type: 'string', value: 'init' },
                    { name: 'InnerPrivate', type: 'string', value: 'secret' },
                  ],
                },
              },
              '012_Work': compose("@concat(variables('sharedtotal'), variables('InnerPrivate'))"),
              '013_SetTriggerVar': {
                type: 'SetVariable',
                inputs: { name: 'sharedfromtrigger', value: 'done' },
              },
              ...extraInside,
            },
          },
          '020_Switch': {
            type: 'Switch',
            expression: "@outputs('012_work')",
            ...after('010_Scope'),
            cases: {},
            default: { actions: {} },
          },
          '030_Use': compose(
            "@{result('010_Scope')} @{body('012_Work')} @{variables('INNERDECLAREDSHARED')}",
            after('020_Switch'),
          ),
          '040_MutateShared': {
            type: 'IncrementVariable',
            inputs: { name: 'SHAREDTOTAL', value: 1 },
            ...after('030_Use'),
          },
          ...extraOutside,
        },
      }),
    );

  const base = makeFlow();
  assert.equal(describeScopeLock(base, []), null);
  assert.equal(describeScopeLock(base, ['/actions/Unknown']), null);

  const innerDynamicFlow = makeFlow(
    {},
    { '014_DynamicInside': compose("@variables(parameters('onlyInside'))") },
  );
  const contract = describeScopeLock(innerDynamicFlow, [
    '/actions/010_Scope',
    '/actions/010_Scope/actions/012_Work',
  ]);
  assert.deepEqual(contract, {
    targets: [
      {
        pointer: '/actions/010_Scope',
        name: '010_Scope',
        type: 'Scope',
        isContainer: true,
      },
    ],
    referencedOutputs: [
      {
        name: '010_Scope',
        pointer: '/actions/010_Scope',
        referencedBy: ['020_Switch', '030_Use'],
      },
      {
        name: '012_Work',
        pointer: '/actions/010_Scope/actions/012_Work',
        referencedBy: ['020_Switch', '030_Use'],
      },
    ],
    sharedVariables: [
      {
        name: 'InnerDeclaredShared',
        initializedInside: true,
        referencedOutside: ['030_Use'],
      },
      {
        name: 'SharedTotal',
        initializedInside: false,
        referencedOutside: ['001_Init', '040_MutateShared'],
      },
      {
        name: 'SharedFromTrigger',
        initializedInside: false,
        referencedOutside: ['001_Init', 'Manual'],
      },
    ],
    uncertainReferences: false,
  });

  const switchTarget = describeScopeLock(innerDynamicFlow, [
    '/actions/020_Switch',
    '/actions/030_Use',
  ]);
  assert.deepEqual(
    switchTarget.targets.map((t) => [t.name, t.isContainer]),
    [
      ['020_Switch', true],
      ['030_Use', false],
    ],
  );

  for (const dynamicOutside of [
    { '050_DynAction': compose("@outputs(parameters('step'))") },
    { '050_DynVar': compose("@variables(parameters('var'))") },
    { '050_DynSet': { type: 'SetVariable', inputs: { name: "@parameters('var')", value: 1 } } },
  ]) {
    assert.equal(
      describeScopeLock(makeFlow(dynamicOutside), ['/actions/010_Scope']).uncertainReferences,
      true,
      JSON.stringify(dynamicOutside),
    );
  }
});

test('classifyActionBoundary and formatOperationLabel strictly reflect WDL types and raw host metadata', () => {
  const analyzed = analyzeDefinition(
    text({
      SharePointGet: {
        type: 'OpenApiConnection',
        inputs: {
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_sharepointonline',
            connectionName: 'shared_sharepointonline_1',
            operationId: 'GetItems',
          },
        },
      },
      ConnFallback: {
        type: 'ApiConnectionWebhook',
        inputs: { host: { connectionName: 'shared_teams', operationId: 'PostMessage' } },
      },
      OpOnly: {
        type: 'OpenApiConnectionNotification',
        inputs: { host: { operationId: 'Subscribe' } },
      },
      HttpPost: { type: 'Http', inputs: { method: 'POST', uri: 'https://example.test' } },
      HttpDynamicMethod: {
        type: 'HttpWebhook',
        inputs: { method: "@parameters('method')", subscribe: {} },
      },
      ChildFlow: { type: 'Workflow', inputs: { host: { workflowReferenceName: 'child' } } },
      Apim: { type: 'ApiManagement', inputs: {} },
      AzureFunc: { type: 'Function', inputs: {} },
      Reply: { type: 'Response', inputs: { statusCode: 200 } },
      Stop: { type: 'Terminate', inputs: { runStatus: 'Failed' } },
      Calc: compose('hello'),
    }),
  );

  const summary = Object.fromEntries(
    analyzed.actions.map((action) => [
      action.name,
      [classifyActionBoundary(action), formatOperationLabel(action)],
    ]),
  );
  assert.deepEqual(summary, {
    SharePointGet: ['external', 'shared_sharepointonline · GetItems'],
    ConnFallback: ['external', 'shared_teams · PostMessage'],
    OpOnly: ['external', 'Subscribe'],
    HttpPost: ['external', 'Http · POST'],
    HttpDynamicMethod: ['external', 'HttpWebhook'],
    ChildFlow: ['external', 'Workflow'],
    Apim: ['external', 'ApiManagement'],
    AzureFunc: ['external', 'Function'],
    Reply: ['termination', 'Response'],
    Stop: ['termination', 'Terminate'],
    Calc: ['internal', 'Compose'],
  });
});

test('analyzeReachability follows a long serial runAfter chain without data dependencies', () => {
  const names = Array.from({ length: 12_000 }, (_, index) => `Step${index}`);
  const actions = Object.fromEntries(
    names.map((name, index) => [name, compose('plain', index ? after(names[index - 1]) : {})]),
  );
  const report = analyzeReachability(analyzeDefinition(text(actions)), ['/actions/Step0']);
  assert.deepEqual(
    report.controlOnly.map((item) => item.name),
    names.slice(1),
  );
  assert.deepEqual(report.data, []);
  assert.deepEqual(report.unreachable, []);
});

test('analyzeReachability reports reverse-ordered and cyclic readers once in document order', () => {
  const analyzed = analyzeDefinition(
    text({
      End: compose("@outputs('Join')"),
      Join: compose("@concat(outputs('Left'), outputs('Right'), outputs('End'))"),
      Right: compose("@outputs('Source')"),
      Left: compose("@outputs('source')"),
      Source: compose("@variables('Count')"),
      Unrelated: compose("@outputs('Unrelated')"),
    }),
  );
  const report = analyzeReachability(analyzed, [], { seedVariables: ['COUNT'] });
  assert.deepEqual(
    report.data.map((item) => item.name),
    ['End', 'Join', 'Right', 'Left', 'Source'],
  );
  assert.deepEqual(
    report.unreachable.map((item) => item.name),
    ['Unrelated'],
  );
});

test('analyzeReachability separates data, controlOnly, and unreachable across branches, loops, and broken runAfter', () => {
  const analyzed = analyzeDefinition(
    JSON.stringify({
      $schema: 'test',
      contentVersion: '1',
      triggers: { Manual: { type: 'Request', kind: 'Button' } },
      actions: {
        '001_Init': {
          type: 'InitializeVariable',
          inputs: { variables: [{ name: 'Count', type: 'integer', value: 0 }] },
        },
        '002_ParallelTriggerReader': compose("@triggerBody()?['user']"),
        '010_If': {
          type: 'If',
          expression: '@equals(1, 1)',
          ...after('001_Init'),
          actions: {
            '011_Edit': compose('edited'),
            '012_UseEdit': compose("@outputs('011_Edit')", after('011_Edit')),
            '013_SetCount': {
              type: 'SetVariable',
              inputs: { name: 'Count', value: 5 },
              ...after('011_Edit'),
            },
            '014_ControlInsideIf': compose('plain', after('011_Edit')),
            '015_ParallelInsideIf': compose('untouched'),
            '016_BrokenInsideIf': compose('broken', after('MissingTarget')),
          },
          else: {
            actions: {
              '017_ElseReadCount': compose("@variables('Count')"),
              '018_ElsePlain': compose('else'),
            },
          },
        },
        '020_Switch': {
          type: 'Switch',
          expression: '@1',
          ...after('010_If'),
          cases: {
            A: { actions: { '021_CaseA': compose('caseA') } },
          },
          default: {
            actions: {
              '022_DefaultBroken': compose('broken', after('NoSuchStep')),
            },
          },
        },
        '030_ScopeWrap': {
          type: 'Scope',
          ...after('020_Switch'),
          actions: {
            '031_ReadCount': {
              type: 'IncrementVariable',
              inputs: { name: 'Count', value: 1 },
            },
          },
        },
        '040_CatchResult': compose("@result('030_ScopeWrap')", after('030_ScopeWrap')),
        '050_Loop': {
          type: 'Foreach',
          foreach: "@outputs('012_UseEdit')",
          ...after('030_ScopeWrap'),
          actions: {
            '051_LoopItem': compose("@item()?['id']"),
            '052_SelectOwnItem': {
              type: 'Select',
              inputs: { from: '@createArray(1, 2)', select: { col: '@item()' } },
              ...after('051_LoopItem'),
            },
            '053_SelectOuterItem': {
              type: 'Select',
              inputs: { from: "@item()?['rows']", select: { col: '@item()' } },
              ...after('051_LoopItem'),
            },
          },
        },
        '060_Send': {
          type: 'Http',
          inputs: { method: 'POST', uri: 'https://example.test' },
          ...after('050_Loop'),
        },
      },
    }),
  );

  const fromEdit = analyzeReachability(analyzed, ['/actions/010_If/actions/011_Edit']);
  assert.deepEqual(fromEdit.originPointers, ['/actions/010_If/actions/011_Edit']);
  assert.equal(fromEdit.hasDynamicReferences, false);
  assert.deepEqual(
    fromEdit.data.map((item) => item.name),
    ['012_UseEdit', '050_Loop', '051_LoopItem', '053_SelectOuterItem'],
  );
  assert.deepEqual(
    fromEdit.controlOnly.map((item) => item.name),
    [
      '013_SetCount',
      '014_ControlInsideIf',
      '020_Switch',
      '021_CaseA',
      '030_ScopeWrap',
      '031_ReadCount',
      '040_CatchResult',
      '052_SelectOwnItem',
      '060_Send',
    ],
  );
  assert.deepEqual(
    fromEdit.unreachable.map((item) => item.name),
    [
      '001_Init',
      '002_ParallelTriggerReader',
      '010_If',
      '015_ParallelInsideIf',
      '016_BrokenInsideIf',
      '017_ElseReadCount',
      '018_ElsePlain',
      '022_DefaultBroken',
    ],
  );
  const sendItem = fromEdit.controlOnly.find((item) => item.name === '060_Send');
  assert.deepEqual(sendItem, {
    pointer: '/actions/060_Send',
    name: '060_Send',
    type: 'Http',
    boundary: 'external',
    operationLabel: 'Http · POST',
  });

  const fromSetCount = analyzeReachability(analyzed, ['/actions/010_If/actions/013_SetCount']);
  assert.deepEqual(
    fromSetCount.data.map((item) => item.name),
    ['031_ReadCount', '040_CatchResult'],
    'IncrementVariable reads Count inside 030_ScopeWrap, tainting result(030_ScopeWrap), while exclusive else branch 017_ElseReadCount stays unreachable',
  );
  assert.ok(fromSetCount.unreachable.some((item) => item.name === '017_ElseReadCount'));

  const fromIfCondition = analyzeReachability(analyzed, ['/actions/010_If'], {
    expandContainers: false,
  });
  assert.deepEqual(fromIfCondition.originPointers, ['/actions/010_If']);
  assert.ok(fromIfCondition.controlOnly.some((item) => item.name === '011_Edit'));
  assert.ok(fromIfCondition.controlOnly.some((item) => item.name === '017_ElseReadCount'));
  assert.ok(fromIfCondition.unreachable.some((item) => item.name === '016_BrokenInsideIf'));

  const fromTrigger = analyzeReachability(analyzed, ['/triggers/Manual']);
  assert.deepEqual(fromTrigger.originPointers, ['/triggers/Manual']);
  assert.deepEqual(
    fromTrigger.data.map((item) => item.name),
    ['002_ParallelTriggerReader'],
  );
  assert.ok(fromTrigger.controlOnly.some((item) => item.name === '001_Init'));
  assert.ok(fromTrigger.unreachable.some((item) => item.name === '016_BrokenInsideIf'));
  assert.ok(fromTrigger.unreachable.some((item) => item.name === '022_DefaultBroken'));
});

test('analyzeReachability models variable observation across common loops, parallel branches, and exclusive Switch cases', () => {
  const loopAndBranches = analyzeDefinition(
    text({
      '001_Init': {
        type: 'InitializeVariable',
        inputs: {
          variables: [
            { name: 'LoopVar', type: 'string', value: '' },
            { name: 'ParallelVar', type: 'string', value: '' },
            { name: 'SwitchVar', type: 'string', value: '' },
            { name: 'Done', type: 'boolean', value: false },
          ],
        },
      },
      '005_ReadBeforeWrite': compose("@variables('ParallelVar')", after('001_Init')),
      '010_ParallelWrite': {
        type: 'SetVariable',
        inputs: { name: 'ParallelVar', value: 'p' },
        ...after('005_ReadBeforeWrite'),
      },
      '011_ParallelRead': compose("@variables('ParallelVar')", after('005_ReadBeforeWrite')),
      '020_Loop': {
        type: 'Foreach',
        foreach: '@createArray(1, 2)',
        ...after('001_Init'),
        actions: {
          '021_EarlyReadInLoop': compose("@variables('LoopVar')"),
          '022_BranchInLoop': {
            type: 'If',
            expression: '@true',
            ...after('021_EarlyReadInLoop'),
            actions: {
              '023_WriteInTrue': {
                type: 'SetVariable',
                inputs: { name: 'LoopVar', value: 'next' },
              },
            },
            else: {
              actions: {
                '024_ReadInElseNextIter': compose("@variables('LoopVar')"),
              },
            },
          },
        },
      },
      '030_Switch': {
        type: 'Switch',
        expression: '@1',
        ...after('001_Init'),
        cases: {
          One: {
            actions: {
              '031_CaseOneWrite': {
                type: 'SetVariable',
                inputs: { name: 'SwitchVar', value: 'one' },
              },
            },
          },
          Two: {
            actions: {
              '032_CaseTwoRead': compose("@variables('SwitchVar')"),
            },
          },
        },
        default: { actions: {} },
      },
      '040_Until': {
        type: 'Until',
        expression: "@equals(variables('Done'), true)",
        ...after('001_Init'),
        actions: {
          '041_MarkDone': {
            type: 'SetVariable',
            inputs: { name: 'Done', value: true },
          },
        },
      },
    }),
  );

  const parallelReport = analyzeReachability(loopAndBranches, ['/actions/010_ParallelWrite']);
  assert.deepEqual(
    parallelReport.data.map((item) => item.name),
    ['011_ParallelRead'],
    'parallel reader observes write while strictly upstream 005_ReadBeforeWrite does not',
  );
  assert.ok(parallelReport.unreachable.some((item) => item.name === '005_ReadBeforeWrite'));

  const loopReport = analyzeReachability(loopAndBranches, [
    '/actions/020_Loop/actions/022_BranchInLoop/actions/023_WriteInTrue',
  ]);
  assert.deepEqual(
    loopReport.data.map((item) => item.name),
    ['021_EarlyReadInLoop', '024_ReadInElseNextIter'],
    'readers inside a common enclosing Foreach observe writes on later iterations',
  );

  const switchReport = analyzeReachability(loopAndBranches, [
    '/actions/030_Switch/cases/One/actions/031_CaseOneWrite',
  ]);
  assert.deepEqual(switchReport.data, []);
  assert.ok(switchReport.unreachable.some((item) => item.name === '032_CaseTwoRead'));

  const untilReport = analyzeReachability(loopAndBranches, [
    '/actions/040_Until/actions/041_MarkDone',
  ]);
  assert.deepEqual(
    untilReport.data.map((item) => item.name),
    ['040_Until'],
  );
});
