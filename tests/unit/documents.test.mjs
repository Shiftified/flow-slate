import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { uploadResultSchema } from '../../.cache/node/contracts/editor.js';
import { HTTP_LIMITS, ROUTES } from '../../.cache/node/contracts/protocol.js';
import { applicationRoutes } from '../../.cache/node/server/application.js';
import { createSession } from '../../.cache/node/server/auth/session.js';
import { AppError } from '../../.cache/node/server/errors.js';
import { createHttpServer } from '../../.cache/node/server/http.js';
import {
  createDocuments,
  localBackup,
  localBackupStore,
} from '../../.cache/node/server/microsoft/documents.js';
import { createReader } from '../../.cache/node/server/microsoft/reads.js';

import { pendingEditorTests } from './pending-editor.mjs';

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
  let tokenFailure = false;
  const session = createSession({
    tenantId: tenant,
    save: async () => {},
    run: async (args) => {
      if (args[1] !== 'get-access-token')
        return { tenantId: tenant, user: { name: 'person@example.test' } };
      if (tokenFailure) throw new AppError('CLI_FAILED', 503);
      return {
        accessToken: `test.${Buffer.from(JSON.stringify({ tid: tenant, oid: id })).toString('base64url')}.test`,
      };
    },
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
      if (mode === 'rejectOffline') {
        readFailed = true;
        return Response.json({ error: { code: 'InvalidTemplate' } }, { status: 400 });
      }
      if (mode instanceof Response) return mode;
      if (mode === 'rejectDrift') {
        row['@odata.etag'] = 'W/"2"';
        return new Response(null, { status: 412 });
      }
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
    respond: (value) => {
      mode = value;
    },
    failTokens: () => {
      tokenFailure = true;
    },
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
pendingEditorTests('Dataverse', next, async (_, outcome) => {
  const f = fixture(
    outcome === 'landed' ? 'unknown' : outcome === 'rejected' ? 'rejectOffline' : 'lostUnchanged',
  );
  const reloadLive = () => f.service.load(owner, tenant, id);
  const document = await reloadLive();
  assert.equal(
    (await f.service.upload(owner, (await reloadLive()).sessionId, next)).outcome,
    'unknown',
  );
  return {
    document,
    reloadLive,
    recover: f.recover,
    reconcile: (session, text) => f.service.reconcile(owner, session, text),
  };
});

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
    (await f.service.upload(owner, result.document.sessionId, JSON.stringify(edited))).outcome,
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
  const result = await f.service.reconcile(owner, doc.sessionId, submitted);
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
      assert.equal(
        (await f.service.reconcile(owner, doc.sessionId, JSON.stringify(scheduled))).outcome,
        'unchanged',
      );
    assert.equal(f.writes.length, 1);
  }
});

test('a 412 and a new ETag cannot verify a previously stored supplement', async () => {
  const f = fixture('rejectDrift');
  const client = structuredClone(f.oldClient);
  client.properties.definition = structuredClone(scheduled);
  supplement(client.properties.definition);
  f.change({ clientdata: JSON.stringify(client) });
  const doc = await f.service.load(owner, tenant, id);
  const text = JSON.stringify(scheduled);
  assert.equal((await f.service.upload(owner, doc.sessionId, text)).outcome, 'conflict');
  assert.equal((await f.service.reconcile(owner, doc.sessionId, text)).outcome, 'conflict');
  assert.equal(f.writes.length, 1);
});

for (const [label, stored] of [
  ['submitted', JSON.parse(next)],
  ['original', definition],
]) {
  test(`changed connectionReferences conflict even with the ${label} definition`, async () => {
    const f = fixture('unknown');
    const doc = await f.service.load(owner, tenant, id);
    assert.equal((await f.service.upload(owner, doc.sessionId, next)).outcome, 'unknown');
    const client = structuredClone(f.oldClient);
    client.properties.definition = stored;
    client.properties.connectionReferences.shared.connectionName = 'another-binding';
    f.change({ clientdata: JSON.stringify(client), '@odata.etag': 'W/"1"' });
    f.recover();
    assert.deepEqual(await f.service.reconcile(owner, doc.sessionId, next), {
      outcome: 'conflict',
      document: null,
    });
    assert.equal(f.writes.length, 1);
  });
}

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
    await assert.rejects(f.service.upload(owner, doc.sessionId, text), { code: 'REMOTE_DRIFT' });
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
  assert.equal((await f.service.reconcile(owner, doc.sessionId, next)).outcome, 'verified');
  assert.equal(f.writes.length, 1);
});

