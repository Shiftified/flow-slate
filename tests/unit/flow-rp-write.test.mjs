import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSession } from '../../.cache/node/server/auth/session.js';
import { AppError } from '../../.cache/node/server/errors.js';
import { createDocuments } from '../../.cache/node/server/microsoft/documents.js';
import { createInventory } from '../../.cache/node/server/microsoft/inventory.js';
import { createReader } from '../../.cache/node/server/microsoft/reads.js';

import { pendingEditorTests } from './pending-editor.mjs';

const tenant = '11111111-1111-1111-1111-111111111111';
const person = '22222222-2222-2222-2222-222222222222';
const flow = '33333333-3333-3333-3333-333333333333';
const environment = {
  id: tenant,
  displayName: 'Sandbox',
  url: 'https://sandbox.crm.dynamics.com',
};
const account = `${tenant}:owner@example.test`;
const flowId = `flowrp~${flow}`;
const original = {
  $schema: 'test',
  contentVersion: '1',
  triggers: {},
  actions: { Save: { type: 'Compose', inputs: 'original' } },
  custom: { keep: true },
};
const updated = {
  ...original,
  actions: { Save: { type: 'Compose', inputs: 'updated' } },
};
const next = JSON.stringify(updated, null, 2);
const bindings = {
  shared_sharepointonline: { connectionName: 'existing-connection', custom: { keep: true } },
};

function cloud(
  connectionReferences = { connectionReferences: bindings },
  lists = {},
  envConfig = {},
) {
  const targetEnvironment = { ...environment, ...envConfig };
  const listing = { displayName: 'My flow', userType: 'Owner' };
  const { regular = [listing], shared = [] } = lists;
  const detail = { ...listing, ...connectionReferences, definition: original, state: 'Started' };
  const reads = [];
  const patches = [];
  let backupEffect = () => {};
  let responseMode = 'success';
  let listFailure = 0;
  let delayed;
  const fetchAzure = async (input, options) => {
    const url = new URL(input);
    if (url.hostname === 'api.powerplatform.com')
      return Response.json({ value: [targetEnvironment] });
    if (url.origin === targetEnvironment.url && url.pathname.endsWith('/workflows')) {
      reads.push('dataverse-list');
      return Response.json({ value: [] });
    }
    assert.equal(url.hostname, 'api.flow.microsoft.com');
    assert.match(
      url.pathname,
      new RegExp(`/environments/${targetEnvironment.id}/flows(?:/${flow})?$`),
    );
    if (options.method === 'GET') {
      if (url.pathname.endsWith('/flows')) {
        reads.push('flows');
        if (listFailure) return new Response(null, { status: listFailure });
        const rows =
          url.searchParams.get('$filter') === "properties/sharedUserType eq 'Owner'"
            ? shared
            : regular;
        return Response.json({ value: rows.map((properties) => ({ name: flow, properties })) });
      }
      reads.push('detail');
      return Response.json({ name: flow, properties: detail });
    }
    assert.equal(options.method, 'PATCH');
    assert.ok(url.pathname.endsWith(`/flows/${flow}`));
    const body = JSON.parse(options.body);
    patches.push({ body, headers: new Headers(options.headers) });
    assert.deepEqual(Object.keys(body), ['properties']);
    assert.ok(Object.hasOwn(body.properties, 'definition'));
    assert.ok(
      Object.keys(body.properties).every((key) =>
        ['definition', 'connectionReferences'].includes(key),
      ),
    );
    if (responseMode === 'delayed') {
      delayed = body.properties;
      throw new Error('The provider response was lost');
    }
    if (responseMode === 'reject') return new Response(null, { status: 400 });
    if (typeof responseMode === 'function') return responseMode();
    Object.assign(detail, body.properties);
    return new Response(null, { status: 204 });
  };

  async function connect(flowRpAttempts) {
    const session = createSession({
      tenantId: tenant,
      save: async () => {},
      run: async (args) =>
        args[1] === 'get-access-token'
          ? {
              accessToken: `test.${Buffer.from(JSON.stringify({ tid: tenant, oid: person })).toString('base64url')}.test`,
            }
          : { tenantId: tenant, user: { name: 'owner@example.test' } },
    });
    const reader = createReader(fetchAzure, async () => {});
    const inventory = createInventory(session, reader);
    const service = createDocuments({
      session,
      inventory,
      reader,
      fetchImpl: fetchAzure,
      flowRpAttempts,
      backup: async () => backupEffect(),
    });
    await inventory.environments(account);
    return {
      clearIdle: service.clearIdle,
      open: () => service.load(account, targetEnvironment.id, flowId),
      upload: (document, text = next) => service.upload(account, document.sessionId, text),
      reconcile: (document, acknowledgeUnchanged, text = next) =>
        service.reconcile(account, document.sessionId, text, acknowledgeUnchanged),
    };
  }
  return {
    connect,
    listing,
    detail,
    reads,
    patches,
    failLists: (status = 403) => {
      listFailure = status;
    },
    onBackup: (effect) => {
      backupEffect = effect;
    },
    respond: (mode) => {
      responseMode = mode;
    },
    finishDelayed: () => Object.assign(detail, delayed),
  };
}

