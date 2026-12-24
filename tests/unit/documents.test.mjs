import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  connectionReferenceSchema,
  documentSchema,
  donorActionsSchema,
  uploadResultSchema,
} from '../../.cache/node/contracts/editor.js';
import { ROUTES } from '../../.cache/node/contracts/protocol.js';
import { applicationRoutes } from '../../.cache/node/server/application.js';
import { createSession } from '../../.cache/node/server/auth/session.js';
import { AppError } from '../../.cache/node/server/errors.js';
import { createHttpServer } from '../../.cache/node/server/http.js';
import {
  createDocuments,
  localBackup,
  localBackupStore,
} from '../../.cache/node/server/microsoft/documents.js';
import { localFlowRpAttempts } from '../../.cache/node/server/microsoft/flow-rp-attempts.js';
import { createReader } from '../../.cache/node/server/microsoft/reads.js';

const tenant = '11111111-1111-1111-1111-111111111111';
const id = '22222222-2222-2222-2222-222222222222';
const owner = `${tenant}:person@example.test`;
const definition = {
  $schema: 'test',
  contentVersion: '1',
  triggers: {},
  actions: { Action: { type: 'Compose', inputs: 'before' } },
  unknown: { keep: 1 },
};
const next = JSON.stringify({
  ...definition,
  actions: { Action: { type: 'Compose', inputs: 'after' } },
});
function fixture(mode = 'success', componentstate = 0, persist = () => {}) {
  const oldClient = {
    properties: {
      definition,
      connectionReferences: { shared: { connectionName: 'actual-binding' } },
      unknown: 'preserve',
    },
    unknownRoot: [1, 2],
  };
  let row = {
    workflowid: id,
    name: 'Flow',
    clientdata: JSON.stringify(oldClient),
    category: 5,
    type: 1,
    componentstate,
    '@odata.etag': 'W/"1"',
  };
  let wrote = false;
  let readFailed = false;
  const reads = [];
  const writes = [];
  const backups = [];
  const session = createSession({
    tenantId: tenant,
    save: async () => {},
    run: async (args) =>
      args[1] === 'get-access-token'
        ? {
            accessToken: `test.${Buffer.from(JSON.stringify({ tid: tenant, oid: id })).toString('base64url')}.test`,
          }
        : { tenantId: tenant, user: { name: 'person@example.test' } },
  });
  let flowRpDef = definition;
  const fetchImpl = async (url, options) => {
    if (options.method === 'GET') reads.push(url);
    if (new URL(url).hostname === 'api.flow.microsoft.com')
      return Response.json({
        name: id,
        properties: { displayName: 'Local', definition: flowRpDef },
      });
    if (options.method === 'PATCH') {
      writes.push({ url, options });
      wrote = true;
      if (mode instanceof Response) return mode;
      if (mode !== 'reject' && mode !== 'lostUnchanged') {
        const saved = JSON.parse(JSON.parse(options.body).clientdata);
        persist(saved.properties.definition);
        row = {
          ...row,
          clientdata: JSON.stringify(saved),
          '@odata.etag': `W/"${writes.length + 1}"`,
        };
      }
      if (mode === 'mismatch')
        row = {
          ...row,
          clientdata: JSON.stringify({
            ...oldClient,
            properties: {
              ...oldClient.properties,
              definition: { ...definition, extra: 'external' },
            },
          }),
        };
      if (mode === 'unknown') readFailed = true;
      if (mode === 'lost' || mode === 'unknown' || mode === 'lostUnchanged')
        throw Error('connection lost');
      return new Response(null, { status: mode === 'reject' ? 412 : 204 });
    }
    if (readFailed) throw Error('read unavailable');
    return Response.json(row);
  };
  const service = createDocuments({
    session,
    inventory: {
      environment: () => ({ url: 'https://company.crm.dynamics.com' }),
      flowRpEnvironmentId: (envId) => envId,
    },
    reader: createReader(fetchImpl, async () => {}),
    fetchImpl,
    backup: async (value) => {
      if (mode === 'backupFail') throw Object.assign(Error('backup'), { code: 'BACKUP_FAILED' });
      backups.push(value);
    },
  });
  return {
    service,
    session,
    reads,
    writes,
    backups,
    oldClient,
    change: (value) => {
      row = { ...row, ...value };
    },
    changeFlowRp: (nextDefinition) => {
      flowRpDef = nextDefinition;
    },
    recover: () => {
      readFailed = false;
    },
    wrote: () => wrote,
  };
}
test('one conditional upload preserves clientdata/bindings, backs up first and verifies read-back', async () => {
  const openedOn = '2026-12-10T01:02:03Z';
  const savedOn = '2026-12-11T04:05:06Z';
  const f = fixture('success', 0, () => f.change({ statecode: 2, modifiedon: savedOn }));
  f.change({ statecode: 1, modifiedon: openedOn });
  const doc = await f.service.load(owner, tenant, id);
  assert.equal(doc.capability, 'writable');
  assert.equal(doc.state, 'active');
  assert.equal(doc.modifiedOn, openedOn);
  assert.equal(f.reads.length, 1);
  const selected = new URL(f.reads[0]).searchParams.get('$select').split(',');
  assert.ok(selected.includes('statecode'));
  assert.ok(selected.includes('modifiedon'));
  const result = uploadResultSchema.parse(await f.service.upload(owner, doc.sessionId, next));
  assert.equal(result.outcome, 'verified');
  assert.equal(result.document.state, 'inactive');
  assert.equal(result.document.modifiedOn, savedOn);
  assert.deepEqual(JSON.parse(result.document.text), JSON.parse(next));
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].options.headers['If-Match'], 'W/"1"');
  const body = JSON.parse(JSON.parse(f.writes[0].options.body).clientdata);
  assert.deepEqual(
    body.properties.connectionReferences,
    f.oldClient.properties.connectionReferences,
  );
  assert.equal(body.properties.unknown, 'preserve');
  assert.deepEqual(body.unknownRoot, [1, 2]);
  assert.deepEqual(f.backups[0].clientdata, f.oldClient);
});
const schedule = { frequency: 'Week', interval: 1, schedule: { weekDays: ['Monday'] } };
const scheduled = {
  ...definition,
  triggers: { 'Weekly/~': { type: 'Recurrence', recurrence: schedule } },
};
const trigger = (saved) => saved.triggers['Weekly/~'];
const supplement = (saved) => {
  trigger(saved).evaluatedRecurrence = structuredClone(schedule);
};