test('another editor or reopening the same flow cannot bypass an unresolved write', async () => {
  const f = fixture('unknown');
  const first = await f.service.load(owner, tenant, id);
  const second = await f.service.load(owner, tenant, id);
  assert.equal((await f.service.upload(owner, first.sessionId, next)).outcome, 'unknown');
  await assert.rejects(f.service.upload(owner, second.sessionId, next), { code: 'UPLOAD_PENDING' });
  const reopened = await f.service.load(owner, tenant, id);
  assert.notEqual(reopened.sessionId, first.sessionId);
  assert.equal(reopened.pendingText, next);
  assert.deepEqual(JSON.parse(reopened.text), definition);
  f.recover();
  // The stored edit belongs to the first editor. The second draft was never sent.
  const draft = JSON.stringify({ ...definition, contentVersion: '2' });
  assert.deepEqual(await f.service.reconcile(owner, second.sessionId, draft), {
    outcome: 'conflict',
    document: null,
  });
  assert.equal((await f.service.reconcile(owner, first.sessionId, next)).outcome, 'verified');
  await assert.rejects(f.service.upload(owner, second.sessionId, next), { code: 'REMOTE_DRIFT' });
  assert.equal(f.writes.length, 1);
});

test('checking again after a verified save reports the save and never a later draft that was not sent', async () => {
  const f = fixture();
  const first = await f.service.load(owner, tenant, id);
  assert.equal((await f.service.upload(owner, first.sessionId, next)).outcome, 'verified');
  const checked = await f.service.reconcile(owner, first.sessionId, next);
  assert.equal(checked.outcome, 'verified');
  assert.deepEqual(JSON.parse(checked.document.text), JSON.parse(next));
  const unsent = JSON.stringify({ ...definition, contentVersion: '2' });
  assert.deepEqual(await f.service.reconcile(owner, checked.document.sessionId, unsent), {
    outcome: 'unchanged',
    document: null,
  });
  assert.equal(f.writes.length, 1);
});

test('a rejection is reported only for the text that was refused', async () => {
  const f = fixture(
    Response.json({ error: { code: 'InvalidTemplate', message: 'private' } }, { status: 400 }),
  );
  const doc = await f.service.load(owner, tenant, id);
  assert.ok((await f.service.upload(owner, doc.sessionId, next)).rejection);
  assert.ok((await f.service.reconcile(owner, doc.sessionId, next)).rejection);
  const corrected = JSON.stringify({ ...definition, contentVersion: '2' });
  assert.deepEqual(await f.service.reconcile(owner, doc.sessionId, corrected), {
    outcome: 'unchanged',
    document: null,
  });
});

test('two tabs that sent the same text both learn that it is stored', async () => {
  const f = fixture('unknown');
  const tabs = [await f.service.load(owner, tenant, id), await f.service.load(owner, tenant, id)];
  assert.equal((await f.service.upload(owner, tabs[0].sessionId, next)).outcome, 'unknown');
  await assert.rejects(f.service.upload(owner, tabs[1].sessionId, next), {
    code: 'UPLOAD_PENDING',
  });
  f.recover();
  for (const tab of tabs)
    assert.equal((await f.service.reconcile(owner, tab.sessionId, next)).outcome, 'verified');
  assert.equal(f.writes.length, 1);
});

test('32 saved tabs all stay open and settled writes leave nothing behind', async () => {
  const f = fixture();
  const tabs = [];
  for (let i = 0; i < 32; i += 1) tabs.push(await f.service.load(owner, tenant, `flowrp~${id}`));
  const saved = await f.service.load(owner, tenant, id);
  await f.service.upload(owner, saved.sessionId, next);
  // Only the oldest tab made room for the 33rd flow. The save itself took no place.
  await assert.rejects(f.service.reconcile(owner, tabs[0].sessionId, next), {
    code: 'DOCUMENT_EXPIRED',
  });
  await assert.rejects(f.service.upload(owner, tabs[1].sessionId, next), {
    code: 'FLOW_WRITE_PROTECTED',
  });

  const g = fixture('unknown');
  const sender = await g.service.load(owner, tenant, id);
  await g.service.upload(owner, sender.sessionId, next);
  const reopened = [];
  for (let i = 0; i < 40; i += 1) reopened.push(await g.service.load(owner, tenant, id));
  g.recover();
  await g.service.reconcile(owner, reopened.at(-1).sessionId, next);
  g.service.clearIdle();
  for (const tab of [sender, ...reopened])
    await assert.rejects(g.service.reconcile(owner, tab.sessionId, next), {
      code: 'DOCUMENT_EXPIRED',
    });
});

