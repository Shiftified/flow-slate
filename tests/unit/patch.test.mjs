import assert from 'node:assert/strict';
import test from 'node:test';
import { writeCapability } from '../../.cache/node/contracts/editor.js';
import { structurallyEqual } from '../../.cache/node/core/definition.js';
import {
  applyAnswer,
  fence,
  PATCH_ISSUES,
  PatchError,
  parseAnswer,
} from '../../.cache/node/core/patch.js';

const hash = 'a'.repeat(64);
const source = {
  $schema: 'test',
  contentVersion: '1',
  triggers: {},
  actions: { 'a/b~c': { type: 'Compose', inputs: ['first'] } },
  unknown: { keep: 1 },
};
const envelope = (patch, baseSha256 = hash) =>
  parseAnswer(fence(JSON.stringify({ baseSha256, summary: 'Edit', patch }), 'json'));

test('atomic patch preserves unknown fields and handles escaped keys and array insertion', () => {
  const next = applyAnswer(
    source,
    envelope([
      { op: 'add', path: '/actions/a~1b~0c/inputs/-', value: 'second' },
      { op: 'replace', path: '/actions/a~1b~0c/inputs/0', value: 'changed' },
    ]),
    hash,
  );
  const value = next.definition;
  assert.deepEqual(value.unknown, { keep: 1 });
  assert.deepEqual(value.actions['a/b~c'].inputs, ['changed', 'second']);
});
test('malformed, unsafe and unsupported patches fail without modifying the source', () => {
  for (const path of [
    '/actions/~2x',
    '/__proto__/polluted',
    '/constructor/prototype/polluted',
    '/actions/a~1b~0c/inputs/01',
    '/missing/value',
  ]) {
    assert.throws(() => applyAnswer(source, envelope([{ op: 'add', path, value: true }]), hash));
    assert.deepEqual(source.unknown, { keep: 1 });
  }
  assert.equal({}.polluted, undefined);
  assert.throws(() => envelope([{ op: 'move', path: '/actions/a' }]), { code: 'PATCH_INVALID' });
  assert.throws(() =>
    applyAnswer(
      source,
      envelope([
        { op: 'add', path: '/unknown/ok', value: true },
        { op: 'remove', path: '/missing' },
      ]),
      hash,
    ),
  );
  assert.equal(source.unknown.ok, undefined);
});
test('wrong bases, invalid final structures and non-envelope answers are refused', () => {
  assert.throws(() => applyAnswer(source, envelope([], 'b'.repeat(64)), hash), {
    code: 'PATCH_BASE_MISMATCH',
  });
  assert.throws(() => applyAnswer(source, envelope([{ op: 'remove', path: '/triggers' }]), hash), {
    code: 'PATCH_RESULT_INVALID',
  });
  for (const value of ['[]', 'null', '{}', JSON.stringify([envelope([])])])
    assert.throws(() => parseAnswer(value), { code: 'PATCH_INVALID' });
});
test('chat text accepts one complete envelope, never a choice between different edits', () => {
  const first = envelope([{ op: 'add', path: '/note', value: '} " {' }]);
  const body = JSON.stringify(first);
  const oversized = JSON.stringify({ ...first, patch: Array(501).fill(first.patch[0]) });
  assert.throws(() => parseAnswer(oversized + body), { code: 'PATCH_AMBIGUOUS' });
  assert.deepEqual(parseAnswer(`{"example":"test"}${body}`), first);
  for (const input of [
    body,
    fence(body, ''),
    `提案 ${body} 以上`,
    `OK\n${fence(body, 'json')}\nDone`,
    `Notes [\r\n\`\`\`json\r\n${body}\r\n\`\`\``,
    `説明 {"\n${fence(body, 'json')}`,
    `I replaced the leading [ in A.\n${body}`,
    `Removed ( [ and { from both.\n${body}`,
    `${body}\n${body}`,
  ])
    assert.deepEqual(parseAnswer(input), first);
  assert.throws(() => parseAnswer(`${body}\n${JSON.stringify(envelope([]))}`), {
    code: 'PATCH_AMBIGUOUS',
  });
  const second = JSON.stringify({ ...first, summary: 'Alternative', patch: [] });
  for (const prose of [
    'Replaced "[" with "(".',
    'Replaced "{" with "(".',
    'Removed "[".',
    'Use "{" instead.',
    'The key is "["',
    'Use "[" or "{" here.',
  ]) {
    assert.throws(() => parseAnswer(`${body}\n${prose}\n${second}`), { code: 'PATCH_AMBIGUOUS' });
    assert.deepEqual(parseAnswer(`${prose}\n${body}`), first);
  }
  assert.throws(
    () => parseAnswer(`${body}\nNotes [\n${fence(body, 'json')}\n${fence(second, 'json')}`),
    (error) => {
      assert.equal(error.code, 'PATCH_AMBIGUOUS');
      assert.deepEqual(error.choices, [
        {
          text: body,
          summary: 'Edit',
          count: 1,
          firstPath: '/note',
          firstValue: JSON.stringify(first.patch[0].value),
        },
        { text: second, summary: 'Alternative', count: 0 },
      ]);
      return true;
    },
  );
  for (const nested of [
    `[${body}]`,
    `[${body}`,
    `{"example": ${body}`,
    `"["example", ${body}]`,
    `"[${JSON.stringify('a"b')}, ${body}]`,
    `"{"example": ${body}`,
    `["[", ${body}`,
    `{"{": ${body}`,
    `[1, ${body}`,
    `[-1, ${body}`,
    `[null, ${body}`,
    `[ /* first */ ${body}`,
  ])
    assert.throws(() => parseAnswer(fence(nested, 'json')), { code: 'PATCH_INVALID' });
  assert.throws(() => envelope(Array(501).fill({ op: 'remove', path: '/name' })), {
    code: 'PATCH_TOO_LARGE',
  });
});
test('a large paste with many unclosed brackets is refused quickly', () => {
  const started = performance.now();
  assert.throws(() => parseAnswer('if (x) {\n'.repeat(20_000)), { code: 'PATCH_INVALID' });
  assert.ok(performance.now() - started < 1000);
});
test('operation comments are metadata but a comment inside a value remains definition data', () => {
  const operation = { op: 'add', path: '/note', value: { comment: 'keep' } };
  assert.deepEqual(envelope([{ ...operation, comment: 'explanation' }]).patch, [operation]);
  for (const extra of [{ comment: [] }, { from: '/x' }]) {
    assert.throws(() => envelope([{ ...operation, ...extra }]), { code: 'PATCH_INVALID' });
  }
});
test('empty answers remain recoverable and code fences contain arbitrary backtick content', () => {
  assert.equal(envelope([]).patch.length, 0);
  assert.ok(fence('```literal````').startsWith('`````text'));
  const large = '`x'.repeat(150_000);
  assert.equal(fence(large), `\`\`\`\`text\n${large}\n\`\`\`\``);
  assert.equal(structurallyEqual({ a: 1, b: [2] }, { b: [2], a: 1 }), true);
  assert.equal(structurallyEqual({ a: [1, 2] }, { a: [2, 1] }), false);
});
test('only the exact numeric Published state allows upload; draft state locks editing', () => {
  assert.equal(writeCapability(0), 'writable');
  assert.equal(writeCapability(1), 'draft');
  for (const value of [2, 3, null, undefined, '0', false, {}, 99])
    assert.equal(writeCapability(value), 'protected');
});

