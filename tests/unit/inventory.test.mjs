import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import {
  creatorsSchema,
  environmentsSchema,
  flowsSchema,
  metadataSchema,
  profileSchema,
} from '../../.cache/node/contracts/browsing.js';
import { ROUTES } from '../../.cache/node/contracts/protocol.js';
import { applicationRoutes } from '../../.cache/node/server/application.js';
import { createSession } from '../../.cache/node/server/auth/session.js';
import { AppError } from '../../.cache/node/server/errors.js';
import { createHttpServer } from '../../.cache/node/server/http.js';
import { createInventory, reconcile } from '../../.cache/node/server/microsoft/inventory.js';
import { createReader } from '../../.cache/node/server/microsoft/reads.js';

const tenant = '11111111-1111-1111-1111-111111111111';
const workflow = '22222222-2222-2222-2222-222222222222';
const other = '33333333-3333-3333-3333-333333333333';
const unique = '44444444-4444-4444-4444-444444444444';
const owner = `${tenant}:person@example.test`;
const sharedOwnerFilter = "properties/sharedUserType eq 'Owner'";
const environment = {
  id: tenant,
  displayName: 'Production',
  type: 'Production',
  url: 'https://company.crm.dynamics.com',
  geo: 'Japan',
  azureRegion: 'japaneast',
  createdDateTime: '2024-02-03T04:05:06+09:00',
  createdBy: { id: 'environment-creator-id', type: 'User' },
};
const dv = {
  workflowid: workflow,
  workflowidunique: unique,
  name: 'Approval',
  description: 'Route invoices',
  uniquename: 'custom_invoice_router',
  'statecode@OData.Community.Display.V1.FormattedValue': 'Unpublished',
  'statuscode@OData.Community.Display.V1.FormattedValue': 'Awaiting release',
  'componentstate@OData.Community.Display.V1.FormattedValue': 'Unmanaged layer',
  statecode: 0,
  componentstate: 0,
  createdon: '2025-03-04T05:06:07Z',
  _createdby_value: 'creator-id',
  _modifiedby_value: 'modifier-id',
  '_createdby_value@OData.Community.Display.V1.FormattedValue': '作成者',
  '_modifiedby_value@OData.Community.Display.V1.FormattedValue': 'ผู้แก้ไข',
  providerOnly: { payload: 'not-for-browser' },
};
const rp = {
  name: other,
  properties: {
    displayName: 'Different label',
    workflowEntityId: workflow,
    workflowUniqueId: unique,
    createdTime: '2026-01-01T00:00:00Z',
  },
};

function fixture(
  transform = (value) => value,
  graph,
  tokenFailure,
  tokenResource = environment.url,
) {
  let user = 'person@example.test';
  const calls = [];
  const session = createSession({
    tenantId: tenant,
    save: async () => {},
    run: async (args) => {
      if (args[0] === 'logout') {
        user = '';
        return null;
      }
      if (!user) throw new AppError('CLI_FAILED');
      if (args[1] === 'get-access-token') {
        if (args.at(-1) === tokenResource && tokenFailure) throw new AppError(tokenFailure);
        return {
          accessToken: `test.${Buffer.from(JSON.stringify({ tid: tenant, oid: unique })).toString('base64url')}.test`,
        };
      }
      return { tenantId: tenant, user: { name: user } };
    },
  });
  const fetchImpl = async (input, options) => {
    const url = new URL(input);
    calls.push({ url, options });
    if (url.hostname === 'graph.microsoft.com') {
      assert.ok(graph, 'essential reads must not call Microsoft Graph');
      return graph(url, options);
    }
    let body;
    if (url.hostname === 'api.powerplatform.com') body = { value: [environment, { id: other }] };
    else if (url.hostname === 'api.flow.microsoft.com' && url.searchParams.has('$filter'))
      body = { value: [] };
    else if (url.hostname === 'api.flow.microsoft.com')
      body = {
        value: [
          rp,
          {
            name: workflow,
            properties: {
              displayName: 'Same name is not a relationship',
              createdTime: '2025-06-07T08:09:10.123Z',
              createdBy: { displayName: 'Untrusted RP creator' },
              modifiedBy: 'Untrusted RP modifier',
            },
          },
        ],
      };
    else if (url.pathname.endsWith('/WhoAmI')) body = { UserId: unique };
    else if (url.pathname.endsWith('/solutions'))
      body = {
        value: [
          { solutionid: other, friendlyname: 'Business', uniquename: 'business', version: '3.7.4' },
        ],
      };
    else if (url.searchParams.get('$select') === 'workflowid,solutionid')
      body = { value: [{ workflowid: workflow, solutionid: other }] };
    else body = { value: [dv] };
    const transformed = await transform(body, url);
    return transformed instanceof Response ? transformed : Response.json(transformed);
  };
  const inventory = createInventory(
    session,
    createReader(fetchImpl, async () => {}),
  );
  return {
    session,
    inventory,
    calls,
    switchUser: (name) => {
      user = name;
    },
  };
}

