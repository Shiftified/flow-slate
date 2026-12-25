import assert from 'node:assert/strict';
import test from 'node:test';
import {
  inspectDefinition,
  matchesBackupTarget,
  readDefinition,
  readImportedDefinition,
} from '../../.cache/node/core/definition.js';

const base = { $schema: 'schema', contentVersion: '1.0.0.0', triggers: {}, actions: {} };
for (const [text, issue] of [
  ['', 'INVALID_JSON'],
  ['{', 'INVALID_JSON'],
  ['null', 'INVALID_DEFINITION'],
  ['[]', 'INVALID_DEFINITION'],
  ['true', 'INVALID_DEFINITION'],
  ['{}', 'MISSING_DEFINITION_FIELDS'],
  [JSON.stringify({ ...base, actions: [] }), 'INVALID_CONTAINERS'],
  [JSON.stringify({ ...base, triggers: null }), 'INVALID_CONTAINERS'],
]) {
  test(`refuse ${text.slice(0, 45)} with ${issue}`, () =>
    assert.deepEqual(readDefinition(text), { ok: false, issue }));
}
test('retains exact text and unknown root/nested data', () => {
  const text = `  ${JSON.stringify({ ...base, custom: { future: ['値', 'ภาษาไทย', 1] }, actions: { A: { type: 'FutureAction', opaque: { keep: true } } } }, null, 2)}\n`;
  const result = readDefinition(text);
  assert.equal(result.ok, true);
  assert.equal(result.text, text);
  assert.deepEqual(result.definition, JSON.parse(text));
  assert.deepEqual(result.definition.actions.A.opaque, { keep: true });
});
test('does not impose a closed schema on extra properties', () => {
  const result = readDefinition(
    '{"$schema":"s","contentVersion":"1","triggers":{},"actions":{},"__proto__":{"keep":true}}',
  );
  assert.equal(result.ok, true);
  assert.equal(Object.hasOwn(result.definition, '__proto__'), true);
  assert.equal({}.keep, undefined);
});
test('reports top-level counts, not an invented total over nested actions', () => {
  const text = JSON.stringify({
    ...base,
    triggers: { Start: {} },
    actions: { Group: { actions: { Nested: {} } }, End: {} },
  });
  assert.deepEqual(inspectDefinition(text), { ok: true, summary: { triggers: 1, actions: 2 } });
});
test('inspection never returns a copy of the business document', () => {
  const result = inspectDefinition(JSON.stringify({ ...base, companySecret: 'private' }));
  assert.equal(JSON.stringify(result).includes('private'), false);
  assert.equal(Object.hasOwn(result, 'definition'), false);
});

test('readImportedDefinition auto-detects raw FlowSlate JSON and preserves exact text and unknown fields', () => {
  const raw = `  ${JSON.stringify(
    {
      ...base,
      provider: 'flowrp',
      clientdata: { custom: true },
      extraRoot: { note: 'keep' },
      actions: { Compose_1: { type: 'Compose', inputs: 'hi', customMeta: [1, 2] } },
    },
    null,
    4,
  )}\n`;
  const result = readImportedDefinition(raw);
  assert.equal(result.ok, true);
  assert.equal(result.format, 'definition');
  assert.equal('target' in result, false);
  assert.equal(result.text, raw);
  assert.deepEqual(result.definition, JSON.parse(raw));
});

test('matchesBackupTarget ignores case only for workflow IDs', () => {
  const target = {
    provider: 'dataverse',
    environment: 'https://company.crm.dynamics.com',
    workflowId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  };
  assert.ok(
    matchesBackupTarget({ ...target, workflowId: target.workflowId.toUpperCase() }, target),
  );
  for (const change of [
    { provider: 'flowrp' },
    { environment: target.environment.toUpperCase() },
    { workflowId: '11111111-1111-1111-1111-111111111111' },
  ]) {
    assert.equal(matchesBackupTarget({ ...target, ...change }, target), false);
  }
});

test('readImportedDefinition preserves the backup target without copying wrapper metadata into the definition', () => {
  const inner = {
    ...base,
    unknownField: { keep: 'inner' },
    actions: { Send: { type: 'Compose', inputs: 'payload' } },
  };
  const dataverseBackup = JSON.stringify({
    environment: 'https://other.crm.dynamics.com',
    workflowId: '99999999-9999-9999-9999-999999999999',
    etag: 'W/"42"',
    clientdata: {
      properties: {
        definition: inner,
        connectionReferences: { shared_teams: { connectionName: 'foreign-conn' } },
      },
    },
  });
  const dvResult = readImportedDefinition(dataverseBackup);
  assert.deepEqual(dvResult, {
    ok: true,
    format: 'dataverse-backup',
    target: {
      provider: 'dataverse',
      environment: 'https://other.crm.dynamics.com',
      workflowId: '99999999-9999-9999-9999-999999999999',
    },
    text: JSON.stringify(inner, null, 2),
    definition: inner,
  });

  const flowRpBackup = JSON.stringify({
    provider: 'flowrp',
    environment: 'Default-11111111-1111-1111-1111-111111111111',
    workflowId: '88888888-8888-8888-8888-888888888888',
    definition: inner,
    connectionReferences: { shared_mail: { connectionName: 'foreign-mail' } },
  });
  const rpResult = readImportedDefinition(flowRpBackup);
  assert.deepEqual(rpResult, {
    ok: true,
    format: 'flowrp-backup',
    target: {
      provider: 'flowrp',
      environment: 'Default-11111111-1111-1111-1111-111111111111',
      workflowId: '88888888-8888-8888-8888-888888888888',
    },
    text: JSON.stringify(inner, null, 2),
    definition: inner,
  });
});

for (const [label, payload, issue] of [
  ['invalid json', '{broken', 'INVALID_JSON'],
  ['non-object root', '[]', 'INVALID_DEFINITION'],
  [
    'flowrp backup missing workflowId',
    JSON.stringify({
      provider: 'flowrp',
      environment: 'env-1',
      workflowId: '   ',
      definition: base,
    }),
    'INVALID_DEFINITION',
  ],
  [
    'flowrp backup carrying clientdata',
    JSON.stringify({
      provider: 'flowrp',
      environment: 'env-1',
      workflowId: 'wf-1',
      clientdata: {},
      definition: base,
    }),
    'INVALID_DEFINITION',
  ],
  [
    'flowrp backup with broken inner containers',
    JSON.stringify({
      provider: 'flowrp',
      environment: 'env-1',
      workflowId: 'wf-1',
      definition: { ...base, actions: [] },
    }),
    'INVALID_CONTAINERS',
  ],
  [
    'dataverse backup missing environment',
    JSON.stringify({
      environment: '',
      workflowId: 'wf-1',
      clientdata: { properties: { definition: base } },
    }),
    'INVALID_DEFINITION',
  ],
  [
    'dataverse backup missing clientdata.properties',
    JSON.stringify({ environment: 'https://env.test', workflowId: 'wf-1', clientdata: {} }),
    'INVALID_DEFINITION',
  ],
  [
    'dataverse backup missing inner definition fields',
    JSON.stringify({
      environment: 'https://env.test',
      workflowId: 'wf-1',
      clientdata: { properties: { definition: {} } },
    }),
    'MISSING_DEFINITION_FIELDS',
  ],
  ['raw object missing definition fields', '{}', 'MISSING_DEFINITION_FIELDS'],
]) {
  test(`readImportedDefinition rejects ${label} with ${issue}`, () => {
    assert.deepEqual(readImportedDefinition(payload), { ok: false, issue });
  });
}