test('a lost write that never landed leaves each tab its own drift baseline', async () => {
  const later = JSON.stringify({ ...definition, actions: { Later: { type: 'Compose' } } });
  for (const checksFirst of [true, false]) {
    const f = fixture('lostUnchanged');
    const first = await f.service.load(owner, tenant, id);
    assert.equal((await f.service.upload(owner, first.sessionId, next)).outcome, 'unknown');
    const reopened = await f.service.load(owner, tenant, id);
    assert.equal(reopened.pendingText, next);
    assert.equal((await f.service.reconcile(owner, first.sessionId, next)).outcome, 'unchanged');
    if (checksFirst)
      assert.equal(
        (await f.service.reconcile(owner, reopened.sessionId, next)).outcome,
        'unchanged',
      );
    f.respond('success');
    assert.equal((await f.service.upload(owner, first.sessionId, later)).outcome, 'verified');
    if (checksFirst)
      await assert.rejects(f.service.upload(owner, reopened.sessionId, next), {
        code: 'REMOTE_DRIFT',
      });
    else
      assert.deepEqual(await f.service.reconcile(owner, reopened.sessionId, next), {
        outcome: 'conflict',
        document: null,
      });
    assert.equal(f.writes.length, 2);
  }
});

test('a finished save is reported even while another tab has an unresolved write', async () => {
  const f = fixture();
  const first = await f.service.load(owner, tenant, id);
  assert.equal((await f.service.upload(owner, first.sessionId, next)).outcome, 'verified');
  const second = await f.service.load(owner, tenant, id);
  f.respond('lostUnchanged');
  const later = JSON.stringify({ ...definition, actions: { Later: { type: 'Compose' } } });
  assert.equal((await f.service.upload(owner, second.sessionId, later)).outcome, 'unknown');
  assert.equal((await f.service.reconcile(owner, first.sessionId, next)).outcome, 'verified');
  await assert.rejects(f.service.upload(owner, second.sessionId, later), {
    code: 'UPLOAD_PENDING',
  });
  assert.equal(f.writes.length, 2);
  assert.equal((await f.service.reconcile(owner, second.sessionId, later)).outcome, 'unchanged');
});

test('tabs reopening an unresolved write stop sharing a drift baseline once it is verified', async () => {
  const f = fixture('unknown');
  const first = await f.service.load(owner, tenant, id);
  assert.equal((await f.service.upload(owner, first.sessionId, next)).outcome, 'unknown');
  const reopened = await f.service.load(owner, tenant, id);
  f.recover();
  const settled = await f.service.reconcile(owner, reopened.sessionId, next);
  assert.equal(settled.outcome, 'verified');
  const other = await f.service.reconcile(owner, first.sessionId, next);
  assert.equal(other.outcome, 'verified');

  const later = JSON.stringify({ ...definition, actions: { Later: { type: 'Compose' } } });
  await f.service.upload(owner, settled.document.sessionId, later);
  f.recover();
  assert.equal((await f.service.reconcile(owner, first.sessionId, next)).outcome, 'conflict');
  await assert.rejects(f.service.upload(owner, other.document.sessionId, next), {
    code: 'REMOTE_DRIFT',
  });
  assert.equal(f.writes.length, 2);
});