async function attemptDirectory(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'FlowSlate Flow RP '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { localFlowRpAttempts } = await import(
    '../../.cache/node/server/microsoft/flow-rp-attempts.js'
  );
  return () => localFlowRpAttempts(root);
}

pendingEditorTests('Flow RP', next, async (t, outcome) => {
  const f = cloud();
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  const document = await service.open();
  f.respond(
    outcome === 'rejected'
      ? () => {
          f.detail.definition = null;
          return Response.json(
            { error: { code: 'InvalidTemplate', action: 'Save' } },
            { status: 400 },
          );
        }
      : 'delayed',
  );
  assert.equal((await service.upload(await service.open())).outcome, 'unknown');
  return {
    document,
    reloadLive: service.open,
    reconcile: (sessionId, text, acknowledge) =>
      service.reconcile({ sessionId }, acknowledge, text),
    recover() {
      if (outcome === 'landed') f.finishDelayed();
      else f.detail.definition = original;
    },
  };
});

test('an owned My flow saves once and preserves the exact remote connection shape', async (t) => {
  const attempts = await attemptDirectory(t);
  const openedOn = '2026-12-10T01:02:03Z';
  const savedOn = '2026-12-11T04:05:06Z';
  for (const references of [
    { connectionReferences: bindings },
    { connectionReferences: null },
    {},
  ]) {
    const f = cloud(references);
    f.detail.lastModifiedTime = openedOn;
    f.onBackup(() => {
      f.detail.state = 'Stopped';
      f.detail.lastModifiedTime = savedOn;
    });
    const service = await f.connect(attempts());
    const document = await service.open();
    assert.equal(document.capability, 'writable');
    assert.equal(document.provider, 'flowrp');
    assert.equal(document.state, 'active');
    assert.equal(document.modifiedOn, openedOn);
    const result = await service.upload(document);
    assert.equal(result.outcome, 'verified');
    assert.deepEqual(JSON.parse(result.document.text), updated);
    assert.equal(result.document.pendingText, null);
    assert.equal(result.document.provider, 'flowrp');
    assert.equal(result.document.state, 'inactive');
    assert.equal(result.document.modifiedOn, savedOn);
    assert.equal(f.patches.length, 1);
    assert.equal(f.patches[0].headers.has('If-Match'), false);
    assert.deepEqual(f.patches[0].body.properties.definition, updated);
    assert.equal(
      Object.hasOwn(f.detail, 'connectionReferences'),
      Object.hasOwn(references, 'connectionReferences'),
    );
    assert.deepEqual(f.detail.connectionReferences, references.connectionReferences);
    assert.equal(f.detail.state, 'Stopped');
  }
});