test('applyAnswer with lockedPointers enforces target scope boundaries without mutating source', () => {
  assert.equal(
    PATCH_ISSUES.indexOf('PATCH_OUTSIDE_SCOPE'),
    PATCH_ISSUES.indexOf('PATCH_PATH_INVALID') + 1,
  );
  assert.equal(
    PATCH_ISSUES.indexOf('PATCH_RESULT_INVALID'),
    PATCH_ISSUES.indexOf('PATCH_OUTSIDE_SCOPE') + 1,
  );

  const scopedSource = {
    $schema: 'test',
    contentVersion: '1',
    triggers: { Manual: { type: 'Request' } },
    actions: {
      '010_Scope': {
        type: 'Scope',
        actions: {
          '011_Keep': { type: 'Compose', inputs: 'before' },
          '012_Old': { type: 'Compose', inputs: 'remove-me' },
        },
      },
      '010_Scope_Other': { type: 'Compose', inputs: 'outside-sibling' },
      'a/b~c': { type: 'Compose', inputs: ['first'] },
    },
  };
  const snapshot = structuredClone(scopedSource);
  const lockedPointers = ['/actions/010_Scope', '/actions/a~1b~0c'];

  const empty = applyAnswer(scopedSource, envelope([]), hash, { lockedPointers });
  assert.deepEqual(empty.definition.actions['010_Scope_Other'].inputs, 'outside-sibling');

  const updated = applyAnswer(
    scopedSource,
    envelope([
      { op: 'replace', path: '/actions/010_Scope/actions/011_Keep/inputs', value: 'after' },
      {
        op: 'add',
        path: '/actions/010_Scope/actions/011a_Inserted',
        value: { type: 'Compose', inputs: 'local-suffix' },
      },
      { op: 'remove', path: '/actions/010_Scope/actions/012_Old' },
      { op: 'replace', path: '/actions/a~1b~0c/inputs/0', value: 'escaped-ok' },
    ]),
    hash,
    { lockedPointers },
  );
  assert.equal(updated.definition.actions['010_Scope'].actions['011_Keep'].inputs, 'after');
  assert.equal(
    updated.definition.actions['010_Scope'].actions['011a_Inserted'].inputs,
    'local-suffix',
  );
  assert.equal(updated.definition.actions['010_Scope'].actions['012_Old'], undefined);
  assert.deepEqual(updated.definition.actions['a/b~c'].inputs, ['escaped-ok']);

  const replacedRoot = applyAnswer(
    scopedSource,
    envelope([
      {
        op: 'replace',
        path: '/actions/010_Scope',
        value: { type: 'Scope', actions: { '011_Replaced': { type: 'Compose', inputs: 'whole' } } },
      },
    ]),
    hash,
    { lockedPointers },
  );
  assert.equal(
    replacedRoot.definition.actions['010_Scope'].actions['011_Replaced'].inputs,
    'whole',
  );

  for (const [ops, rejectedPath] of [
    [
      [{ op: 'replace', path: '/actions/010_Scope_Other/inputs', value: 'collision' }],
      '/actions/010_Scope_Other/inputs',
    ],
    [[{ op: 'remove', path: '/actions/010_Scope' }], '/actions/010_Scope'],
    [[{ op: 'remove', path: '/actions/a~1b~0c' }], '/actions/a~1b~0c'],
    [
      [
        { op: 'replace', path: '/actions/010_Scope/actions/011_Keep/inputs', value: 'in-scope' },
        { op: 'add', path: '/actions/020_NewOutside', value: { type: 'Compose', inputs: 1 } },
      ],
      '/actions/020_NewOutside',
    ],
    [
      [{ op: 'replace', path: '/triggers/Manual/type', value: 'Recurrence' }],
      '/triggers/Manual/type',
    ],
    [[{ op: 'replace', path: '', value: scopedSource }], ''],
  ]) {
    assert.throws(
      () => applyAnswer(scopedSource, envelope(ops), hash, { lockedPointers }),
      (error) => {
        assert.ok(error instanceof PatchError);
        assert.equal(error.code, 'PATCH_OUTSIDE_SCOPE');
        assert.equal(error.path, rejectedPath);
        return true;
      },
    );
    assert.deepEqual(scopedSource, snapshot);
  }
});