test('a token failure before the write asks for sign-in instead of an unknown result', async () => {
  const f = fixture();
  const doc = await f.service.load(owner, tenant, id);
  f.failTokens();
  await assert.rejects(f.service.upload(owner, doc.sessionId, next), { code: 'AUTH_REQUIRED' });
  assert.equal(f.writes.length, 0);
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

  await assert.rejects(f.service.reconcile(owner, oldest.sessionId, next), {
    code: 'DOCUMENT_EXPIRED',
  });
  await assert.rejects(f.service.upload(owner, oldest.sessionId, next), {
    code: 'DOCUMENT_EXPIRED',
  });
  for (const doc of [touched, newest]) {
    await assert.rejects(f.service.upload(owner, doc.sessionId, next), {
      code: 'FLOW_WRITE_PROTECTED',
    });
  }
  f.recover();
  assert.equal((await f.service.reconcile(owner, pending.sessionId, next)).outcome, 'verified');
  assert.equal(f.writes.length, 1);
});

test('pruning and clearIdle preserve pending reconciliations', async () => {
  const f = fixture('unknown');
  const pending = await f.service.load(owner, tenant, id);
  assert.equal((await f.service.upload(owner, pending.sessionId, next)).outcome, 'unknown');
  let idle;
  for (let i = 0; i < 33; i += 1) idle = await f.service.load(owner, tenant, `flowrp~${id}`);
  f.service.clearIdle();
  await assert.rejects(f.service.upload(owner, idle.sessionId, next), { code: 'DOCUMENT_EXPIRED' });
  await assert.rejects(f.service.upload(owner, pending.sessionId, next), {
    code: 'UPLOAD_PENDING',
  });
  f.recover();
  assert.equal((await f.service.reconcile(owner, pending.sessionId, next)).outcome, 'verified');
  assert.equal(f.writes.length, 1);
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
        code: 'REMOTE_DRIFT',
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
test('an opaque rejection with unchanged read-back exposes a missing sibling only as a local finding', async () => {
  const submitted = JSON.stringify({
    ...definition,
    actions: {
      ...definition.actions,
      Group: {
        type: 'Scope',
        actions: { Save: { type: 'Compose', runAfter: { Action: ['Succeeded'] } } },
      },
    },
  });
  for (const status of [400, 422]) {
    const f = fixture(Response.json({ error: { message: 'private' } }, { status }));
    const doc = await f.service.load(owner, tenant, id);
    const result = await f.service.upload(owner, doc.sessionId, submitted);
    assert.deepEqual(uploadResultSchema.parse(result), {
      outcome: 'unchanged',
      document: null,
      rejection: { kind: 'local', code: 'RUN_AFTER_TARGET_MISSING', subject: 'Save → Action' },
    });
    assert.equal(f.writes.length, 1);
  }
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
  assert.equal((await f.service.reconcile(owner, doc.sessionId, next)).outcome, 'unchanged');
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
      'connectionReferences',
      'name',
      'pendingText',
      'sessionId',
      'text',
    ]);
    assert.deepEqual(document.connectionReferences, []);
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

test('real local HTTP trigger summaries read Dataverse and Flow RP flows together and keep going past an unreadable one', async (t) => {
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
  const summaries = (flowIds, account = owner) => {
    const query = new URLSearchParams({ account, environmentId: tenant });
    for (const flowId of flowIds) query.append('flowId', flowId);
    return fetch(`${origin}${ROUTES.triggerSummaries}?${query}`);
  };
  // Dataverse answers this one with another flow's row, so it cannot be trusted.
  const unreadable = '33333333-3333-3333-3333-333333333333';
  const response = await summaries([unreadable, id, `flowrp~${id}`]);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    summaries: [
      { flowId: unreadable, triggers: null },
      {
        flowId: id,
        triggers: [
          { kind: 'recurrence' },
          { kind: 'powerApps' },
          {
            kind: 'connectorWebhook',
            connector: 'shared_sharepointonline',
            operationId: 'OnNewItem',
          },
          { kind: 'unknown' },
        ],
      },
      {
        flowId: `flowrp~${id}`,
        triggers: [
          {
            kind: 'connectorWebhook',
            connector: 'shared_microsoftforms',
            operationId: 'CreateFormWebhook',
          },
        ],
      },
    ],
  });
  assert.equal((await summaries([id, 'flowrp~bad-id'])).status, 400);
  assert.equal((await summaries([])).status, 400);
  assert.equal((await summaries(Array(HTTP_LIMITS.triggerSummaryFlows + 1).fill(id))).status, 400);
  assert.equal((await summaries([id], `${tenant}:other@example.test`)).status, 409);
  assert.deepEqual(
    f.reads.map((read) => new URL(read)).map((read) => `${read.origin}${read.pathname}`),
    [
      `https://company.crm.dynamics.com/api/data/v9.2/workflows(${unreadable})`,
      `https://company.crm.dynamics.com/api/data/v9.2/workflows(${id})`,
      `https://api.flow.microsoft.com/providers/Microsoft.ProcessSimple/environments/${tenant}/flows/${id}`,
    ],
  );
  assert.equal(f.writes.length, 0);
  assert.equal(f.backups.length, 0);
});