test('a co-owned My flow saves the design definition and verifies read-back with existing bindings', async (t) => {
  const listing = { displayName: 'Co-owned flow', userType: 'Owner', sharingType: 'Coauthor' };
  const f = cloud(undefined, { regular: [], shared: [listing] });
  Object.assign(f.detail, listing, {
    definition: {
      ...original,
      actions: {
        Group: {
          type: 'Scope',
          actions: {
            Save: {
              type: 'OpenApiConnection',
              inputs: {
                host: { connectionName: 'shared_sharepointonline' },
                parameters: { title: 'original' },
                authentication: "@parameters('$authentication')",
              },
            },
          },
        },
      },
    },
  });
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  const document = await service.open();
  assert.equal(document.capability, 'writable');
  const edited = JSON.parse(document.text);
  const inputs = edited.actions.Group.actions.Save.inputs;
  assert.equal(inputs.authentication, "@parameters('$authentication')");
  inputs.parameters.title = 'updated';
  const result = await service.upload(document, JSON.stringify(edited));
  const design = structuredClone(edited);
  delete design.actions.Group.actions.Save.inputs.authentication;
  assert.deepEqual(
    f.patches.map(({ body }) => body.properties),
    [{ definition: design, connectionReferences: bindings }],
  );
  assert.equal(result.outcome, 'verified');
  assert.equal(result.document.pendingText, null);
  assert.deepEqual(JSON.parse(result.document.text), edited);
  assert.deepEqual(f.detail.definition, design);
});

test('co-owned flows require an Owner detail role and valid sharing metadata', async (t) => {
  const attempts = await attemptDirectory(t);
  for (const [listedSharing, detailSharing, detailRole] of [
    ['Coauthor', 'Coauthor', 'SharedWithMe'],
    ['Coauthor', undefined, undefined],
    [undefined, 'Coauthor', undefined],
    ['Coauthor', { unexpected: true }, 'Owner'],
  ]) {
    const listing = { displayName: 'Co-owned flow', userType: 'Owner', sharingType: listedSharing };
    const f = cloud(undefined, { regular: [], shared: [listing] });
    const service = await f.connect(attempts());
    const openedAsOwner = await service.open();
    assert.equal(openedAsOwner.capability, 'writable');
    f.detail.userType = detailRole;
    f.detail.sharingType = detailSharing;
    const local = await service.open();
    assert.equal(local.capability, 'local');
    for (const document of [local, openedAsOwner]) {
      for (const text of [next, JSON.stringify(original)]) {
        await assert.rejects(service.upload(document, text), { code: 'FLOW_WRITE_PROTECTED' });
      }
    }
    assert.equal(f.patches.length, 0);
  }
});

test('overlapping list sharing evidence requires explicit Owner detail without granting ownership', async (t) => {
  const attempts = await attemptDirectory(t);
  for (const sharingSide of ['regular', 'shared']) {
    const regular = [{ displayName: 'Regular label', userType: 'Owner' }];
    const shared = [{ displayName: 'Shared label', userType: 'Owner' }];
    const f = cloud(undefined, { regular, shared });
    const service = await f.connect(attempts());
    const writable = await service.open();
    assert.equal(writable.capability, 'writable');
    (sharingSide === 'regular' ? regular : shared)[0].sharingType = 'Coauthor';
    assert.equal((await service.open()).capability, 'writable');
    f.detail.userType = undefined;
    f.detail.sharingType = undefined;
    assert.equal((await service.open()).capability, 'local');
    for (const text of [next, JSON.stringify(original)]) {
      await assert.rejects(service.upload(writable, text), { code: 'FLOW_WRITE_PROTECTED' });
    }
    assert.equal(f.patches.length, 0);
  }
  const regular = [{ displayName: 'Regular label' }];
  const shared = [{ displayName: 'Shared label', userType: 'Owner', sharingType: 'Coauthor' }];
  const f = cloud(undefined, { regular, shared });
  const service = await f.connect(attempts());
  assert.equal((await service.open()).capability, 'local');
  assert.equal(f.patches.length, 0);
});

test('edited and semantic no-op uploads require the shared owner row to still be listed', async (t) => {
  const listing = { displayName: 'Co-owned flow', userType: 'Owner', sharingType: 'Coauthor' };
  const shared = [listing];
  const f = cloud(undefined, { regular: [], shared });
  Object.assign(f.detail, listing);
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  const document = await service.open();
  assert.equal(document.capability, 'writable');
  shared.pop();
  for (const text of [next, JSON.stringify(original)]) {
    await assert.rejects(service.upload(document, text), { code: 'FLOW_WRITE_PROTECTED' });
  }
  assert.equal(f.patches.length, 0);
});

