import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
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
import { createDocuments } from '../../.cache/node/server/microsoft/documents.js';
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

function createTestSession() {
  return createSession({
    tenantId: tenant,
    save: async () => {},
    run: async (args) =>
      args[1] === 'get-access-token'
        ? {
            accessToken: `test.${Buffer.from(JSON.stringify({ tid: tenant, oid: id })).toString('base64url')}.test`,
          }
        : { tenantId: tenant, user: { name: 'person@example.test' } },
  });
}

test('donorActionsSchema and connectionReferenceSchema enforce strict apiId, connector, operationId, and placeholder rules', () => {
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
    actions: [
      { ...baseAction, parameters: validWithProto },
      baseAction,
      {
        ...baseAction,
        apiId: '/providers/Microsoft.PowerApps/managedApis/shared_teams',
      },
      {
        ...baseAction,
        apiId: '/providers/Microsoft.Web/locations/japaneast/managedApis/shared_teams',
      },
      {
        ...baseAction,
        apiId: '/apis/shared_teams',
        connector: 'shared.teams-v2',
        operationId: 'Post.Message-v2',
      },
    ],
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

  for (const invalidApiId of [
    '/providers/Microsoft.PowerApps/apis/shared_teams/connections/SECRET_INSTANCE',
    '/SECRET_INSTANCE/apis/shared_teams',
    '/subscriptions/11111111-1111-1111-1111-111111111111/providers/Microsoft.PowerApps/apis/shared_teams',
    '/providers/Microsoft.PowerApps/apis/shared_teams/',
    'shared_teams',
    '',
  ]) {
    assert.equal(
      donorActionsSchema.safeParse({
        actions: [{ ...baseAction, apiId: invalidApiId }],
      }).success,
      false,
      invalidApiId,
    );
  }

  for (const invalidConnector of [
    'shared/teams',
    'shared teams',
    '/providers/Microsoft.PowerApps/apis/shared_teams',
    'SECRET_INSTANCE/shared_teams',
    '',
  ]) {
    assert.equal(
      donorActionsSchema.safeParse({
        actions: [{ ...baseAction, connector: invalidConnector }],
      }).success,
      false,
      invalidConnector,
    );
    assert.equal(
      connectionReferenceSchema.safeParse({
        connectionName: 'shared_teams',
        connector: invalidConnector,
      }).success,
      false,
      invalidConnector,
    );
  }

  for (const invalidOperationId of ['Post/Message', 'Post Message', 'Post?secret=1', '']) {
    assert.equal(
      donorActionsSchema.safeParse({
        actions: [{ ...baseAction, operationId: invalidOperationId }],
      }).success,
      false,
      invalidOperationId,
    );
  }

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
  const session = createTestSession();
  const dvParameters = JSON.parse(
    '{"__proto__":"secret-proto-url","dataset":"https://contoso.sharepoint.com/sites/Finance","table":"11111111-2222-3333-4444-555555555555","item/Title":"@triggerBody()?[\'Title\']","top":50," active ":true,"nullable":null,"filters":["Status eq \'Secret\'",0,false,null,{"expr":"@utcNow()"}]}',
  );
  const dvDefinition = {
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
      '003_ConnectionInstanceLeak': {
        type: 'OpenApiConnection',
        inputs: {
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_teams/connections/SECRET_INSTANCE',
            operationId: 'PostMessageToConversation',
            connectionName: 'shared_teams_leak',
          },
        },
      },
      '004_BadOperationId': {
        type: 'OpenApiConnection',
        inputs: {
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_teams',
            operationId: 'Post/SECRET_OPERATION',
            connectionName: 'shared_teams_leak',
          },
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
                apiId:
                  '/subscriptions/99999999-8888-7777-6666-555555555555/providers/Microsoft.PowerApps/apis/shared_sharepointonline/',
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
      properties: {
        definition: dvDefinition,
        connectionReferences: { shared: { connectionName: 'actual-binding' } },
        unknown: 'preserve',
      },
      unknownRoot: [1, 2],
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
    session,
    inventory,
    reader: createReader(fetchImpl, async () => {}),
    fetchImpl,
    backup: async () => {},
  });

  const server = createHttpServer({
    webRoot: '.',
    api: applicationRoutes(session, inventory, service),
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
      /contoso|Finance|TriggerSecret|11111111-2222|99999999-8888|SECRET_INSTANCE|SECRET_OPERATION|secret-proto-url|compose-secret|legacy-secret|secret-metadata-id|shared_sp_action_secret|actual-binding|Bearer|accessToken/,
    );
    const dvParsed = donorActionsSchema.parse(JSON.parse(dvRaw));
    assert.equal(dvParsed.actions.length, 2);
    assert.equal(dvParsed.actions[0].id, '/actions/010_Scope/actions/011_GetItems');
    assert.equal(dvParsed.actions[0].actionName, '011_GetItems');
    assert.equal(dvParsed.actions[0].connector, 'shared_sharepointonline');
    assert.equal(
      dvParsed.actions[0].apiId,
      '/providers/Microsoft.PowerApps/apis/shared_sharepointonline',
    );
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

test('real local HTTP document load and upload always emit authoritative connectionReferences including [] and reject /connections/ leaks', async (t) => {
  const attemptsDir = await mkdtemp(path.join(tmpdir(), 'FlowSlate flowrp refs '));
  t.after(async () => {
    await rm(attemptsDir, { recursive: true, force: true });
  });
  const session = createTestSession();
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
        shared_dv_connection_leak: {
          api: {
            id: '/providers/Microsoft.PowerApps/apis/shared_teams/connections/SECRET_INSTANCE',
          },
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
      shared_rp_connection_leak: {
        id: '/providers/Microsoft.PowerApps/apis/shared_teams/connections/SECRET_INSTANCE',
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
  const flowRpAttempts = localFlowRpAttempts(attemptsDir);
  const service = createDocuments({
    session,
    inventory,
    reader: createReader(fetchImpl, async () => {}),
    fetchImpl,
    backup: async () => {},
    flowRpAttempts,
  });
  const server = createHttpServer({
    webRoot: '.',
    api: applicationRoutes(session, inventory, service),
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
  assert.doesNotMatch(
    dvOpenRaw,
    /cr_secret|dv-concrete-secret|dv-concrete-unproven|SECRET_INSTANCE/,
  );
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
  assert.equal(Object.hasOwn(dvClearedUpload.document, 'connectionReferences'), true);
  assert.deepEqual(dvClearedUpload.document.connectionReferences, []);

  dvClientData = {
    properties: {
      definition: withFallbackAction('shared_dv_in_def_only', 'shared_teams'),
      connectionReferences: {},
    },
  };
  dvEtag += 1;
  const dvEmptyRefsRes = await post(ROUTES.document, {
    account: owner,
    environmentId: tenant,
    flowId: id,
  });
  assert.equal(dvEmptyRefsRes.status, 200);
  const dvEmptyRefsDoc = documentSchema.parse(await dvEmptyRefsRes.json());
  assert.equal(Object.hasOwn(dvEmptyRefsDoc, 'connectionReferences'), true);
  assert.deepEqual(dvEmptyRefsDoc.connectionReferences, []);

  const rpOpenRes = await post(ROUTES.document, {
    account: owner,
    environmentId: tenant,
    flowId: `flowrp~${id}`,
  });
  assert.equal(rpOpenRes.status, 200);
  const rpOpenRaw = await rpOpenRes.text();
  assert.doesNotMatch(rpOpenRaw, /rp-concrete-secret|SECRET_INSTANCE/);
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
  assert.equal(Object.hasOwn(rpClearedUpload.document, 'connectionReferences'), true);
  assert.deepEqual(rpClearedUpload.document.connectionReferences, []);

  rpDetail = {
    ...rpDetail,
    definition: withFallbackAction('shared_rp_in_def_only', 'shared_teams'),
    connectionReferences: {},
  };
  const rpEmptyRefsDoc = documentSchema.parse(
    await (
      await post(ROUTES.document, {
        account: owner,
        environmentId: tenant,
        flowId: `flowrp~${id}`,
      })
    ).json(),
  );
  assert.equal(Object.hasOwn(rpEmptyRefsDoc, 'connectionReferences'), true);
  assert.deepEqual(rpEmptyRefsDoc.connectionReferences, []);

  await flowRpAttempts.save(JSON.stringify([owner, tenant, id]), {
    before: {
      name: 'Attempt Flow RP',
      text: JSON.stringify(withFallbackAction('shared_rp_in_def_only', 'shared_teams')),
      connectionReferences: {},
    },
    submitted: next,
  });
  rpDetail = {
    ...rpDetail,
    connectionReferences: 'invalid-non-record-references',
  };
  const rpAttemptDoc = documentSchema.parse(
    await (
      await post(ROUTES.document, {
        account: owner,
        environmentId: tenant,
        flowId: `flowrp~${id}`,
      })
    ).json(),
  );
  assert.equal(rpAttemptDoc.pendingText, next);
  assert.equal(Object.hasOwn(rpAttemptDoc, 'connectionReferences'), true);
  assert.deepEqual(rpAttemptDoc.connectionReferences, []);
});