test('unified inventory merges only workflowEntityId and keeps non-solution flows local-only', async () => {
  const { inventory, calls } = fixture();
  assert.deepEqual(await inventory.environments(owner), {
    environments: [
      {
        id: tenant,
        name: 'Production',
        type: 'Production',
        url: environment.url,
        geo: 'Japan',
        azureRegion: 'japaneast',
        createdDateTime: '2024-02-03T04:05:06+09:00',
      },
    ],
    excluded: 1,
  });
  const result = await inventory.flows(tenant, owner);
  assert.equal(result.flows.length, 2);
  assert.equal(result.flows[0].name, 'Approval');
  assert.equal(result.flows[0].flowRpId, other);
  assert.equal(result.flows[1].id, `flowrp~${workflow}`);
  assert.equal(result.flows[1].workflowId, null);
  assert.equal(result.flows[1].owned, null, 'missing RP ownership remains unknown');
  for (const [userType, owned] of [
    ['Owner', true],
    ['SharedWithMe', false],
    ['future-role', null],
    [null, null],
  ]) {
    assert.equal(
      reconcile([], [{ name: workflow, properties: { displayName: 'Role', userType } }]).flows[0]
        .owned,
      owned,
    );
  }
  assert.ok(!calls.some(({ url }) => url.searchParams.get('$select')?.includes('solutionid')));
  const metadata = await inventory.metadata(tenant, owner);
  assert.deepEqual(metadata, {
    available: true,
    solutionsAvailable: true,
    currentUserId: unique,
    solutions: [
      {
        workflowId: workflow,
        solutionId: other,
        name: 'Business',
        uniqueName: 'business',
        version: '3.7.4',
      },
    ],
  });
});

test('unresolved and contradictory Dataverse relationships are visibly quarantined', () => {
  const result = reconcile(
    [dv],
    [
      { name: tenant, properties: { displayName: 'Unknown relation', workflowEntityId: other } },
      {
        name: other,
        properties: { displayName: 'Missing relation', sharingType: 'CommonDataService' },
      },
      {
        name: unique,
        properties: {
          displayName: 'Conflict',
          workflowEntityId: workflow,
          workflowUniqueId: other,
        },
      },
    ],
  );
  assert.equal(result.quarantined, 3);
  assert.equal(result.flows.length, 1);
  assert.equal(result.flows[0].flowRpId, null);
});

test('optional solution and identity failures degrade independently without blocking inventory', async () => {
  for (const [failSolutions, failIdentity] of [
    [true, true],
    [true, false],
    [false, true],
  ]) {
    const { inventory } = fixture((body, url) => {
      if (
        (failSolutions && url.pathname.endsWith('/solutions')) ||
        (failIdentity && url.pathname.endsWith('/WhoAmI'))
      )
        throw new Error('provider detail must not escape');
      return body;
    });
    await inventory.environments(owner);
    assert.equal((await inventory.flows(tenant, owner)).flows.length, 2);
    assert.deepEqual(await inventory.metadata(tenant, owner), {
      available: false,
      solutionsAvailable: !failSolutions,
      currentUserId: failIdentity ? '' : unique,
      solutions: failSolutions
        ? []
        : [
            {
              workflowId: workflow,
              solutionId: other,
              name: 'Business',
              uniqueName: 'business',
              version: '3.7.4',
            },
          ],
    });
  }
});

test('optional metadata degrades on token failure and propagates a changed session', async () => {
  for (const code of ['CLI_FAILED', 'SESSION_CHANGED']) {
    const f = fixture(undefined, undefined, code);
    await f.inventory.environments(owner);
    const metadata = f.inventory.metadata(tenant, owner);
    if (code === 'SESSION_CHANGED') await assert.rejects(metadata, { code });
    else
      assert.deepEqual(await metadata, {
        available: false,
        solutionsAvailable: false,
        solutions: [],
        currentUserId: '',
      });
    assert.equal(f.calls.length, 1);
  }
});