test('conflicting duplicate list rows cannot authorize edited or no-op uploads', async (t) => {
  const listing = { displayName: 'Owned flow', userType: 'Owner' };
  const regular = [listing];
  const f = cloud(undefined, { regular });
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  const document = await service.open();
  assert.equal(document.capability, 'writable');
  regular.push({ ...listing, userType: 'SharedWithMe' });
  for (const text of [next, JSON.stringify(original)]) {
    await assert.rejects(service.upload(document, text), { code: 'FLOW_WRITE_PROTECTED' });
  }
  assert.equal(f.patches.length, 0);
});

test('unavailable provider lists preserve their error when checking write authority', async (t) => {
  const f = cloud();
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  const document = await service.open();
  assert.equal(document.capability, 'writable');
  f.failLists();
  for (const text of [next, JSON.stringify(original)]) {
    await assert.rejects(service.upload(document, text), { code: 'MICROSOFT_UNAVAILABLE' });
  }
  assert.equal(f.patches.length, 0);
});

test('shared, team and unrecognized My flows stay local-only', async (t) => {
  const attempts = await attemptDirectory(t);
  for (const userType of ['SharedWithMe', 'Team', 'future-role', undefined]) {
    const f = cloud();
    f.listing.userType = userType;
    f.detail.userType = userType;
    const service = await f.connect(attempts());
    const document = await service.open();
    assert.equal(document.capability, 'local');
    await assert.rejects(service.upload(document), { code: 'FLOW_WRITE_PROTECTED' });
    assert.equal(f.patches.length, 0);
  }
});

test('an explicit shared role in the detail disqualifies an Owner inventory row', async (t) => {
  const f = cloud();
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  const openedAsOwner = await service.open();
  assert.equal(openedAsOwner.capability, 'writable');
  f.detail.userType = 'SharedWithMe';
  assert.equal((await service.open()).capability, 'local');
  await assert.rejects(service.upload(openedAsOwner), { code: 'FLOW_WRITE_PROTECTED' });
  assert.equal(f.patches.length, 0);
});

test('each save rechecks ownership, solution linkage and the saved definition/connection baseline', async (t) => {
  const attempts = await attemptDirectory(t);
  for (const [code, change] of [
    [
      'FLOW_WRITE_PROTECTED',
      (f) => {
        f.listing.userType = 'SharedWithMe';
      },
    ],
    [
      'DOCUMENT_INVALID',
      (f) => {
        f.detail.workflowUniqueId = flow;
      },
    ],
    [
      'REMOTE_DRIFT',
      (f) => {
        f.detail.definition = { ...original, contentVersion: '2' };
      },
    ],
    [
      'REMOTE_DRIFT',
      (f) => {
        f.detail.connectionReferences = {
          shared_sharepointonline: { connectionName: 'different-connection' },
        };
      },
    ],
  ]) {
    const f = cloud();
    const service = await f.connect(attempts());
    const document = await service.open();
    assert.equal(document.capability, 'writable');
    const priorReads = f.reads.length;
    change(f);
    await assert.rejects(service.upload(document), { code });
    assert.ok(f.reads.length > priorReads);
    assert.equal(f.patches.length, 0);
  }
});

test('a failed backup stops before sending the Flow RP write', async (t) => {
  const f = cloud();
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  const document = await service.open();
  f.onBackup(() => {
    throw new AppError('BACKUP_FAILED', 503);
  });
  await assert.rejects(service.upload(document), { code: 'BACKUP_FAILED' });
  assert.equal(f.patches.length, 0);
});

test('a remote change during backup is caught before the Flow RP write', async (t) => {
  const f = cloud();
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  const document = await service.open();
  const externalEdit = { ...original, contentVersion: '20' };
  f.onBackup(() => {
    f.detail.definition = externalEdit;
  });
  await assert.rejects(service.upload(document), { code: 'REMOTE_DRIFT' });
  assert.deepEqual(f.detail.definition, externalEdit);
  assert.equal(f.patches.length, 0);
});

test('a definitive rejection and matching previous state leave the user edit unverified', async (t) => {
  const f = cloud();
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  const document = await service.open();
  f.respond('reject');
  assert.deepEqual(await service.upload(document), {
    outcome: 'unchanged',
    document: null,
    rejection: { kind: 'other' },
  });
  assert.deepEqual(f.detail.definition, original);
  assert.equal(f.patches.length, 1);
});