test('applyAnswer rejects unreplaced __DONOR_ tokens anywhere in patch paths, keys, or values while allowing prose references', () => {
  assert.equal(PATCH_ISSUES.at(-1), 'PATCH_DONOR_PLACEHOLDER');
  const snapshot = structuredClone(source);

  const proseOnly = parseAnswer(
    fence(
      JSON.stringify({
        baseSha256: hash,
        summary: 'Missing target value for __DONOR_1__',
        messageMarkdown:
          'NEEDS_INFORMATION: Please provide the SharePoint site URL for `__DONOR_1__`.',
        patch: [],
      }),
      'json',
    ),
  );
  const unchanged = applyAnswer(source, proseOnly, hash);
  assert.deepEqual(unchanged.definition.actions['a/b~c'].inputs, ['first']);

  for (const [ops, expectedPath] of [
    [
      [{ op: 'replace', path: '/actions/a~1b~0c/inputs', value: '__DONOR_1__' }],
      '/actions/a~1b~0c/inputs',
    ],
    [
      [
        {
          op: 'add',
          path: '/actions/020_Get',
          value: {
            type: 'OpenApiConnection',
            inputs: {
              parameters: {
                'item/Title': "@concat('__DONOR_2__', 'x')",
              },
            },
          },
        },
      ],
      '/actions/020_Get/inputs/parameters/item~1Title',
    ],
    [
      [
        {
          op: 'replace',
          path: '/actions/a~1b~0c/inputs',
          value: ['safe', { nested: ['ok', '__DONOR_3__'] }],
        },
      ],
      '/actions/a~1b~0c/inputs/1/nested/1',
    ],
    [
      [
        {
          op: 'add',
          path: '/actions/020_Key',
          value: {
            type: 'Compose',
            inputs: { 'bad/key__DONOR_1__': 'value' },
          },
        },
      ],
      '/actions/020_Key/inputs/bad~1key__DONOR_1__',
    ],
    [
      [
        {
          op: 'add',
          path: '/actions/020___DONOR_1__',
          value: { type: 'Compose', inputs: 'ok' },
        },
      ],
      '/actions/020___DONOR_1__',
    ],
  ]) {
    assert.throws(
      () => applyAnswer(source, envelope(ops), hash),
      (error) => {
        assert.ok(error instanceof PatchError);
        assert.equal(error.code, 'PATCH_DONOR_PLACEHOLDER');
        assert.equal(error.path, expectedPath);
        return true;
      },
    );
    assert.deepEqual(source, snapshot);
  }
});