test('ambiguous relationship keys never select the first provider row as a binding', () => {
  const result = reconcile([dv], [rp, { ...rp, name: tenant }]);
  assert.equal(result.quarantined, 2);
  assert.equal(result.flows[0].flowRpId, null);
});

test('shared owner inventory adds co-owned flows and preserves regular records on overlap', async () => {
  const personal = { name: workflow, properties: { displayName: 'Personal', userType: 'Owner' } };
  const overlap = {
    name: '55555555-5555-5555-5555-555555555555',
    properties: { displayName: 'Regular', sharedUserType: ' ' },
  };
  const shared = {
    name: unique,
    properties: { displayName: 'Co-owned', userType: 'Owner', sharingType: 'Coauthor' },
  };
  const { inventory } = fixture((body, url) => {
    if (url.hostname !== 'api.flow.microsoft.com') return body;
    if (url.searchParams.get('$filter') !== sharedOwnerFilter)
      return { value: [personal, overlap] };
    return {
      value: [
        shared,
        { ...personal, properties: { ...personal.properties, displayName: 'Duplicate' } },
        {
          name: overlap.name,
          properties: { displayName: 'Filtered', userType: 'Owner', sharedUserType: 'Owner' },
        },
        { ...rp, properties: { ...rp.properties, userType: 'Owner' } },
        {
          name: tenant,
          properties: { displayName: 'Unresolved solution flow', sharingType: 'CommonDataService' },
        },
      ],
    };
  });
  await inventory.environments(owner);
  const result = await inventory.flows(tenant, owner);
  assert.equal(result.quarantined, 1);
  assert.deepEqual(
    result.flows.map(({ id, name, owned, shared: isShared, flowRpId }) => ({
      id,
      name,
      owned,
      shared: isShared ?? false,
      flowRpId,
    })),
    [
      { id: workflow, name: 'Approval', owned: null, shared: false, flowRpId: other },
      {
        id: `flowrp~${workflow}`,
        name: 'Personal',
        owned: true,
        shared: false,
        flowRpId: workflow,
      },
      {
        id: `flowrp~${overlap.name}`,
        name: 'Regular',
        owned: null,
        shared: true,
        flowRpId: overlap.name,
      },
      { id: `flowrp~${unique}`, name: 'Co-owned', owned: true, shared: true, flowRpId: unique },
    ],
  );
  const sharedRoleOnly = reconcile(
    [],
    [{ name: unique, properties: { displayName: 'Shared with me', userType: 'SharedWithMe' } }],
  );
  assert.equal(sharedRoleOnly.flows[0].owned, false);
  assert.equal(sharedRoleOnly.flows[0].shared, true);
});

test('malformed regular pages fail the whole inventory', async () => {
  for (const raw of [{ value: [{ name: 'bad' }] }, { wrong: [] }]) {
    const { inventory } = fixture((body, url) =>
      url.hostname === 'api.flow.microsoft.com' && !url.searchParams.has('$filter') ? raw : body,
    );
    await inventory.environments(owner);
    await assert.rejects(inventory.flows(tenant, owner), { code: 'INVENTORY_INVALID' });
  }
});

test('shared owner list failures and conflicting duplicates reject the inventory', async () => {
  for (const code of ['MICROSOFT_UNAVAILABLE', 'INVENTORY_INVALID']) {
    const { inventory } = fixture((body, url) => {
      if (
        url.hostname !== 'api.flow.microsoft.com' ||
        url.searchParams.get('$filter') !== sharedOwnerFilter
      )
        return body;
      if (code === 'MICROSOFT_UNAVAILABLE') throw new Error('Shared owner list unavailable');
      return { value: [rp, { ...rp, properties: { ...rp.properties, userType: 'Owner' } }] };
    });
    await inventory.environments(owner);
    await assert.rejects(inventory.flows(tenant, owner), { code });
  }
});

test('Flow RP list 403 returns explicitly partial Dataverse inventory only', async () => {
  for (const forbiddenOwner of [false, true]) {
    const { inventory } = fixture((body, url) => {
      if (
        url.hostname === 'api.flow.microsoft.com' &&
        url.searchParams.has('$filter') === forbiddenOwner
      )
        return new Response(null, { status: 403 });
      return body;
    });
    await inventory.environments(owner);
    const result = flowsSchema.parse(await inventory.flows(tenant, owner));
    assert.equal(result.flowRpAvailable, false);
    assert.equal(result.flows.length, 1);
    assert.equal(result.flows[0].provider, 'dataverse');
    assert.equal(result.flows[0].flowRpId, null);
    assert.equal(result.flows[0].owned, null);
  }
  assert.equal(flowsSchema.parse({ flows: [], quarantined: 0 }).flowRpAvailable, true);
});