test('Flow RP reports the inner definition error without echoing provider-only fields or a previous rejection', async (t) => {
  const f = cloud();
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  const document = await service.open();
  f.respond(() =>
    Response.json(
      {
        error: {
          code: 'InvalidOpenApiFlow',
          innerError: {
            code: 'InvalidTemplate',
            message: "The inputs of template action 'Save' reference action 'secret'",
            parameter: 'hidden',
          },
        },
      },
      { status: 422 },
    ),
  );
  assert.deepEqual(await service.upload(document), {
    outcome: 'unchanged',
    document: null,
    rejection: { kind: 'definition', code: 'InvalidTemplate', action: 'Save' },
  });
  f.respond(() =>
    Response.json(
      { error: { code: 'InvalidTemplate', action: 'secret', message: 'private data' } },
      { status: 400 },
    ),
  );
  assert.deepEqual(await service.upload(document), {
    outcome: 'unchanged',
    document: null,
    rejection: { kind: 'definition', code: 'InvalidTemplate' },
  });
  f.respond('delayed');
  assert.deepEqual(await service.upload(document), { outcome: 'unknown', document: null });
  assert.equal(f.patches.length, 3);
});
test('rejection details follow only the submitting editor and only after unchanged read-back', async (t) => {
  for (const scenario of ['unchanged', 'other editor', 'conflict']) {
    const f = cloud();
    const attempts = await attemptDirectory(t);
    const service = await f.connect(attempts());
    const document = await service.open();
    const other = await service.open();
    f.respond(() => {
      f.detail.definition = null;
      return Response.json({ error: { code: 'InvalidTemplate', action: 'Save' } }, { status: 400 });
    });
    assert.deepEqual(await service.upload(document), { outcome: 'unknown', document: null });
    f.detail.definition = scenario === 'conflict' ? { ...original, contentVersion: '9' } : original;
    assert.deepEqual(await service.reconcile(scenario === 'other editor' ? other : document), {
      outcome: scenario === 'conflict' ? 'conflict' : 'unchanged',
      document: null,
      ...(scenario === 'unchanged'
        ? { rejection: { kind: 'definition', code: 'InvalidTemplate', action: 'Save' } }
        : {}),
    });
    assert.equal(f.patches.length, 1);
  }
});
test('a lost response stays pending with an old read-back through restart until a read verifies it', async (t) => {
  const f = cloud();
  f.detail.lastModifiedTime = '2026-12-10T01:02:03Z';
  const attempts = await attemptDirectory(t);
  f.respond('delayed');
  const service = await f.connect(attempts());
  const document = await service.open();
  assert.equal((await service.upload(document)).outcome, 'unknown');
  assert.equal((await service.reconcile(document)).outcome, 'unknown');
  await assert.rejects(service.upload(document), { code: 'UPLOAD_PENDING' });

  const restarted = await f.connect(attempts());
  const reopened = await restarted.open();
  assert.equal(reopened.pendingText, next);
  assert.equal(reopened.state, 'active');
  assert.equal(reopened.modifiedOn, '2026-12-10T01:02:03Z');
  assert.equal((await restarted.reconcile(reopened)).outcome, 'unknown');
  await assert.rejects(restarted.upload(reopened), { code: 'UPLOAD_PENDING' });
  assert.equal(f.patches.length, 1);

  f.finishDelayed();
  f.detail.state = 'Stopped';
  delete f.detail.lastModifiedTime;
  const verified = await restarted.reconcile(reopened);
  assert.equal(verified.outcome, 'verified');
  assert.equal(verified.document.pendingText, null);
  assert.equal(verified.document.state, 'inactive');
  assert.equal(verified.document.modifiedOn, undefined);
  assert.deepEqual(JSON.parse(verified.document.text), updated);
  assert.equal(f.patches.length, 1);

  const afterVerification = await f.connect(attempts());
  assert.equal((await afterVerification.open()).pendingText, null);
});