test('service-added evaluatedRecurrence verifies, keeps submitted text and updates the remote baseline', async () => {
  const submitted = JSON.stringify(scheduled);
  const f = fixture('success', 0, supplement);
  const doc = await f.service.load(owner, tenant, id);
  const result = await f.service.upload(owner, doc.sessionId, submitted);
  assert.equal(result.outcome, 'verified');
  assert.equal(result.document.text, submitted);
  assert.equal(result.document.pendingText, null);
  const edited = { ...scheduled, actions: JSON.parse(next).actions };
  assert.equal(
    (await f.service.upload(owner, doc.sessionId, JSON.stringify(edited))).outcome,
    'verified',
  );
  assert.equal(f.writes.length, 2);
  assert.equal(f.writes[1].options.headers['If-Match'], 'W/"2"');
  assert.deepEqual(
    trigger(f.backups[1].clientdata.properties.definition).evaluatedRecurrence,
    schedule,
  );
});

test('server-recomputed evaluatedRecurrence verifies even when submitted JSON carried a stale record', async () => {
  const updatedSchedule = { ...schedule, interval: 2 };
  const initialDefinition = {
    ...scheduled,
    triggers: {
      'Weekly/~': {
        type: 'Recurrence',
        recurrence: schedule,
        evaluatedRecurrence: schedule,
      },
    },
  };
  const f = fixture('success', 0, (saved) => {
    trigger(saved).evaluatedRecurrence = structuredClone(updatedSchedule);
  });
  const clientData = structuredClone(f.oldClient);
  clientData.properties.definition = structuredClone(initialDefinition);
  f.change({ clientdata: JSON.stringify(clientData) });
  const doc = await f.service.load(owner, tenant, id);
  const submittedDefinition = structuredClone(initialDefinition);
  trigger(submittedDefinition).recurrence = updatedSchedule;
  const submitted = JSON.stringify(submittedDefinition);
  const result = await f.service.upload(owner, doc.sessionId, submitted);
  assert.equal(result.outcome, 'verified');
  assert.equal(result.document.text, submitted);
  assert.equal(f.writes.length, 1);
});

test('reconciliation accepts the same service supplement without another write', async () => {
  const f = fixture('unknown', 0, supplement);
  const doc = await f.service.load(owner, tenant, id);
  const submitted = JSON.stringify(scheduled);
  assert.equal((await f.service.upload(owner, doc.sessionId, submitted)).outcome, 'unknown');
  f.recover();
  const result = await f.service.reconcile(owner, doc.sessionId);
  assert.equal(result.outcome, 'verified');
  assert.equal(result.document.text, submitted);
  assert.equal(f.writes.length, 1);
});

test('a previously stored supplement cannot verify a rejected or unchanged lost write', async () => {
  for (const mode of ['reject', 'lostUnchanged']) {
    const f = fixture(mode);
    const clientData = structuredClone(f.oldClient);
    clientData.properties.definition = structuredClone(scheduled);
    supplement(clientData.properties.definition);
    f.change({ clientdata: JSON.stringify(clientData) });
    const doc = await f.service.load(owner, tenant, id);
    const result = await f.service.upload(owner, doc.sessionId, JSON.stringify(scheduled));
    assert.equal(result.outcome, mode === 'reject' ? 'unchanged' : 'unknown');
    if (mode === 'lostUnchanged')
      assert.equal((await f.service.reconcile(owner, doc.sessionId)).outcome, 'unchanged');
    assert.equal(f.writes.length, 1);
  }
});

test('service supplement never masks meaningful read-back differences', async () => {
  const changedSchedule = { ...schedule, interval: 2 };
  for (const [submitted, persist] of [
    [
      scheduled,
      (stored) => {
        trigger(stored).evaluatedRecurrence = changedSchedule;
      },
    ],
    [
      scheduled,
      (stored) => {
        supplement(stored);
        trigger(stored).recurrence = changedSchedule;
      },
    ],
    [
      scheduled,
      (stored) => {
        supplement(stored);
        stored.actions.Action.inputs = 'other';
      },
    ],
    [
      scheduled,
      (stored) => {
        supplement(stored);
        stored.evaluatedRecurrence = schedule;
      },
    ],
    [
      { ...scheduled, triggers: { 'Weekly/~': { ...trigger(scheduled), type: 'Request' } } },
      supplement,
    ],
    [
      {
        ...scheduled,
        triggers: { 'Weekly/~': { ...trigger(scheduled), evaluatedRecurrence: null } },
      },
      supplement,
    ],
  ]) {
    const f = fixture('success', 0, persist);
    const doc = await f.service.load(owner, tenant, id);
    const text = JSON.stringify(submitted);
    assert.equal((await f.service.upload(owner, doc.sessionId, text)).outcome, 'conflict');
    await assert.rejects(f.service.upload(owner, doc.sessionId, text), { code: 'UPLOAD_PENDING' });
    assert.equal(f.writes.length, 1);
  }
});

test('drift, changed capability, wrong account and backup failure stop before a write', async () => {
  for (const mode of ['etag', 'clientdata', 'capability', 'owner', 'backupFail']) {
    const f = fixture(mode);
    const doc = await f.service.load(owner, tenant, id);
    if (mode === 'etag') f.change({ '@odata.etag': 'W/"9"' });
    if (mode === 'clientdata')
      f.change({ clientdata: JSON.stringify({ ...f.oldClient, extra: true }) });
    if (mode === 'capability') f.change({ componentstate: 1 });
    await assert.rejects(
      f.service.upload(
        mode === 'owner' ? `${tenant}:other@example.test` : owner,
        doc.sessionId,
        next,
      ),
    );
    assert.equal(f.writes.length, 0);
  }
});
test('protected exact-row states and non-solution sessions never upload', async () => {
  for (const state of [1, 2, 3, undefined, '0']) {
    const f = fixture('success', state);
    if (state === undefined) f.change({ componentstate: undefined });
    const doc = await f.service.load(owner, tenant, id);
    await assert.rejects(f.service.upload(owner, doc.sessionId, next), {
      code: 'FLOW_WRITE_PROTECTED',
    });
    assert.equal(f.writes.length, 0);
  }
  const f = fixture();
  const local = await f.service.load(owner, tenant, `flowrp~${id}`);
  assert.equal(local.capability, 'local');
  assert.equal(local.state, undefined);
  assert.equal(local.modifiedOn, undefined);
  assert.equal(f.reads.length, 1);
  await assert.rejects(f.service.upload(owner, local.sessionId, next), {
    code: 'FLOW_WRITE_PROTECTED',
  });
  assert.equal(f.writes.length, 0);
});