test('partial inventory never masks Dataverse, token or other Flow RP failures', async () => {
  for (const variant of ['dataverse', 'mixed', 'malformed', 'token']) {
    const tokenFailure = variant === 'token' ? 'CLI_FAILED' : undefined;
    const { inventory } = fixture(
      (body, url) => {
        if (url.hostname === 'api.flow.microsoft.com') {
          if (variant === 'mixed' && url.searchParams.has('$filter'))
            return new Response(null, { status: 500 });
          if (variant === 'malformed' && url.searchParams.has('$filter')) return { wrong: [] };
          return new Response(null, { status: 403 });
        }
        if (variant === 'dataverse' && url.pathname.endsWith('/workflows'))
          return new Response(null, { status: 403 });
        return body;
      },
      undefined,
      tokenFailure,
      'https://service.flow.microsoft.com',
    );
    await inventory.environments(owner);
    await assert.rejects(inventory.flows(tenant, owner), {
      code:
        variant === 'token'
          ? 'CLI_FAILED'
          : variant === 'malformed'
            ? 'INVENTORY_INVALID'
            : 'MICROSOFT_UNAVAILABLE',
    });
  }
});

test('identical Flow RP rows are deduplicated within pages and across pages', async () => {
  const { inventory } = fixture((body, url) => {
    if (url.hostname !== 'api.flow.microsoft.com') return body;
    if (url.searchParams.has('page')) return { value: [rp] };
    if (url.searchParams.get('$filter') === sharedOwnerFilter) return { value: [rp, rp] };
    const next = new URL(url);
    next.searchParams.set('page', '2');
    return { value: [rp], nextLink: next.href };
  });
  await inventory.environments(owner);
  const result = await inventory.flows(tenant, owner);
  assert.equal(result.flows[0].flowRpId, other);
  assert.equal(result.quarantined, 0);
});

test('same-list conflicts fail closed regardless of row order', async () => {
  const base = { name: other, properties: { displayName: 'Owned', userType: 'Owner' } };
  for (const changes of [
    { userType: 'User' },
    { workflowEntityId: workflow },
    { workflowUniqueId: unique },
    { displayName: 'Different' },
  ]) {
    const changed = { ...base, properties: { ...base.properties, ...changes } };
    for (const rows of [
      [base, changed],
      [changed, base],
    ]) {
      const { inventory } = fixture((body, url) =>
        url.hostname === 'api.flow.microsoft.com' && !url.searchParams.has('$filter')
          ? { value: rows }
          : body,
      );
      await inventory.environments(owner);
      await assert.rejects(inventory.flows(tenant, owner), { code: 'INVENTORY_INVALID' });
    }
  }
});

test('cross-list contradictory ownership or relationship evidence fails closed in either order', async () => {
  const base = { name: other, properties: { displayName: 'Local', userType: 'Owner' } };
  for (const properties of [
    { userType: 'User' },
    { workflowEntityId: workflow },
    { workflowUniqueId: unique },
    { sharingType: 'CommonDataService' },
  ]) {
    for (const reverse of [false, true]) {
      const changed = { ...base, properties: { ...base.properties, ...properties } };
      const { inventory } = fixture((body, url) => {
        if (url.hostname !== 'api.flow.microsoft.com') return body;
        const shared = url.searchParams.get('$filter') === sharedOwnerFilter;
        return { value: [shared !== reverse ? changed : base] };
      });
      await inventory.environments(owner);
      await assert.rejects(inventory.flows(tenant, owner), { code: 'INVENTORY_INVALID' });
    }
  }
});

test('solution unique ID alone is not shown as a personal flow', () => {
  const result = reconcile(
    [dv],
    [{ name: other, properties: { displayName: 'Linked', workflowUniqueId: unique } }],
  );
  assert.equal(result.quarantined, 1);
  assert.equal(result.flows.length, 1);
  assert.equal(result.flows[0].flowRpId, null);
});

test('a previous browser account cannot read another account into its cache key', async () => {
  const f = fixture();
  await f.inventory.environments(owner);
  f.switchUser('other@example.test');
  await assert.rejects(f.inventory.environments(owner), { code: 'SESSION_CHANGED' });
  await assert.rejects(f.inventory.flows(tenant, owner), { code: 'SESSION_CHANGED' });
  await assert.rejects(f.inventory.flows(tenant, `${tenant}:other@example.test`), {
    code: 'ENVIRONMENT_UNKNOWN',
  });
});