test('tabs restored together after a restart each learn that the write was saved', async (t) => {
  const f = cloud();
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  f.respond('delayed');
  assert.equal((await service.upload(await service.open())).outcome, 'unknown');
  const restarted = await f.connect(attempts());
  const tabs = await Promise.all([restarted.open(), restarted.open()]);
  restarted.clearIdle();
  for (let i = 0; i < 32; i++) await restarted.open();
  for (const tab of tabs) assert.equal((await restarted.reconcile(tab)).outcome, 'unknown');
  f.finishDelayed();
  for (const tab of tabs) {
    assert.equal(tab.pendingText, next);
    assert.equal((await restarted.reconcile(tab)).outcome, 'verified');
  }
  assert.equal((await restarted.open()).pendingText, null);
  restarted.clearIdle();
  for (const tab of tabs)
    await assert.rejects(restarted.reconcile(tab), { code: 'DOCUMENT_EXPIRED' });
  assert.equal(f.patches.length, 1);
});

test('an invalid persisted baseline cannot match a live My flow', async (t) => {
  const f = cloud();
  const attempts = await attemptDirectory(t);
  const store = attempts();
  const service = await f.connect(store);
  f.respond('delayed');
  assert.equal((await service.upload(await service.open())).outcome, 'unknown');
  const key = JSON.stringify([account, tenant, flow]);
  const attempt = await store.read(key);
  attempt.before.text = '{';
  await store.save(key, attempt);
  const restarted = await f.connect(attempts());
  assert.equal((await restarted.reconcile(await restarted.open())).outcome, 'conflict');
});

test('explicit acknowledgement of the unchanged remote permits a new user-initiated save', async (t) => {
  const f = cloud();
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  const document = await service.open();
  f.respond('delayed');
  assert.equal((await service.upload(document)).outcome, 'unknown');
  assert.equal((await service.open()).pendingText, next);
  assert.equal((await service.reconcile(document)).outcome, 'unknown');
  assert.equal(f.patches.length, 1);

  assert.deepEqual(await service.reconcile(document, true), {
    outcome: 'unchanged',
    document: null,
  });
  assert.deepEqual(f.detail.definition, original);
  assert.equal(f.patches.length, 1);
  f.respond('success');
  assert.equal((await service.upload(document)).outcome, 'verified');
  assert.equal(f.patches.length, 2);
  assert.deepEqual(f.patches[1].body.properties.definition, updated);
});

test('checking an older My flow save cannot acknowledge the next pending save', async (t) => {
  const f = cloud();
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  const first = await service.open();
  assert.equal((await service.upload(first)).outcome, 'verified');
  const second = await service.open();
  const later = JSON.stringify({ ...updated, contentVersion: '3' });
  f.respond('delayed');
  assert.equal((await service.upload(second, later)).outcome, 'unknown');
  assert.equal((await service.reconcile(first, true)).outcome, 'verified');
  await assert.rejects(service.upload(second, later), { code: 'UPLOAD_PENDING' });
  assert.equal(f.patches.length, 2);
  assert.equal((await service.reconcile(second, true, later)).outcome, 'unchanged');
});

test('checking again after a verified My flow save reports the save', async (t) => {
  const attempts = await attemptDirectory(t);
  const f = cloud();
  const service = await f.connect(attempts());
  const document = await service.open();
  assert.equal((await service.upload(document)).outcome, 'verified');
  const checked = await service.reconcile(document);
  assert.equal(checked.outcome, 'verified');
  assert.deepEqual(JSON.parse(checked.document.text), updated);
  f.detail.definition = { ...original, contentVersion: '9' };
  assert.equal((await service.reconcile(document)).outcome, 'conflict');
  assert.equal(f.patches.length, 1);
});

test('a throttled ownership list fails the open instead of presenting an owned flow as local-only', async (t) => {
  const attempts = await attemptDirectory(t);
  const f = cloud();
  const service = await f.connect(attempts());
  f.failLists(429);
  await assert.rejects(service.open(), { code: 'MICROSOFT_UNAVAILABLE' });
  f.failLists(403);
  assert.equal((await service.open()).capability, 'local');
});