test('document open accepts identical list duplicates but cannot grant access for conflicting duplicates', async () => {
  const { session } = fixture();
  const listing = { name: id, properties: { displayName: 'Synthetic flow', userType: 'Owner' } };
  let conflict = false;
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/flows')) {
      if (url.searchParams.has('$filter')) return Response.json({ value: [] });
      const second = conflict
        ? { ...listing, properties: { ...listing.properties, userType: 'SharedWithMe' } }
        : structuredClone(listing);
      return Response.json({ value: [listing, second] });
    }
    return Response.json({ name: id, properties: { ...listing.properties, definition } });
  };
  const service = createDocuments({
    session,
    inventory: { environment: () => ({ url: 'https://example.test' }) },
    reader: createReader(fetchImpl),
    fetchImpl,
    backup: async () => {},
    flowRpAttempts: { read: async () => null, save: async () => {}, clear: async () => {} },
  });
  assert.equal((await service.load(owner, tenant, `flowrp~${id}`)).capability, 'writable');
  conflict = true;
  const local = await service.load(owner, tenant, `flowrp~${id}`);
  assert.equal(local.capability, 'local');
  await assert.rejects(service.upload(owner, local.sessionId, next), {
    code: 'FLOW_WRITE_PROTECTED',
  });
});
test('lost write response is verified from remote state without a second PATCH', async () => {
  const f = fixture('lost');
  const doc = await f.service.load(owner, tenant, id);
  assert.equal((await f.service.upload(owner, doc.sessionId, next)).outcome, 'verified');
  assert.equal(f.writes.length, 1);
});
test('unknown result blocks another write until explicit reconciliation', async () => {
  const f = fixture('unknown');
  const doc = await f.service.load(owner, tenant, id);
  assert.equal((await f.service.upload(owner, doc.sessionId, next)).outcome, 'unknown');
  await assert.rejects(f.service.upload(owner, doc.sessionId, next), { code: 'UPLOAD_PENDING' });
  f.recover();
  assert.equal((await f.service.reconcile(owner, doc.sessionId)).outcome, 'verified');
  assert.equal(f.writes.length, 1);
});

test('another editor or reopening the same flow cannot bypass an unresolved write', async () => {
  const f = fixture('unknown');
  const first = await f.service.load(owner, tenant, id);
  const second = await f.service.load(owner, tenant, id);
  assert.equal((await f.service.upload(owner, first.sessionId, next)).outcome, 'unknown');
  await assert.rejects(f.service.upload(owner, second.sessionId, next), { code: 'UPLOAD_PENDING' });
  const reopened = await f.service.load(owner, tenant, id);
  assert.equal(reopened.sessionId, first.sessionId);
  assert.equal(reopened.pendingText, next);
  assert.deepEqual(JSON.parse(reopened.text), definition);
  f.recover();
  assert.equal((await f.service.reconcile(owner, second.sessionId)).outcome, 'verified');
  assert.equal(f.writes.length, 1);
});

test('loading beyond the idle limit evicts the oldest untouched session and preserves a pending write', async () => {
  const f = fixture('unknown');
  const pending = await f.service.load(owner, tenant, id);
  assert.equal((await f.service.upload(owner, pending.sessionId, next)).outcome, 'unknown');

  const loadIdle = () => f.service.load(owner, tenant, `flowrp~${id}`);
  const touched = await loadIdle();
  const oldest = await loadIdle();
  for (let i = 0; i < 30; i += 1) await loadIdle();
  await assert.rejects(f.service.upload(owner, touched.sessionId, next), {
    code: 'FLOW_WRITE_PROTECTED',
  });
  const newest = await loadIdle();

  await assert.rejects(f.service.reconcile(owner, oldest.sessionId), { code: 'DOCUMENT_EXPIRED' });
  await assert.rejects(f.service.upload(owner, oldest.sessionId, next), {
    code: 'DOCUMENT_EXPIRED',
  });
  for (const doc of [touched, newest]) {
    await assert.rejects(f.service.upload(owner, doc.sessionId, next), {
      code: 'FLOW_WRITE_PROTECTED',
    });
  }
  f.recover();
  assert.equal((await f.service.reconcile(owner, pending.sessionId)).outcome, 'verified');
  assert.equal(f.writes.length, 1);
});

test('pruning and clearIdle preserve locked conflicts and pending reconciliations', async () => {
  for (const [mode, outcome] of [
    ['unknown', 'unknown'],
    ['mismatch', 'conflict'],
  ]) {
    const f = fixture(mode);
    const protectedDoc = await f.service.load(owner, tenant, id);
    assert.equal((await f.service.upload(owner, protectedDoc.sessionId, next)).outcome, outcome);

    let idle;
    for (let i = 0; i < 33; i += 1) idle = await f.service.load(owner, tenant, `flowrp~${id}`);
    f.service.clearIdle();
    await assert.rejects(f.service.upload(owner, idle.sessionId, next), {
      code: 'DOCUMENT_EXPIRED',
    });
    await assert.rejects(f.service.upload(owner, protectedDoc.sessionId, next), {
      code: 'UPLOAD_PENDING',
    });
    f.recover();
    assert.equal(
      (await f.service.reconcile(owner, protectedDoc.sessionId)).outcome,
      mode === 'unknown' ? 'verified' : 'conflict',
    );
    assert.equal(f.writes.length, 1);
  }
});

test('rejection stays unchanged and a mismatched read-back remains a conflict', async () => {
  for (const [mode, outcome] of [
    ['reject', 'unchanged'],
    ['mismatch', 'conflict'],
  ]) {
    const f = fixture(mode);
    const doc = await f.service.load(owner, tenant, id);
    assert.equal((await f.service.upload(owner, doc.sessionId, next)).outcome, outcome);
    assert.equal(f.writes.length, 1);
    if (mode === 'mismatch')
      await assert.rejects(f.service.upload(owner, doc.sessionId, next), {
        code: 'UPLOAD_PENDING',
      });
  }
});