test('an account switch during collection prevents environment registration', async () => {
  const f = fixture((body) => {
    f.switchUser('other@example.test');
    return body;
  });
  await assert.rejects(f.inventory.environments(owner), { code: 'SESSION_CHANGED' });
  await assert.rejects(f.inventory.flows(tenant, `${tenant}:other@example.test`), {
    code: 'ENVIRONMENT_UNKNOWN',
  });
});

test('continuations never send credentials to a foreign host or return a looped partial list', async () => {
  for (const continuation of ['https://foreign.test/page', 'https://safe.test/list']) {
    const calls = [];
    const reader = createReader(async (url) => {
      calls.push(url);
      return Response.json({ value: [1], '@odata.nextLink': continuation });
    });
    await assert.rejects(
      reader.collection(
        'https://safe.test/list',
        { token: async () => 'test-only' },
        'https://safe.test',
      ),
      { code: 'INVENTORY_INVALID' },
    );
    assert.deepEqual(calls, ['https://safe.test/list']);
  }
});

test('OData collection follows lowercase continuations and rejects conflicting spellings', async () => {
  const resource = 'https://safe.test';
  const first = `${resource}/list`;
  const second = `${resource}/page/2`;
  const context = { token: async () => 'test-only' };
  for (const primary of [undefined, second, `${resource}/page/3`]) {
    const calls = [];
    const reader = createReader(async (url) => {
      calls.push(url);
      return Response.json(
        url === first
          ? { value: [1], '@odata.nextlink': second, '@odata.nextLink': primary }
          : { value: [2] },
      );
    });
    const result = reader.collection(first, context, resource);
    if (primary && primary !== second) {
      await assert.rejects(result, { code: 'INVENTORY_INVALID' });
      assert.deepEqual(calls, [first]);
    } else {
      assert.deepEqual(await result, [1, 2]);
      assert.deepEqual(calls, [first, second]);
    }
  }
});

test('bounded retry honors short Retry-After and never retries ordinary forbidden responses', async () => {
  const delays = [];
  let count = 0;
  const reader = createReader(
    async () =>
      ++count === 1
        ? new Response('', { status: 429, headers: { 'retry-after': '1' } })
        : Response.json({ value: [] }),
    async (ms) => delays.push(ms),
  );
  await reader.collection(
    'https://safe.test/list',
    { token: async () => 'test-only' },
    'https://safe.test',
  );
  assert.deepEqual(delays, [1000]);
  count = 0;
  await assert.rejects(
    createReader(async () => {
      count += 1;
      return new Response('', { status: 403 });
    }).json('https://safe.test', { token: async () => 'test-only' }, 'https://safe.test'),
    {
      code: 'MICROSOFT_UNAVAILABLE',
      diagnostic: { source: 'reader', reason: 'upstream-status', upstreamStatus: 403 },
    },
  );
  assert.equal(count, 1);
});