test('repeated checks report the same read-back conflict and never allow an upload over it', async (t) => {
  const f = cloud();
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  const document = await service.open();
  f.respond('delayed');
  assert.equal((await service.upload(document)).outcome, 'unknown');
  f.detail.definition = { ...original, contentVersion: '3' };
  assert.equal((await service.reconcile(document)).outcome, 'conflict');
  assert.equal((await service.reconcile(document)).outcome, 'conflict');
  await assert.rejects(service.upload(document), { code: 'REMOTE_DRIFT' });
  assert.equal(f.patches.length, 1);
});

test('a permission rejection does not unlock a write while read-back is unavailable', async (t) => {
  const f = cloud();
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  const document = await service.open();
  f.respond(() => {
    f.detail.definition = null;
    return new Response(null, { status: 403 });
  });
  assert.deepEqual(await service.upload(document), {
    outcome: 'unknown',
    document: null,
    rejection: { kind: 'permission' },
  });
  f.detail.definition = original;
  assert.deepEqual(await service.reconcile(document), {
    outcome: 'unchanged',
    document: null,
    rejection: { kind: 'permission' },
  });
  assert.equal(f.patches.length, 1);
});

test('a Default environment preserves its Default- prefix when reading and patching Flow RP flows', async (t) => {
  const f = cloud(undefined, {}, { id: `Default-${tenant}`, type: 'Default' });
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  const document = await service.open();
  assert.equal(document.capability, 'writable');
  const result = await service.upload(document);
  assert.equal(result.outcome, 'verified');
  assert.equal(f.patches.length, 1);
});

test('Flow RP recurrence edits verify when the server recomputes evaluatedRecurrence and preserve follow-up saves', async (t) => {
  const f = cloud();
  const initialDefinition = {
    ...original,
    triggers: {
      Recurrence: {
        type: 'Recurrence',
        recurrence: { frequency: 'Day', interval: 1 },
        evaluatedRecurrence: { frequency: 'Day', interval: 1 },
      },
    },
  };
  f.detail.definition = structuredClone(initialDefinition);
  const patchImpl = f.respond;
  f.respond(() => {
    const sent = structuredClone(f.patches.at(-1).body.properties.definition);
    if (sent.triggers?.Recurrence?.recurrence)
      sent.triggers.Recurrence.evaluatedRecurrence = structuredClone(
        sent.triggers.Recurrence.recurrence,
      );
    f.detail.definition = sent;
    return new Response(null, { status: 204 });
  });
  assert.ok(patchImpl);
  const attempts = await attemptDirectory(t);
  const service = await f.connect(attempts());
  const document = await service.open();

  // 1. Recurrence dialog style edit leaves stale evaluatedRecurrence in submitted JSON.
  const intervalTwo = structuredClone(initialDefinition);
  intervalTwo.triggers.Recurrence.recurrence.interval = 2;
  const first = await service.upload(document, JSON.stringify(intervalTwo));
  assert.equal(first.outcome, 'verified');
  assert.equal(f.patches.length, 1);
  assert.equal(f.detail.definition.triggers.Recurrence.evaluatedRecurrence.interval, 2);

  // 2. Formatting-only upload right after stays a semantic no-op without writing.
  const reformatted = await service.upload(first.document, JSON.stringify(intervalTwo, null, 2));
  assert.equal(reformatted.outcome, 'verified');
  assert.equal(f.patches.length, 1);

  // 3. Subsequent Compose edit still applies cleanly against the updated remote baseline.
  const composeEdit = structuredClone(intervalTwo);
  composeEdit.actions.Save.inputs = 'edited-after-recurrence';
  const third = await service.upload(reformatted.document, JSON.stringify(composeEdit));
  assert.equal(third.outcome, 'verified');
  assert.equal(f.patches.length, 2);

  // 4. Reverting interval back to 1 recomputes evaluatedRecurrence cleanly.
  const reverted = structuredClone(initialDefinition);
  reverted.actions.Save.inputs = 'edited-after-recurrence';
  reverted.triggers.Recurrence.evaluatedRecurrence.interval = 2;
  const fourth = await service.upload(third.document, JSON.stringify(reverted));
  assert.equal(fourth.outcome, 'verified');
  assert.equal(f.patches.length, 3);
  assert.equal(f.detail.definition.triggers.Recurrence.evaluatedRecurrence.interval, 1);
});