test('Dataverse retains only a known rejection code and names from the submitted definition', async () => {
  const f = fixture(
    Response.json(
      {
        error: {
          code: '0x80060467',
          message:
            "Flow save failed with code 'OpenApiOperationParameterValidationFailed' and message 'Input parameter 'item/Title' in action '更新' has value 'private-value''",
          details: [{ token: 'private-token' }],
        },
      },
      { status: 400 },
    ),
  );
  const doc = await f.service.load(owner, tenant, id);
  const submitted = JSON.stringify({
    ...definition,
    actions: {
      Group: {
        type: 'Scope',
        actions: {
          更新: {
            type: 'OpenApiConnection',
            inputs: { parameters: { 'item/Title': 'private-value' } },
          },
        },
      },
    },
  });
  const result = await f.service.upload(owner, doc.sessionId, submitted);
  assert.deepEqual(uploadResultSchema.parse(result), {
    outcome: 'unchanged',
    document: null,
    rejection: {
      kind: 'definition',
      code: 'OpenApiOperationParameterValidationFailed',
      action: '更新',
      parameter: 'item/Title',
    },
  });
  assert.equal(f.writes.length, 1);
});
test('a status or arbitrary provider text cannot turn into a definition error or leak to the caller', async () => {
  for (const [status, rejection] of [
    [400, { kind: 'other' }],
    [401, { kind: 'auth' }],
    [403, { kind: 'permission' }],
    [404, { kind: 'missing' }],
    [409, { kind: 'conflict' }],
    [412, { kind: 'conflict' }],
    [422, { kind: 'other' }],
    [500, undefined],
  ]) {
    const f = fixture(
      Response.json(
        { error: { code: 'secret-code', message: "InvalidTemplate action 'Action' secret" } },
        { status },
      ),
    );
    const doc = await f.service.load(owner, tenant, id);
    const result = await f.service.upload(owner, doc.sessionId, next);
    assert.deepEqual(
      result,
      rejection
        ? { outcome: 'unchanged', document: null, rejection }
        : { outcome: 'unknown', document: null },
    );
    assert.equal(f.writes.length, 1);
  }
});
test('a lost response and an unchanged immediate read remain unknown until explicit reconciliation', async () => {
  const f = fixture('lostUnchanged');
  const doc = await f.service.load(owner, tenant, id);
  assert.equal((await f.service.upload(owner, doc.sessionId, next)).outcome, 'unknown');
  await assert.rejects(f.service.upload(owner, doc.sessionId, next), { code: 'UPLOAD_PENDING' });
  assert.equal((await f.service.reconcile(owner, doc.sessionId)).outcome, 'unchanged');
  assert.equal(f.writes.length, 1);
});
test('write session prevents auth mutation and releases the guard after failure', async () => {
  const f = fixture();
  await assert.rejects(
    f.session.withSession(async () => {
      await f.session.logout();
    }, true),
    { code: 'AUTH_BUSY' },
  );
  await f.session.logout();
});
test('real local backup persists the original data and refuses an unwritable target', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'FlowSlate backup '));
  try {
    await localBackup(directory)({ clientdata: { unknown: 'retained' } });
    const [name] = await readdir(directory);
    assert.deepEqual(JSON.parse(await readFile(path.join(directory, name), 'utf8')), {
      clientdata: { unknown: 'retained' },
    });
    const blocker = path.join(directory, 'file');
    await writeFile(blocker, 'x');
    await assert.rejects(localBackup(path.join(blocker, 'nested'))({}), { code: 'BACKUP_FAILED' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('real local HTTP load and upload routes preserve the write transaction and safe DTO', async () => {
  const f = fixture();
  const server = createHttpServer({
    webRoot: '.',
    api: applicationRoutes(f.session, {}, f.service),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (route, body) =>
    fetch(origin + route, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  try {
    const opened = await post(ROUTES.document, {
      account: owner,
      environmentId: tenant,
      flowId: id,
    });
    assert.equal(opened.status, 200);
    const document = await opened.json();
    assert.deepEqual(Object.keys(document).sort(), [
      'capability',
      'name',
      'pendingText',
      'sessionId',
      'text',
    ]);
    const response = await post(ROUTES.upload, {
      account: owner,
      sessionId: document.sessionId,
      text: next,
    });
    assert.equal(response.status, 200);
    const result = await response.text();
    assert.doesNotMatch(result, /Bearer|accessToken|actual-binding/);
    assert.equal(JSON.parse(result).outcome, 'verified');
    assert.equal(f.writes.length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('real local HTTP trigger summary reads both Dataverse and Flow RP flows and exposes trigger facts', async (t) => {
  const f = fixture();
  f.oldClient.properties.definition = {
    ...definition,
    triggers: {
      schedule: { type: 'Recurrence', recurrence: { interval: 1, frequency: 'Day' } },
      manual: { type: 'Request', kind: 'PowerAppV2' },
      notification: {
        type: 'OpenApiConnectionWebhook',
        inputs: {
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_sharepointonline',
            operationId: 'OnNewItem',
          },
          parameters: { list: 'private-list' },
        },
      },
      future: { type: 'Request', kind: 'Unrecognized' },
    },
  };
  f.change({ clientdata: JSON.stringify(f.oldClient) });
  f.changeFlowRp({
    ...definition,
    triggers: {
      When_a_new_response_is_submitted: {
        splitOn: "@triggerOutputs()?['body/value']",
        type: 'OpenApiConnectionWebhook',
        inputs: {
          parameters: { form_id: 'synthetic-form-id' },
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_microsoftforms',
            connectionName: 'shared_microsoftforms',
            operationId: 'CreateFormWebhook',
          },
        },
      },
    },
  });
  const server = createHttpServer({
    webRoot: '.',
    api: applicationRoutes(f.session, {}, f.service),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const summary = (values = {}) => {
    const query = new URLSearchParams({
      account: owner,
      environmentId: tenant,
      flowId: id,
      ...values,
    });
    return fetch(`${origin}${ROUTES.triggerSummary}?${query}`);
  };
  const response = await summary();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    triggers: [
      { kind: 'recurrence' },
      { kind: 'powerApps' },
      { kind: 'connectorWebhook', connector: 'shared_sharepointonline', operationId: 'OnNewItem' },
      { kind: 'unknown' },
    ],
  });
  const flowRpResponse = await summary({ flowId: `flowrp~${id}` });
  assert.equal(flowRpResponse.status, 200);
  assert.deepEqual(await flowRpResponse.json(), {
    triggers: [
      {
        kind: 'connectorWebhook',
        connector: 'shared_microsoftforms',
        operationId: 'CreateFormWebhook',
      },
    ],
  });
  assert.equal((await summary({ flowId: 'flowrp~bad-id' })).status, 400);
  assert.equal((await summary({ account: `${tenant}:other@example.test` })).status, 409);
  assert.equal(f.reads.length, 2);
  const upstream = new URL(f.reads[0]);
  assert.equal(upstream.origin, 'https://company.crm.dynamics.com');
  assert.equal(upstream.pathname, `/api/data/v9.2/workflows(${id})`);
  const flowRpUpstream = new URL(f.reads[1]);
  assert.equal(flowRpUpstream.hostname, 'api.flow.microsoft.com');
  assert.equal(
    flowRpUpstream.pathname,
    `/providers/Microsoft.ProcessSimple/environments/${tenant}/flows/${id}`,
  );
  assert.equal(f.writes.length, 0);
  assert.equal(f.backups.length, 0);
});

test('real local HTTP backup routes list matching backups newest-first, reject cross-flow or traversal reads, and never mutate held sessions', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'FlowSlate backup store '));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const missingDirectory = path.join(directory, 'backups');
  const f = fixture();
  const service = createDocuments({
    session: f.session,
    inventory: {
      environment: () => ({ url: 'https://company.crm.dynamics.com' }),
      flowRpEnvironmentId: (envId) => envId,
    },
    reader: createReader(
      async () => Response.json({}),
      async () => {},
    ),
    backup: localBackup(missingDirectory),
    backupStore: localBackupStore(missingDirectory),
  });
  const server = createHttpServer({
    webRoot: '.',
    api: applicationRoutes(f.session, {}, f.service),
  });
  const backupServer = createHttpServer({
    webRoot: '.',
    api: applicationRoutes(
      f.session,
      {
        environment: () => ({ url: 'https://company.crm.dynamics.com' }),
        flowRpEnvironmentId: (envId) => envId,
      },
      {
        ...f.service,
        listBackups: service.listBackups,
        readBackup: service.readBackup,
      },
    ),
  });
  server.close();
  backupServer.listen(0, '127.0.0.1');
  await once(backupServer, 'listening');
  t.after(async () => {
    backupServer.closeAllConnections();
    await new Promise((resolve) => backupServer.close(resolve));
  });
  const origin = `http://127.0.0.1:${backupServer.address().port}`;
  const getBackups = (params = {}) =>
    fetch(
      `${origin}${ROUTES.backups}?${new URLSearchParams({
        account: owner,
        environmentId: tenant,
        flowId: id,
        ...params,
      })}`,
    );
  const getBackup = (backupId, params = {}) =>
    fetch(
      `${origin}${ROUTES.backup}?${new URLSearchParams({
        account: owner,
        environmentId: tenant,
        flowId: id,
        backupId,
        ...params,
      })}`,
    );
  const post = (route, body) =>
    fetch(origin + route, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  const emptyResponse = await getBackups();
  assert.equal(emptyResponse.status, 200);
  assert.deepEqual(await emptyResponse.json(), { backups: [] });

  await localBackup(missingDirectory)({});
  await rm(path.join(missingDirectory, (await readdir(missingDirectory))[0]));

  const olderDef = { ...definition, actions: { Action: { type: 'Compose', inputs: 'older-dv' } } };
  const newerDef = { ...definition, actions: { Action: { type: 'Compose', inputs: 'newer-dv' } } };
  const flowRpBackupDef = {
    ...definition,
    actions: { Action: { type: 'Compose', inputs: 'flowrp-backup' } },
  };
  const olderFile = '1700000001000-older.json';
  const newerFile = '1700000009000-newer.json';
  const otherFlowFile = '1700000009500-other-flow.json';
  const flowRpFile = '1700000008000-flowrp.json';
  const malformedFile = '1700000009999-malformed.json';

  await writeFile(
    path.join(missingDirectory, olderFile),
    JSON.stringify({
      environment: 'https://company.crm.dynamics.com',
      workflowId: id.toUpperCase(),
      etag: 'W/"old"',
      clientdata: {
        properties: {
          definition: olderDef,
          connectionReferences: { secretConn: { connectionName: 'do-not-expose' } },
        },
      },
    }),
  );
  await writeFile(
    path.join(missingDirectory, newerFile),
    JSON.stringify({
      environment: 'https://company.crm.dynamics.com',
      workflowId: id,
      etag: 'W/"new"',
      clientdata: { properties: { definition: newerDef } },
    }),
  );
  await writeFile(
    path.join(missingDirectory, otherFlowFile),
    JSON.stringify({
      environment: 'https://company.crm.dynamics.com',
      workflowId: '33333333-3333-3333-3333-333333333333',
      etag: 'W/"other"',
      clientdata: { properties: { definition } },
    }),
  );
  await writeFile(
    path.join(missingDirectory, flowRpFile),
    JSON.stringify({
      provider: 'flowrp',
      environment: tenant,
      workflowId: id,
      definition: flowRpBackupDef,
      connectionReferences: { secretRp: { connectionName: 'do-not-expose' } },
    }),
  );
  await writeFile(path.join(missingDirectory, malformedFile), '{"not":"a-backup"}');
  await writeFile(path.join(missingDirectory, 'ignore.txt'), 'not json');

  const opened = await (
    await post(ROUTES.document, { account: owner, environmentId: tenant, flowId: id })
  ).json();

  const dvListResponse = await getBackups();
  assert.equal(dvListResponse.status, 200);
  const dvList = await dvListResponse.json();
  assert.deepEqual(
    dvList.backups.map((entry) => ({ id: entry.id, savedAt: entry.savedAt })),
    [
      { id: newerFile, savedAt: new Date(1700000009000).toISOString() },
      { id: olderFile, savedAt: new Date(1700000001000).toISOString() },
    ],
  );
  assert.ok(dvList.backups.every((entry) => entry.size > 0));

  const rpListResponse = await getBackups({ flowId: `flowrp~${id}` });
  assert.equal(rpListResponse.status, 200);
  const rpList = await rpListResponse.json();
  assert.deepEqual(
    rpList.backups.map((entry) => entry.id),
    [flowRpFile],
  );

  const readOlderResponse = await getBackup(olderFile);
  assert.equal(readOlderResponse.status, 200);
  const readOlderBody = await readOlderResponse.text();
  assert.doesNotMatch(readOlderBody, /do-not-expose|W\/"old"/);
  assert.deepEqual(JSON.parse(JSON.parse(readOlderBody).text), olderDef);

  const readRpResponse = await getBackup(flowRpFile, { flowId: `flowrp~${id}` });
  assert.equal(readRpResponse.status, 200);
  assert.deepEqual(JSON.parse((await readRpResponse.json()).text), flowRpBackupDef);

  const mismatchFlow = await getBackup(otherFlowFile);
  assert.equal(mismatchFlow.status, 409);
  assert.deepEqual(await mismatchFlow.json(), { error: 'BACKUP_FLOW_MISMATCH' });

  const mismatchProvider = await getBackup(flowRpFile);
  assert.equal(mismatchProvider.status, 409);
  assert.deepEqual(await mismatchProvider.json(), { error: 'BACKUP_FLOW_MISMATCH' });

  for (const badId of ['../package.json', 'nested/file.json', 'bad..json', 'not-json.txt', '']) {
    const badResponse = await getBackup(badId);
    assert.equal(badResponse.status, 400, badId);
    assert.deepEqual(await badResponse.json(), { error: 'REQUEST_INVALID' });
  }

  const missingBackup = await getBackup('1700000000000-missing.json');
  assert.equal(missingBackup.status, 404);
  assert.deepEqual(await missingBackup.json(), { error: 'NOT_FOUND' });

  const wrongAccount = await getBackups({ account: `${tenant}:other@example.test` });
  assert.equal(wrongAccount.status, 409);
  assert.deepEqual(await wrongAccount.json(), { error: 'SESSION_CHANGED' });

  const uploadAfterBackupRead = await post(ROUTES.upload, {
    account: owner,
    sessionId: opened.sessionId,
    text: next,
  });
  assert.equal(uploadAfterBackupRead.status, 200);
  assert.equal((await uploadAfterBackupRead.json()).outcome, 'verified');
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].options.headers['If-Match'], 'W/"1"');
});

test('donorActionsSchema rejects unredacted strings everywhere including __proto__ and accepts valid placeholders', () => {
  const baseAction = {
    id: '/actions/010_Send',
    actionName: '010_Send',
    connector: 'shared_teams',
    apiId: '/providers/Microsoft.PowerApps/apis/shared_teams',
    operationId: 'PostMessageToConversation',
  };

  const validWithProto = JSON.parse(
    '{"__proto__":"__DONOR_1__","item/Title":"__DONOR_2__","count":3,"flag":false,"empty":null,"nested":["__DONOR_3__",{"__proto__":"__DONOR_4__"}]}',
  );
  const parsed = donorActionsSchema.parse({
    actions: [{ ...baseAction, parameters: validWithProto }, baseAction],
  });
  const firstParams = parsed.actions[0].parameters;
  assert.equal(Object.getPrototypeOf(firstParams), Object.prototype);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.hasOwn(firstParams, '__proto__'), true);
  assert.equal(Object.getOwnPropertyDescriptor(firstParams, '__proto__')?.value, '__DONOR_1__');
  assert.equal(firstParams['item/Title'], '__DONOR_2__');
  assert.equal(Object.hasOwn(firstParams.nested[1], '__proto__'), true);
  assert.equal(
    Object.getOwnPropertyDescriptor(firstParams.nested[1], '__proto__')?.value,
    '__DONOR_4__',
  );
  assert.equal(parsed.actions[1].parameters, undefined);

  for (const invalidParameters of [
    { dataset: 'https://contoso.sharepoint.com/sites/Secret' },
    { empty: '' },
    { zero: '__DONOR_0__' },
    { leadingZero: '__DONOR_01__' },
    { suffix: '__DONOR_1__extra' },
    { nested: ['__DONOR_1__', '@utcNow()'] },
    { nested: { deep: 'secret-guid-1234' } },
    JSON.parse('{"__proto__":"unredacted-proto-secret"}'),
    { nested: JSON.parse('{"__proto__":"unredacted-nested-proto"}') },
    { badNumber: Number.POSITIVE_INFINITY },
    { badNaN: Number.NaN },
  ]) {
    assert.equal(
      donorActionsSchema.safeParse({
        actions: [{ ...baseAction, parameters: invalidParameters }],
      }).success,
      false,
    );
  }
  assert.equal(
    donorActionsSchema.safeParse({
      actions: [{ ...baseAction, extra: '__DONOR_1__' }],
    }).success,
    false,
  );
  assert.equal(
    connectionReferenceSchema.safeParse({
      connectionName: 'shared_teams',
      connector: 'shared_teams',
      secret: 'no',
    }).success,
    false,
  );
});

test('real local HTTP donor-actions strips secrets across Dataverse and Flow RP without touching held sessions', async (t) => {
  const f = fixture();
  const dvParameters = JSON.parse(
    '{"__proto__":"secret-proto-url","dataset":"https://contoso.sharepoint.com/sites/Finance","table":"11111111-2222-3333-4444-555555555555","item/Title":"@triggerBody()?[\'Title\']","top":50," active ":true,"nullable":null,"filters":["Status eq \'Secret\'",0,false,null,{"expr":"@utcNow()"}]}',
  );
  f.oldClient.properties.definition = {
    ...definition,
    triggers: {
      When_created: {
        type: 'OpenApiConnectionWebhook',
        inputs: {
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_sharepointonline',
            operationId: 'GetOnNewItems',
            connectionName: 'shared_sp_trigger_secret',
          },
          parameters: { dataset: 'https://contoso.sharepoint.com/sites/TriggerSecret' },
        },
      },
    },
    actions: {
      '001_Compose': { type: 'Compose', inputs: 'compose-secret-literal' },
      '002_LegacyApi': {
        type: 'ApiConnection',
        inputs: {
          host: {
            api: { id: '/providers/Microsoft.PowerApps/apis/shared_office365' },
            connection: { name: 'legacy-secret-connection' },
          },
          path: '/v2/Mail',
        },
      },
      '010_Scope': {
        type: 'Scope',
        actions: {
          '011_GetItems': {
            type: 'OpenApiConnection',
            metadata: { operationMetadataId: 'secret-metadata-id' },
            inputs: {
              host: {
                apiId: '/providers/Microsoft.PowerApps/apis/shared_sharepointonline',
                operationId: 'GetItems',
                connectionName: 'shared_sp_action_secret',
              },
              parameters: dvParameters,
              authentication: "@parameters('$authentication')",
            },
          },
          '012_GetApproval': {
            type: 'OpenApiConnection',
            inputs: {
              host: {
                apiId: '/providers/Microsoft.PowerApps/apis/shared_approvals',
                operationId: 'GetApproval',
                connectionName: 'shared_approvals_secret',
              },
            },
          },
        },
      },
    },
  };
  let dvRow = {
    workflowid: id,
    name: 'Flow',
    clientdata: JSON.stringify({
      ...f.oldClient,
      properties: {
        ...f.oldClient.properties,
        definition: f.oldClient.properties.definition,
      },
    }),
    category: 5,
    type: 1,
    componentstate: 0,
    '@odata.etag': 'W/"1"',
  };
  const fetchImpl = async (url, options = {}) => {
    if (new URL(url).hostname === 'api.flow.microsoft.com') {
      return Response.json({
        name: id,
        properties: {
          displayName: 'Local Donor',
          connectionReferences: {
            shared_teams_secret_binding: {
              connectionName: 'flowrp-concrete-secret-9999',
              id: '/providers/Microsoft.PowerApps/apis/shared_teams',
            },
          },
          definition: {
            ...definition,
            actions: {
              '020_PostTeams': {
                type: 'OpenApiConnection',
                inputs: {
                  host: {
                    apiId: '/providers/Microsoft.PowerApps/apis/shared_teams',
                    operationId: 'PostMessageToConversation',
                    connectionName: 'shared_teams_secret_binding',
                  },
                  parameters: {
                    poster: 'Flow bot',
                    'messageBody/content': 'confidential-channel-message',
                  },
                },
              },
            },
          },
        },
      });
    }
    if (options.method === 'PATCH') {
      const saved = JSON.parse(JSON.parse(options.body).clientdata);
      dvRow = {
        ...dvRow,
        clientdata: JSON.stringify(saved),
        '@odata.etag': 'W/"2"',
      };
      return new Response(null, { status: 204 });
    }
    return Response.json(dvRow);
  };
  const inventory = {
    environment: (envId) => {
      if (envId !== tenant) throw new AppError('ENVIRONMENT_UNKNOWN');
      return { url: 'https://company.crm.dynamics.com' };
    },
    flowRpEnvironmentId: (envId) => envId,
  };
  const service = createDocuments({
    session: f.session,
    inventory,
    reader: createReader(fetchImpl, async () => {}),
    fetchImpl,
    backup: async () => {},
  });

  const server = createHttpServer({
    webRoot: '.',
    api: applicationRoutes(f.session, inventory, service),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const getDonors = (values = {}) =>
    fetch(
      `${origin}${ROUTES.donorActions}?${new URLSearchParams({
        account: owner,
        environmentId: tenant,
        flowId: id,
        ...values,
      })}`,
    );
  const post = (route, body) =>
    fetch(origin + route, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  const oldestDoc = await (
    await post(ROUTES.document, { account: owner, environmentId: tenant, flowId: id })
  ).json();
  for (let i = 0; i < 31; i += 1) {
    await post(ROUTES.document, {
      account: owner,
      environmentId: tenant,
      flowId: `flowrp~${id}`,
    });
  }

  for (let i = 0; i < 4; i += 1) {
    const dvRes = await getDonors();
    assert.equal(dvRes.status, 200);
    const dvRaw = await dvRes.text();
    assert.doesNotMatch(
      dvRaw,
      /contoso|Finance|TriggerSecret|11111111-2222|secret-proto-url|compose-secret|legacy-secret|secret-metadata-id|shared_sp_action_secret|actual-binding|Bearer|accessToken/,
    );
    const dvParsed = donorActionsSchema.parse(JSON.parse(dvRaw));
    assert.equal(dvParsed.actions.length, 2);
    assert.equal(dvParsed.actions[0].id, '/actions/010_Scope/actions/011_GetItems');
    assert.equal(dvParsed.actions[0].actionName, '011_GetItems');
    assert.equal(dvParsed.actions[0].connector, 'shared_sharepointonline');
    assert.equal(dvParsed.actions[0].operationId, 'GetItems');
    assert.equal(Object.hasOwn(dvParsed.actions[0].parameters, '__proto__'), true);
    assert.match(
      Object.getOwnPropertyDescriptor(dvParsed.actions[0].parameters, '__proto__')?.value,
      /^__DONOR_[1-9]\d*__$/,
    );
    assert.equal(dvParsed.actions[0].parameters.top, 50);
    assert.equal(dvParsed.actions[0].parameters[' active '], true);
    assert.equal(dvParsed.actions[0].parameters.nullable, null);
    assert.deepEqual(dvParsed.actions[1], {
      id: '/actions/010_Scope/actions/012_GetApproval',
      actionName: '012_GetApproval',
      connector: 'shared_approvals',
      apiId: '/providers/Microsoft.PowerApps/apis/shared_approvals',
      operationId: 'GetApproval',
    });

    const rpRes = await getDonors({ flowId: `flowrp~${id}` });
    assert.equal(rpRes.status, 200);
    const rpRaw = await rpRes.text();
    assert.doesNotMatch(
      rpRaw,
      /confidential-channel-message|Flow bot|shared_teams_secret_binding|flowrp-concrete-secret|Bearer|accessToken/,
    );
    const rpParsed = donorActionsSchema.parse(JSON.parse(rpRaw));
    assert.deepEqual(rpParsed, {
      actions: [
        {
          id: '/actions/020_PostTeams',
          actionName: '020_PostTeams',
          connector: 'shared_teams',
          apiId: '/providers/Microsoft.PowerApps/apis/shared_teams',
          operationId: 'PostMessageToConversation',
          parameters: {
            poster: '__DONOR_1__',
            'messageBody/content': '__DONOR_2__',
          },
        },
      ],
    });
  }

  assert.equal((await getDonors({ flowId: 'flowrp~not-a-guid' })).status, 400);
  assert.equal((await getDonors({ account: `${tenant}:other@example.test` })).status, 409);
  const unknownEnvRes = await getDonors({ environmentId: 'unknown-env' });
  assert.equal(unknownEnvRes.status, 400);
  assert.deepEqual(await unknownEnvRes.json(), { error: 'ENVIRONMENT_UNKNOWN' });
  assert.equal(
    (
      await fetch(origin + ROUTES.donorActions, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).status,
    405,
  );

  const uploadOldest = await post(ROUTES.upload, {
    account: owner,
    sessionId: oldestDoc.sessionId,
    text: next,
  });
  assert.equal(uploadOldest.status, 200);
  assert.equal((await uploadOldest.json()).outcome, 'verified');
});

test('real local HTTP document load and upload summarize proven connectionReferences for Dataverse and Flow RP without leaking concrete bindings or retaining cleared keys', async (t) => {
  const attemptsDir = await mkdtemp(path.join(tmpdir(), 'FlowSlate flowrp refs '));
  t.after(async () => {
    await rm(attemptsDir, { recursive: true, force: true });
  });
  const f = fixture();
  const withFallbackAction = (connName, apiName) => ({
    ...definition,
    actions: {
      '010_Step': {
        type: 'OpenApiConnection',
        inputs: {
          host: {
            apiId: `/providers/Microsoft.PowerApps/apis/${apiName}`,
            operationId: 'RunOp',
            connectionName: connName,
          },
        },
      },
    },
  });

  let dvClientData = {
    properties: {
      definition: withFallbackAction('shared_dv_fallback', 'shared_office365'),
      connectionReferences: {
        shared_dv_logical: {
          runtimeSource: 'embedded',
          connection: { connectionReferenceLogicalName: 'cr_secret_logical_ref' },
          api: { name: 'shared_commondataserviceforapps' },
        },
        shared_dv_api_id: {
          connection: { connectionReferenceLogicalName: 'cr_secret_sp_ref' },
          api: { id: '/providers/Microsoft.PowerApps/apis/shared_sharepointonline' },
        },
        shared_dv_fallback: {
          connectionName: 'dv-concrete-secret-mail-id',
        },
        shared_dv_unproven: {
          connectionName: 'dv-concrete-unproven-secret',
        },
      },
    },
  };
  let dvEtag = 1;
  let rpDetail = {
    displayName: 'Flow RP With Refs',
    userType: 'Owner',
    state: 'Started',
    definition: withFallbackAction('shared_rp_fallback', 'shared_approvals'),
    connectionReferences: {
      shared_rp_teams: {
        connectionName: 'rp-concrete-secret-teams-999',
        id: '/providers/Microsoft.PowerApps/apis/shared_teams',
      },
      shared_rp_fallback: {
        connectionName: 'rp-concrete-secret-approvals-888',
      },
      shared_rp_unproven: {
        connectionName: 'rp-concrete-secret-unproven-777',
      },
    },
  };

  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    if (url.hostname === 'api.flow.microsoft.com') {
      if (options.method === 'PATCH') {
        const body = JSON.parse(options.body);
        rpDetail = {
          ...rpDetail,
          definition: body.properties.definition,
          connectionReferences: body.properties.connectionReferences,
        };
        return new Response(null, { status: 204 });
      }
      if (url.pathname.endsWith('/flows')) {
        if (url.searchParams.has('$filter')) return Response.json({ value: [] });
        return Response.json({
          value: [
            { name: id, properties: { displayName: rpDetail.displayName, userType: 'Owner' } },
          ],
        });
      }
      return Response.json({ name: id, properties: rpDetail });
    }
    if (options.method === 'PATCH') {
      dvClientData = JSON.parse(JSON.parse(options.body).clientdata);
      dvEtag += 1;
      return new Response(null, { status: 204 });
    }
    return Response.json({
      workflowid: id,
      name: 'DV Flow',
      clientdata: JSON.stringify(dvClientData),
      category: 5,
      type: 1,
      componentstate: 0,
      '@odata.etag': `W/"${dvEtag}"`,
    });
  };

  const inventory = {
    environment: () => ({ url: 'https://company.crm.dynamics.com' }),
    flowRpEnvironmentId: (envId) => envId,
  };
  const service = createDocuments({
    session: f.session,
    inventory,
    reader: createReader(fetchImpl, async () => {}),
    fetchImpl,
    backup: async () => {},
    flowRpAttempts: localFlowRpAttempts(attemptsDir),
  });
  const server = createHttpServer({
    webRoot: '.',
    api: applicationRoutes(f.session, inventory, service),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (route, body) =>
    fetch(origin + route, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  const dvOpenRes = await post(ROUTES.document, {
    account: owner,
    environmentId: tenant,
    flowId: id,
  });
  assert.equal(dvOpenRes.status, 200);
  const dvOpenRaw = await dvOpenRes.text();
  assert.doesNotMatch(dvOpenRaw, /cr_secret|dv-concrete-secret|dv-concrete-unproven/);
  const dvDoc = documentSchema.parse(JSON.parse(dvOpenRaw));
  assert.deepEqual(dvDoc.connectionReferences, [
    { connectionName: 'shared_dv_logical', connector: 'shared_commondataserviceforapps' },
    { connectionName: 'shared_dv_api_id', connector: 'shared_sharepointonline' },
    { connectionName: 'shared_dv_fallback', connector: 'shared_office365' },
  ]);

  dvClientData = {
    properties: {
      definition: withFallbackAction('shared_dv_fallback', 'shared_office365'),
      connectionReferences: {
        shared_dv_fallback: { connectionName: 'dv-concrete-secret-mail-id' },
      },
    },
  };
  dvEtag += 1;
  const dvFallbackOnly = documentSchema.parse(
    await (
      await post(ROUTES.document, { account: owner, environmentId: tenant, flowId: id })
    ).json(),
  );
  assert.deepEqual(dvFallbackOnly.connectionReferences, [
    { connectionName: 'shared_dv_fallback', connector: 'shared_office365' },
  ]);
  const dvClearedUpload = uploadResultSchema.parse(
    await (
      await post(ROUTES.upload, {
        account: owner,
        sessionId: dvFallbackOnly.sessionId,
        text: next,
      })
    ).json(),
  );
  assert.equal(dvClearedUpload.outcome, 'verified');
  assert.equal(Object.hasOwn(dvClearedUpload.document, 'connectionReferences'), false);

  const rpOpenRes = await post(ROUTES.document, {
    account: owner,
    environmentId: tenant,
    flowId: `flowrp~${id}`,
  });
  assert.equal(rpOpenRes.status, 200);
  const rpOpenRaw = await rpOpenRes.text();
  assert.doesNotMatch(rpOpenRaw, /rp-concrete-secret/);
  const rpDoc = documentSchema.parse(JSON.parse(rpOpenRaw));
  assert.deepEqual(rpDoc.connectionReferences, [
    { connectionName: 'shared_rp_teams', connector: 'shared_teams' },
    { connectionName: 'shared_rp_fallback', connector: 'shared_approvals' },
  ]);

  rpDetail = {
    ...rpDetail,
    definition: withFallbackAction('shared_rp_fallback', 'shared_approvals'),
    connectionReferences: {
      shared_rp_fallback: { connectionName: 'rp-concrete-secret-approvals-888' },
    },
  };
  const rpFallbackOnly = documentSchema.parse(
    await (
      await post(ROUTES.document, {
        account: owner,
        environmentId: tenant,
        flowId: `flowrp~${id}`,
      })
    ).json(),
  );
  assert.deepEqual(rpFallbackOnly.connectionReferences, [
    { connectionName: 'shared_rp_fallback', connector: 'shared_approvals' },
  ]);
  const rpClearedUpload = uploadResultSchema.parse(
    await (
      await post(ROUTES.upload, {
        account: owner,
        sessionId: rpFallbackOnly.sessionId,
        text: next,
      })
    ).json(),
  );
  assert.equal(rpClearedUpload.outcome, 'verified');
  assert.equal(Object.hasOwn(rpClearedUpload.document, 'connectionReferences'), false);
});