test('actual HTTP browsing API validates intent/origin and exposes no token or provider payload', async () => {
  const f = fixture();
  const server = createHttpServer({ webRoot: '.', api: applicationRoutes(f.session, f.inventory) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const session = await (await fetch(origin + ROUTES.session)).json();
    assert.deepEqual(session, {
      tenantId: tenant,
      account: { tenantId: tenant, name: 'person@example.test' },
    });
    const response = await fetch(
      `${origin}${ROUTES.environments}?${new URLSearchParams({ account: owner })}`,
    );
    assert.equal(response.status, 200);
    const environmentBody = environmentsSchema.parse(await response.json());
    assert.deepEqual(environmentBody.environments, [
      {
        id: tenant,
        name: 'Production',
        url: environment.url,
        type: 'Production',
        geo: 'Japan',
        azureRegion: 'japaneast',
        createdDateTime: '2024-02-03T04:05:06+09:00',
      },
    ]);
    const flowResponse = await fetch(
      `${origin}${ROUTES.flows}?${new URLSearchParams({ account: owner, environmentId: tenant })}`,
    );
    assert.equal(flowResponse.status, 200);
    const rawFlowBody = await flowResponse.json();
    assert.equal(rawFlowBody.flowRpAvailable, true);
    const flowBody = flowsSchema.parse(rawFlowBody);
    const [dataverse, localOnly] = flowBody.flows;
    assert.equal(dataverse.createdOn, dv.createdon, 'Dataverse remains authoritative after merge');
    assert.equal(dataverse.createdBy, '作成者');
    assert.equal(dataverse.state, 'draft');
    assert.equal(dataverse.componentState, 0, 'runtime Draft does not change component protection');
    assert.equal(dataverse.modifiedBy, 'ผู้แก้ไข');
    assert.equal(dataverse.workflowId, workflow);
    assert.equal(dataverse.flowRpId, other);
    assert.equal(localOnly.createdOn, '2025-06-07T08:09:10.123Z');
    assert.equal(localOnly.workflowId, null);
    assert.equal(localOnly.provider, 'flowrp');
    assert.equal(localOnly.owned, null);
    assert.equal(dataverse.description, 'Route invoices');
    assert.equal(dataverse.uniqueName, 'custom_invoice_router');
    assert.equal(dataverse.stateLabel, 'Unpublished');
    assert.equal(dataverse.statusLabel, 'Awaiting release');
    assert.equal(dataverse.componentStateLabel, 'Unmanaged layer');
    assert.equal('createdBy' in localOnly, false);
    assert.equal('modifiedBy' in localOnly, false);
    assert.doesNotMatch(
      JSON.stringify({ environmentBody, flowBody }),
      /accessToken|Authorization|Bearer|creator-id|modifier-id|Untrusted RP|not-for-browser/,
    );
    const inventoryRequests = f.calls.map(({ url }) => url);
    assert.equal(inventoryRequests.length, 4, 'one environment and three inventory requests');
    const flowRpRequests = inventoryRequests.filter(
      (url) => url.hostname === 'api.flow.microsoft.com',
    );
    assert.deepEqual(
      new Set(flowRpRequests.map((url) => url.searchParams.get('$filter'))),
      new Set([null, sharedOwnerFilter]),
    );
    assert.ok(flowRpRequests.some((url) => url.search.includes('&$filter=')));
    const workflowRequest = f.calls.find(({ url }) => url.pathname.endsWith('/workflows'));
    const selected = new Set(workflowRequest.url.searchParams.get('$select').split(','));
    for (const field of [
      'createdon',
      '_createdby_value',
      '_modifiedby_value',
      'description',
      'uniquename',
      'statuscode',
    ])
      assert.ok(selected.has(field), `workflow query must request ${field}`);
    for (const field of ['clientdata', 'definition', 'solutionid'])
      assert.equal(selected.has(field), false, `${field} must not block the primary inventory`);
    assert.match(
      workflowRequest.options.headers.Prefer,
      /OData\.Community\.Display\.V1\.FormattedValue/,
    );
    const metadataResponse = await fetch(
      `${origin}${ROUTES.metadata}?${new URLSearchParams({ account: owner, environmentId: tenant })}`,
    );
    assert.equal(metadataResponse.status, 200);
    assert.deepEqual(metadataSchema.parse(await metadataResponse.json()), {
      available: true,
      solutionsAvailable: true,
      currentUserId: unique,
      solutions: [
        {
          workflowId: workflow,
          solutionId: other,
          name: 'Business',
          uniqueName: 'business',
          version: '3.7.4',
        },
      ],
    });
    assert.equal(f.calls.length, 7, 'only the existing three optional metadata requests');
    assert.ok(
      f.calls
        .find(({ url }) => url.pathname.endsWith('/solutions'))
        .url.searchParams.get('$select')
        .split(',')
        .includes('uniquename'),
    );
    const post = (body, source = origin) =>
      fetch(origin + ROUTES.logout, {
        method: 'POST',
        headers: { Origin: source, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    assert.equal((await post({ confirm: true }, 'https://outside.test')).status, 403);
    assert.equal((await post({})).status, 400);
    const malformed = await fetch(origin + ROUTES.logout, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: Buffer.from([0xff]),
    });
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { error: 'REQUEST_INVALID' });
    assert.equal((await post({ confirm: true })).status, 200);
    assert.equal((await (await fetch(origin + ROUTES.session)).json()).account, null);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('sparse inventory metadata stays absent without inventing dates, regions or people', async () => {
  let absent;
  const f = fixture((body, url) => {
    if (url.hostname === 'api.powerplatform.com')
      return {
        ...body,
        value: body.value.map((row) => ({
          ...row,
          geo: absent,
          azureRegion: absent,
          createdDateTime: absent,
        })),
      };
    if (url.hostname === 'api.flow.microsoft.com')
      return {
        ...body,
        value: body.value.map((row) => ({
          ...row,
          properties: { ...row.properties, createdTime: absent },
        })),
      };
    return {
      ...body,
      value: body.value.map((row) => ({
        ...row,
        createdon: absent,
        '_createdby_value@OData.Community.Display.V1.FormattedValue': absent,
        '_modifiedby_value@OData.Community.Display.V1.FormattedValue': absent,
      })),
    };
  });
  const server = createHttpServer({ webRoot: '.', api: applicationRoutes(f.session, f.inventory) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    for (absent of [undefined, null, '']) {
      const environmentResponse = await fetch(
        `${origin}${ROUTES.environments}?${new URLSearchParams({ account: owner })}`,
      );
      assert.equal(environmentResponse.status, 200);
      const environments = environmentsSchema.parse(await environmentResponse.json());
      assert.deepEqual(environments.environments, [
        { id: tenant, name: 'Production', url: environment.url, type: 'Production' },
      ]);
      const flowResponse = await fetch(
        `${origin}${ROUTES.flows}?${new URLSearchParams({ account: owner, environmentId: tenant })}`,
      );
      assert.equal(flowResponse.status, 200);
      const { flows } = flowsSchema.parse(await flowResponse.json());
      assert.equal(flows.length, 2);
      for (const flow of flows) {
        for (const field of ['createdOn', 'createdBy', 'modifiedBy'])
          assert.equal(field in flow, false, `${field} must remain unknown`);
      }
      assert.doesNotMatch(JSON.stringify(flows), /creator-id|modifier-id|Untrusted RP/);
    }
    assert.equal(f.calls.length, 12, 'sparse metadata adds no enrichment requests');
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('optional HTTP identity reads preserve sign-in and inventory while scoping Graph data to the account', async () => {
  let photoType = 'image/png';
  let profileAvailable = true;
  const f = fixture(
    (value, url) =>
      url.hostname === 'api.powerplatform.com'
        ? {
            value: [
              ...value.value,
              { ...environment, id: 'same-creator', url: 'https://another.example.test' },
              {
                ...environment,
                id: 'denied-creator',
                createdBy: { id: 'unreadable', type: 'user' },
              },
              { ...environment, id: 'legacy-id', createdBy: 'raw-id' },
              { ...environment, id: 'service', createdBy: { id: 'raw-id', type: 'Application' } },
            ],
          }
        : value,
    (url, options) => {
      if (url.pathname === '/v1.0/me') {
        if (!profileAvailable) return new Response(null, { status: 403 });
        return Response.json({ displayName: '  Local User  ', mail: 'private@example.test' });
      }
      if (url.pathname === '/v1.0/me/photos/96x96/$value') {
        return new Response('photo', { headers: { 'Content-Type': photoType } });
      }
      if (url.pathname === '/v1.0/$batch') {
        const { requests } = JSON.parse(options.body);
        return Response.json({
          responses: [
            { id: requests[1].id, status: 403, body: { error: { code: 'Denied' } } },
            { id: requests[0].id, status: 200, body: { displayName: '環境作成者' } },
          ],
        });
      }
      throw new Error('Unexpected Graph path');
    },
  );
  const server = createHttpServer({ webRoot: '.', api: applicationRoutes(f.session, f.inventory) });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const scoped = (route, account = owner) =>
    fetch(`${origin}${route}?${new URLSearchParams({ account })}`);
  const graphCalls = () => f.calls.filter(({ url }) => url.hostname === 'graph.microsoft.com');
  try {
    const login = await fetch(origin + ROUTES.login, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(login.status, 200);
    assert.equal((await login.json()).account.name, 'person@example.test');
    const response = await scoped(ROUTES.environments);
    assert.equal(response.status, 200);
    const environments = environmentsSchema.parse(await response.json());
    assert.equal(environments.environments.length, 5);
    assert.doesNotMatch(JSON.stringify(environments), /creator-id|raw-id|unreadable/);
    assert.equal(graphCalls().length, 0);

    const profile = await scoped(ROUTES.profile);
    assert.deepEqual(profileSchema.parse(await profile.json()), {
      displayName: 'Local User',
      mail: 'private@example.test',
      photo: 'data:image/png;base64,cGhvdG8=',
    });
    const creators = await scoped(ROUTES.creators);
    assert.deepEqual(creatorsSchema.parse(await creators.json()), {
      creators: [
        { id: tenant, name: '環境作成者' },
        { id: 'same-creator', name: '環境作成者' },
      ],
    });
    const nameRequests = graphCalls().filter(({ url }) => url.pathname === '/v1.0/$batch');
    assert.equal(nameRequests.length, 1);
    assert.deepEqual(
      JSON.parse(nameRequests[0].options.body).requests.map((request) => request.url),
      [
        '/users/environment-creator-id?$select=displayName',
        '/users/unreadable?$select=displayName',
      ],
    );

    photoType = 'image/svg+xml';
    assert.deepEqual(await (await scoped(ROUTES.profile)).json(), {
      displayName: 'Local User',
      mail: 'private@example.test',
    });
    assert.equal(
      profileSchema.safeParse({ photo: 'data:image/svg+xml;base64,cGhvdG8=' }).success,
      false,
    );
    profileAvailable = false;
    photoType = 'image/jpg';
    assert.deepEqual(await (await scoped(ROUTES.profile)).json(), {
      photo: 'data:image/jpeg;base64,cGhvdG8=',
    });

    f.switchUser('next@example.test');
    const priorCallCount = graphCalls().length;
    for (const route of [ROUTES.profile, ROUTES.creators]) {
      const stale = await scoped(route);
      assert.equal(stale.status, 409);
      assert.deepEqual(await stale.json(), { error: 'SESSION_CHANGED' });
    }
    assert.deepEqual(await (await scoped(ROUTES.creators, `${tenant}:next@example.test`)).json(), {
      creators: [],
    });
    assert.equal(graphCalls().length, priorCallCount);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Default environment keeps its Default- prefix for Flow RP and falls back on 403 candidate order', async () => {
  const defaultId = `Default-${tenant}`;
  const defaultEnv = { ...environment, id: defaultId, type: 'Default', tenantId: tenant };
  const myFlow = {
    name: unique,
    properties: { displayName: 'Personal in Default', userType: 'Owner' },
  };
  const requested = [];
  const f = fixture((body, url) => {
    if (url.hostname === 'api.powerplatform.com') return { value: [defaultEnv] };
    if (url.hostname === 'api.flow.microsoft.com') {
      requested.push(url.pathname);
      return url.searchParams.has('$filter') ? { value: [] } : { value: [myFlow] };
    }
    return body;
  });
  const environments = await f.inventory.environments(owner);
  assert.equal('tenantId' in environments.environments[0], false);
  const loaded = flowsSchema.parse(await f.inventory.flows(defaultId, owner));
  assert.equal(loaded.flowRpAvailable, true);
  assert.ok(loaded.flows.some((item) => item.id === `flowrp~${unique}`));
  assert.deepEqual(requested, [
    `/providers/Microsoft.ProcessSimple/environments/${defaultId}/flows`,
    `/providers/Microsoft.ProcessSimple/environments/${defaultId}/flows`,
  ]);

  const bareEnvId = '55555555-5555-5555-5555-555555555555';
  for (const mode of ['tenant-fallback', 'bare-fallback', 'non-403-fail']) {
    const attempts = [];
    const bareEnv = { ...environment, id: bareEnvId, type: 'Default', tenantId: tenant };
    const candidateFixture = fixture((body, url) => {
      if (url.hostname === 'api.powerplatform.com') return { value: [bareEnv] };
      if (url.hostname === 'api.flow.microsoft.com') {
        attempts.push(url.pathname);
        if (url.pathname.includes(`/Default-${bareEnvId}/`))
          return new Response(null, { status: 403 });
        if (url.pathname.includes(`/Default-${tenant}/`)) {
          if (mode === 'non-403-fail') return new Response(null, { status: 500 });
          if (mode === 'bare-fallback') return new Response(null, { status: 403 });
        }
        return url.searchParams.has('$filter') ? { value: [] } : { value: [myFlow] };
      }
      return body;
    });
    await candidateFixture.inventory.environments(owner);
    if (mode === 'non-403-fail') {
      await assert.rejects(candidateFixture.inventory.flows(bareEnvId, owner), {
        code: 'MICROSOFT_UNAVAILABLE',
      });
      continue;
    }
    const result = flowsSchema.parse(await candidateFixture.inventory.flows(bareEnvId, owner));
    assert.equal(result.flowRpAvailable, true);
    const cachedStart = attempts.length;
    await candidateFixture.inventory.flows(bareEnvId, owner);
    assert.equal(
      new Set(attempts.slice(cachedStart)).size,
      1,
      'resolved Flow RP environment ID should be reused on repeat reads',
    );
    // Opening another tab or refreshing reads the environments again.
    await candidateFixture.inventory.environments(owner);
    assert.equal(
      candidateFixture.inventory.flowRpEnvironmentId(bareEnvId, owner),
      mode === 'tenant-fallback' ? `Default-${tenant}` : bareEnvId,
    );
  }
});