test('a full trigger summary batch costs one session, reads a few flows at once and fails whole on a session error', async () => {
  const flowIds = Array.from(
    { length: HTTP_LIMITS.triggerSummaryFlows },
    (_, index) => `44444444-4444-4444-4444-${String(index).padStart(12, '0')}`,
  );
  const commands = [];
  let reads = 0;
  let reading = 0;
  let peak = 0;
  let refused = '';
  const session = createSession({
    tenantId: tenant,
    save: async () => {},
    run: async (args) => {
      commands.push(args[1]);
      return args[1] === 'get-access-token'
        ? {
            accessToken: `test.${Buffer.from(JSON.stringify({ tid: tenant, oid: id })).toString('base64url')}.test`,
          }
        : { tenantId: tenant, user: { name: 'person@example.test' } };
    },
  });
  const service = createDocuments({
    session,
    inventory: { environment: () => ({ url: 'https://company.crm.dynamics.com' }) },
    reader: createReader(async (url) => {
      reads += 1;
      reading += 1;
      peak = Math.max(peak, reading);
      await new Promise((resolve) => setImmediate(resolve));
      reading -= 1;
      const workflowid = /\((.+)\)/.exec(url)[1];
      if (workflowid === refused) return new Response(null, { status: 401 });
      return Response.json({
        workflowid,
        clientdata: JSON.stringify({ properties: { definition: scheduled } }),
        category: 5,
        type: 1,
        '@odata.etag': 'W/"1"',
      });
    }),
    backup: async () => {},
  });
  const target = { account: owner, environmentId: tenant, flowIds };
  assert.deepEqual(await service.triggerSummaries(target), {
    summaries: flowIds.map((flowId) => ({ flowId, triggers: [{ kind: 'recurrence' }] })),
  });
  assert.deepEqual(commands, ['show', 'get-access-token', 'show']);
  assert.ok(peak > 1 && peak <= 4, `${peak} reads at once`);

  reads = 0;
  refused = flowIds[1];
  await assert.rejects(service.triggerSummaries(target), { code: 'AUTH_REQUIRED' });
  assert.ok(reads < flowIds.length, `${reads} reads after the session was refused`);
});

test('backup listing reads ambiguous targets and skips canonical backups for other flows', async () => {
  const target = { environment: tenant, workflowId: id };
  const files = {
    reordered: JSON.stringify({ ...target, provider: 'flowrp', definition }),
    duplicate: JSON.stringify({ provider: 'flowrp', ...target, definition }).replace(
      '"workflowId":',
      '"workflowId":"other","workflowId":',
    ),
    other: JSON.stringify({ provider: 'flowrp', ...target, workflowId: tenant, definition }),
    dataverse: JSON.stringify({
      ...target,
      etag: 'v1',
      clientdata: { properties: { definition } },
    }),
  };
  const reads = [];
  const service = createDocuments({
    session: fixture().session,
    inventory: { environment: () => ({ url: 'https://company.crm.dynamics.com' }) },
    backupStore: {
      list: async () => Object.keys(files).map((id) => ({ id })),
      head: async (id) => files[id],
      read: async (id) => {
        reads.push(id);
        return files[id];
      },
    },
  });
  const result = await service.listBackups({
    account: owner,
    environmentId: tenant,
    flowId: `flowrp~${id}`,
  });
  assert.deepEqual(
    result.backups.map((entry) => entry.id),
    ['reordered', 'duplicate'],
  );
  assert.deepEqual(reads, ['reordered', 'duplicate']);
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
  await writeFile(
    path.join(missingDirectory, '1700000009998-damaged.json'),
    '{"environment":"https://x\\q.example","workflowId":"x"}',
  );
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
