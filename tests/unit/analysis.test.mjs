import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeDefinition, pairActions } from '../../.cache/node/core/analysis.js';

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
