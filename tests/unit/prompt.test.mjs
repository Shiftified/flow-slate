import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { MAX_PATCH_OPERATIONS } from '../../.cache/node/core/patch.js';
import {
  buildPrompt,
  connectorFromApiId,
  extractDonorActions,
  flowFileStem,
  MAX_DONOR_ACTIONS,
  PROMPT_INLINE_LIMIT,
  resolveDonorAttachments,
  summarizeConnectionReferences,
} from '../../.cache/node/core/prompt.js';

const definition = {
  triggers: {},
  actions: { Send: { type: 'Compose', inputs: '<a href="https://example.test">````</a>' } },
};
const compact = JSON.stringify(definition);
const pretty = JSON.stringify(definition, null, 2);
const input = {
  flowName: '  Approval\n Flow  ',
  language: 'ja',
  request: '承認を追加して',
  definition,
  hash: createHash('sha256').update(compact).digest('hex'),
  diagnostics: [],
};

function makePaddedInput(paddingLength) {
  const paddedDefinition = {
    triggers: {},
    actions: { Pad: { type: 'Compose', inputs: 'x'.repeat(paddingLength) } },
  };
  const paddedCompact = JSON.stringify(paddedDefinition);
  return {
    ...input,
    definition: paddedDefinition,
    hash: createHash('sha256').update(paddedCompact).digest('hex'),
  };
}

test('all patch requests keep the same structural and naming rules, even on repair', () => {
  const prior = { error: 'missing action', previousResponse: 'old answer' };
  for (const followUp of [
    undefined,
    { kind: 'repair', ...prior },
    { kind: 'upload', provider: 'dataverse', ...prior },
  ]) {
    const { text: prompt, attachment } = buildPrompt({ ...input, followUp });
    assert.equal(attachment, null);
    assert.ok(prompt.startsWith('Flow: Approval Flow\n'));
    assert.ok(prompt.includes(input.request));
    assert.ok(prompt.includes(`"baseSha256":"${input.hash}"`));
    assert.ok(prompt.includes(`CURRENT_DEFINITION_JSON\n\`\`\`\`\`json\n${compact}\n\`\`\`\`\``));
    assert.match(prompt, /Japanese/);
    assert.match(prompt, /NEEDS_INFORMATION:/);
    assert.ok(prompt.includes(`at most ${MAX_PATCH_OPERATIONS} operations`));
    assert.match(prompt, /Never truncate the changes or omit dependent references/);
    assert.match(prompt, /Try\/Catch Scopes[\s\S]*Terminate: Failed/);
    assert.match(prompt, /Limit nesting to 4 levels/);
    assert.match(prompt, /Keep shared-state mutations sequential/);
    assert.match(prompt, /Compose, producing a clear Boolean value/);
    assert.match(prompt, /flow-wide, three-digit sequential number/);
    assert.match(prompt, /insert, delete, or move any action or control, renumber the whole flow/);
    assert.match(
      prompt,
      /update every affected expression, action reference, and runAfter dependency atomically/,
    );
    assert.match(
      prompt,
      /without inserting, deleting, or moving anything, preserve its existing sequence number/,
    );
    assert.match(
      prompt,
      /do not insert, delete, move, or rename any action or control, preserve the existing names/,
    );
    assert.match(
      prompt,
      /only when they are verified as supported by that action's exact operationId/,
    );
    assert.doesNotMatch(prompt, /LOCAL_STATIC_ANALYSIS/);
    if (followUp) {
      assert.ok(prompt.includes(prior.error));
      assert.ok(prompt.includes(prior.previousResponse));
    }
  }
});

test('diagnostics report the current subject and path as advice alongside the hash', () => {
  const { text: prompt, attachment } = buildPrompt({
    ...input,
    language: 'th',
    diagnostics: [
      { code: 'ACTION_REFERENCE_MISSING', subject: 'A', path: '/actions/Send', message: 'ไม่มี A' },
    ],
  });
  assert.equal(attachment, null);
  assert.match(prompt, /Thai/);
  assert.ok(prompt.includes(`BASE_SHA256\n${input.hash}`));
  assert.match(
    prompt,
    /LOCAL_STATIC_ANALYSIS[\s\S]*ACTION_REFERENCE_MISSING.*ไม่มี A.*\/actions\/Send/,
  );
  assert.match(prompt, /Do not invent unrelated changes/);
  assert.match(prompt, /describe exactly the definition below\./);
});

test('stale responses are reference material for a new patch on the current definition', () => {
  const previousResponse = JSON.stringify({
    baseSha256: 'a'.repeat(64),
    summary: 'previous patch',
    patch: [],
  });
  const { text: prompt, attachment } = buildPrompt({
    ...input,
    request: '',
    followUp: { kind: 'repair', error: 'PATCH_BASE_MISMATCH', previousResponse },
  });
  assert.equal(attachment, null);
  assert.match(prompt, /preserving intervening edits/);
  assert.match(prompt, /PATCH_BASE_MISMATCH/);
  assert.ok(prompt.includes(`BASE_SHA256\n${input.hash}`));
  assert.ok(prompt.includes(compact));
  assert.ok(prompt.includes(previousResponse));
});

test('upload recovery describes the actual write and keeps human Designer steps separate', () => {
  for (const provider of ['dataverse', 'flowrp']) {
    const failure = { provider, error: 'InvalidTemplate', previousResponse: 'previous patch' };
    const { text: repair, attachment: repairAttachment } = buildPrompt({
      ...input,
      followUp: { ...failure, kind: 'upload' },
    });
    const { text: designer, attachment: designerAttachment } = buildPrompt({
      ...input,
      followUp: { ...failure, kind: 'designer' },
    });
    assert.equal(repairAttachment, null);
    assert.equal(designerAttachment, null);
    for (const prompt of [repair, designer]) {
      assert.match(prompt, /InvalidTemplate/);
      if (provider === 'dataverse') assert.match(prompt, /conditional Dataverse upload/);
      else {
        assert.match(prompt, /Flow RP/);
        assert.doesNotMatch(prompt, /Dataverse|ETag/);
      }
    }
    assert.match(repair, /Preserve all connection references/);
    assert.match(designer, /step-by-step instructions/);
    assert.ok(designer.includes(compact));
    assert.doesNotMatch(designer, /OUTPUT CONTRACT|previous patch|FLOW STYLE RULES/);
  }
});

test('auto delivery stays inline up to PROMPT_INLINE_LIMIT and switches to attachment above it', () => {
  const baseline = buildPrompt({ ...makePaddedInput(1), delivery: 'inline' }).text.length;
  const exactPad = 1 + (PROMPT_INLINE_LIMIT - baseline);

  const atLimit = buildPrompt(makePaddedInput(exactPad));
  assert.equal(atLimit.text.length, PROMPT_INLINE_LIMIT);
  assert.equal(atLimit.attachment, null);
  assert.ok(atLimit.text.includes('x'.repeat(exactPad)));

  const overInput = makePaddedInput(exactPad + 1);
  const overLimit = buildPrompt(overInput);
  const expectedName = `FlowSlate-Approval_ Flow-${overInput.hash.slice(0, 8)}.txt`;
  assert.deepEqual(overLimit.attachment, {
    filename: expectedName,
    text: JSON.stringify(overInput.definition, null, 2),
  });
  assert.ok(!overLimit.text.includes('x'.repeat(64)));
  assert.ok(overLimit.text.includes(expectedName));
});

test('inline delivery keeps inline JSON even when total prompt exceeds PROMPT_INLINE_LIMIT', () => {
  const largeInput = makePaddedInput(PROMPT_INLINE_LIMIT);
  const result = buildPrompt({ ...largeInput, delivery: 'inline' });
  assert.equal(result.attachment, null);
  assert.ok(result.text.length > PROMPT_INLINE_LIMIT);
  assert.ok(result.text.includes(JSON.stringify(largeInput.definition)));
});

test('attachment delivery omits inline JSON and formats attachment prompts across all kinds and languages', () => {
  assert.equal(flowFileStem('   <>:"/\\|?*..   '), '_________');
  assert.equal(flowFileStem('   ...   '), 'flow');

  const expectedFilename = `FlowSlate-Approval _ Flow-${input.hash.slice(0, 8)}.txt`;
  const prior = { error: 'InvalidTemplate', previousResponse: 'old answer' };
  const followUps = [
    undefined,
    { kind: 'repair', ...prior },
    { kind: 'upload', provider: 'dataverse', ...prior },
    { kind: 'designer', provider: 'dataverse', ...prior },
  ];
  const languages = [
    ['ja', 'Japanese'],
    ['th', 'Thai'],
    ['en', 'English'],
  ];

  for (const [code, label] of languages) {
    for (const followUp of followUps) {
      const { text: prompt, attachment } = buildPrompt({
        ...input,
        flowName: '  Approval / Flow  ',
        language: code,
        delivery: 'attachment',
        diagnostics: [
          {
            code: 'ACTION_REFERENCE_MISSING',
            subject: 'A',
            path: '/actions/Send',
            message: 'missing A',
          },
        ],
        ...(followUp ? { followUp } : {}),
      });
      assert.deepEqual(attachment, { filename: expectedFilename, text: pretty });
      assert.ok(!prompt.includes(compact));
      assert.ok(!prompt.includes(pretty));
      assert.ok(!prompt.includes('https://example.test'));
      assert.ok(prompt.includes(`"${expectedFilename}"`));
      assert.ok(prompt.includes(`(use ${label} if unclear)`));
      assert.ok(prompt.includes('downloaded automatically when this prompt was copied'));

      if (followUp?.kind === 'designer') {
        assert.ok(
          prompt.includes(
            `CURRENT_EDITED_DEFINITION_JSON\nSee the attached UTF-8 text file "${expectedFilename}".`,
          ),
        );
        assert.doesNotMatch(prompt, /OUTPUT CONTRACT|old answer|FLOW STYLE RULES/);
      } else {
        assert.ok(prompt.includes('Missing-attachment exception:'));
        assert.ok(
          prompt.includes(
            `Once "${expectedFilename}" is attached and readable, return exactly one fenced JSON code block and no prose outside it. Every response must contain:`,
          ),
        );
        assert.ok(
          prompt.includes(`so they describe exactly the attached file "${expectedFilename}".`),
        );
        assert.ok(
          prompt.includes(
            `CURRENT_DEFINITION_JSON\nSee the attached UTF-8 text file "${expectedFilename}" (pretty-printed JSON matching BASE_SHA256 ${input.hash}). Read the complete attached file as CURRENT_DEFINITION_JSON.`,
          ),
        );
      }
    }
  }
});

test('rebase prompt anchors BASE_SHA256 to OURS and supplies both THEIRS and OURS inline or in one attachment', () => {
  const liveTheirs = {
    triggers: { Manual: { type: 'Request', kind: 'Button' } },
    actions: { Remote_Added: { type: 'Compose', inputs: 'from-live-theirs' } },
  };
  const editedOurs = {
    triggers: { Manual: { type: 'Request', kind: 'Button' } },
    actions: { Local_Edited: { type: 'Compose', inputs: 'from-local-ours' } },
  };
  const oursCompact = JSON.stringify(editedOurs);
  const theirsCompact = JSON.stringify(liveTheirs);
  const oursHash = createHash('sha256').update(oursCompact).digest('hex');
  const theirsHash = createHash('sha256').update(theirsCompact).digest('hex');
  assert.notEqual(oursHash, theirsHash);

  const inlineResult = buildPrompt({
    flowName: 'Approval Flow',
    language: 'ja',
    request: '',
    definition: editedOurs,
    hash: oursHash,
    diagnostics: [],
    followUp: { kind: 'rebase', provider: 'dataverse', liveDefinition: liveTheirs },
  });
  assert.equal(inlineResult.attachment, null);
  assert.ok(inlineResult.text.includes(`"baseSha256":"${oursHash}"`));
  assert.ok(inlineResult.text.includes(`BASE_SHA256\n${oursHash}`));
  assert.ok(!inlineResult.text.includes(theirsHash));
  assert.ok(inlineResult.text.includes('REBASE / MERGE RULES'));
  assert.ok(
    inlineResult.text.includes(
      'Produce an RFC 6902 JSON Patch against CURRENT_DEFINITION_JSON (OURS)',
    ),
  );
  assert.ok(!inlineResult.text.includes('ORIGINAL USER REQUEST'));
  const theirsIndex = inlineResult.text.indexOf(
    `LATEST_LIVE_DEFINITION_JSON (THEIRS)\n\`\`\`\`json\n${theirsCompact}\n\`\`\`\``,
  );
  const baseIndex = inlineResult.text.indexOf(`BASE_SHA256\n${oursHash}`);
  const oursIndex = inlineResult.text.indexOf(
    `CURRENT_DEFINITION_JSON\n\`\`\`\`json\n${oursCompact}\n\`\`\`\``,
  );
  assert.ok(theirsIndex > 0);
  assert.ok(baseIndex > theirsIndex);
  assert.ok(oursIndex > baseIndex);

  const withRequest = buildPrompt({
    flowName: 'Approval Flow',
    language: 'en',
    request: 'Keep local notification formatting',
    definition: editedOurs,
    hash: oursHash,
    diagnostics: [],
    delivery: 'attachment',
    followUp: { kind: 'rebase', provider: 'flowrp', liveDefinition: liveTheirs },
  });
  const expectedFilename = `FlowSlate-Approval Flow-${oursHash.slice(0, 8)}.txt`;
  assert.ok(withRequest.attachment);
  assert.equal(withRequest.attachment.filename, expectedFilename);
  assert.deepEqual(JSON.parse(withRequest.attachment.text), {
    latestLiveDefinitionTheirs: liveTheirs,
    currentEditedDefinitionOurs: editedOurs,
  });
  assert.ok(withRequest.text.includes('ORIGINAL USER REQUEST'));
  assert.ok(withRequest.text.includes('Keep local notification formatting'));
  assert.ok(!withRequest.text.includes('from-live-theirs'));
  assert.ok(!withRequest.text.includes('from-local-ours'));
  assert.ok(withRequest.text.includes(`"${expectedFilename}"`));
  assert.ok(withRequest.text.includes('"latestLiveDefinitionTheirs"'));
  assert.ok(withRequest.text.includes('"currentEditedDefinitionOurs"'));
  assert.ok(withRequest.text.includes(`BASE_SHA256\n${oursHash}`));
});

test('rebase repair retains both definitions, merge rules and the failed response', () => {
  const liveDefinition = { triggers: {}, actions: { Live: { type: 'Compose', inputs: 'remote' } } };
  const followUp = { kind: 'rebase', provider: 'dataverse', liveDefinition };
  for (const delivery of ['inline', 'attachment']) {
    const plain = buildPrompt({ ...input, delivery, followUp });
    assert.ok(!plain.text.includes('REPAIR RULES'));
    assert.ok(!plain.text.includes('PREVIOUS_RESPONSE'));
    for (const error of ['PATCH_PATH_INVALID', 'PATCH_BASE_MISMATCH']) {
      const repair = { error, previousResponse: 'Rejected merge patch' };
      const { text, attachment } = buildPrompt({
        ...input,
        delivery,
        followUp: { ...followUp, repair },
      });
      assert.ok(text.includes('REBASE / MERGE RULES'));
      assert.ok(text.includes('REPAIR RULES'));
      assert.ok(text.includes('LATEST_LIVE_DEFINITION_JSON (THEIRS)'));
      assert.ok(text.includes('PREVIOUS ANSWER / LOCAL ERROR\nLOCAL APP ERROR'));
      assert.ok(text.includes(error));
      assert.ok(text.includes('ORIGINAL USER REQUEST'));
      assert.ok(text.includes(input.request));
      assert.ok(text.includes(`BASE_SHA256\n${input.hash}`));
      assert.ok(
        text.endsWith(`PREVIOUS_RESPONSE\n\`\`\`\`text\n${repair.previousResponse}\n\`\`\`\``),
      );
      assert.deepEqual(attachment, plain.attachment);
      if (delivery === 'inline') {
        assert.ok(text.includes(JSON.stringify(liveDefinition)));
        assert.ok(text.includes(compact));
      } else {
        assert.deepEqual(JSON.parse(attachment.text), {
          latestLiveDefinitionTheirs: liveDefinition,
          currentEditedDefinitionOurs: definition,
        });
      }
    }
  }
});

test('scopeLock keeps full JSON inline and in attachment, enforces suffixed local numbering, lists contracts, and leaves unlocked/designer/rebase prompts byte-identical', () => {
  const sampleLock = {
    targets: [
      {
        pointer: '/actions/040_Scope',
        name: '040_Scope\nLine',
        type: 'Scope',
        isContainer: true,
      },
    ],
    referencedOutputs: [
      {
        name: '042_Inner\r\nCalc',
        pointer: '/actions/040_Scope/actions/042_Inner',
        referencedBy: ['050_After\nStep', '060_Send'],
      },
    ],
    sharedVariables: [
      {
        name: 'Total\nCount',
        initializedInside: false,
        referencedOutside: ['001_Init', '070_Report\r\nStep'],
      },
    ],
    uncertainReferences: true,
  };

  for (const emptyLock of [undefined, null, { ...sampleLock, targets: [] }]) {
    assert.deepEqual(buildPrompt({ ...input, scopeLock: emptyLock }), buildPrompt(input));
  }
  const designerFollowUp = {
    kind: 'designer',
    provider: 'dataverse',
    error: 'InvalidTemplate',
    previousResponse: 'old',
  };
  assert.deepEqual(
    buildPrompt({ ...input, followUp: designerFollowUp, scopeLock: sampleLock }),
    buildPrompt({ ...input, followUp: designerFollowUp }),
  );
  const rebaseFollowUp = {
    kind: 'rebase',
    provider: 'dataverse',
    liveDefinition: { triggers: {}, actions: {} },
  };
  assert.deepEqual(
    buildPrompt({ ...input, followUp: rebaseFollowUp, scopeLock: sampleLock }),
    buildPrompt({ ...input, followUp: rebaseFollowUp }),
  );

  const prior = { error: 'PATCH_OUTSIDE_SCOPE', previousResponse: 'old answer' };
  for (const followUp of [
    undefined,
    { kind: 'repair', ...prior },
    { kind: 'upload', provider: 'dataverse', ...prior },
  ]) {
    const inlineLocked = buildPrompt({
      ...input,
      followUp,
      scopeLock: sampleLock,
      diagnostics: [
        { code: 'VARIABLE_UNUSED', subject: 'X', path: '/actions/Send', message: 'unused' },
      ],
    });
    assert.equal(inlineLocked.attachment, null);
    assert.ok(
      inlineLocked.text.includes(`CURRENT_DEFINITION_JSON\n\`\`\`\`\`json\n${compact}\n\`\`\`\`\``),
    );
    assert.doesNotMatch(
      inlineLocked.text,
      /insert, delete, or move any action or control, renumber the whole flow sequentially/,
    );
    assert.ok(
      inlineLocked.text.includes(
        '042a_<Verb>_<Meaning>, 042b_<Verb>_<Meaning> and update dependent references within the locked scope atomically.',
      ),
    );
    assert.ok(inlineLocked.text.includes('TARGET SCOPE LOCK'));
    assert.ok(inlineLocked.text.includes('- /actions/040_Scope (040_Scope Line, type: Scope)'));
    assert.ok(inlineLocked.text.includes('SCOPE LOCK RULES'));
    assert.ok(
      inlineLocked.text.includes(
        '- Action "042_Inner Calc" (/actions/040_Scope/actions/042_Inner) referenced outside by: 050_After Step, 060_Send',
      ),
    );
    assert.ok(
      inlineLocked.text.includes(
        '- Variable "Total Count" shared across the lock boundary (outside: 001_Init, 070_Report Step)',
      ),
    );
    assert.ok(
      inlineLocked.text.includes(
        '- Dynamic expression or variable references exist outside the locked scope; preserve existing inner action and variable names conservatively.',
      ),
    );
    const lockIndex = inlineLocked.text.indexOf('TARGET SCOPE LOCK');
    const analysisIndex = inlineLocked.text.indexOf('LOCAL_STATIC_ANALYSIS');
    const baseIndex = inlineLocked.text.indexOf(`BASE_SHA256\n${input.hash}`);
    assert.ok(lockIndex > 0 && lockIndex < analysisIndex && analysisIndex < baseIndex);
  }

  const isolatedAttachment = buildPrompt({
    ...input,
    delivery: 'attachment',
    scopeLock: {
      targets: [{ pointer: '/actions/Send', name: 'Send', type: 'Compose', isContainer: false }],
      referencedOutputs: [],
      sharedVariables: [],
      uncertainReferences: false,
    },
  });
  assert.equal(isolatedAttachment.attachment?.text, pretty);
  assert.ok(
    isolatedAttachment.text.includes(
      '- No static outer references to inner action outputs or variables were detected; still keep the locked root key(s) and all paths outside the locked scope unchanged.',
    ),
  );
});

test('extractDonorActions strips all parameter strings across nested containers and excludes non-OpenApiConnection steps', () => {
  const parametersWithProto = JSON.parse(
    JSON.stringify({
      dataset: 'https://contoso.sharepoint.com/sites/Secret',
      table: '11111111-2222-3333-4444-555555555555',
      empty: '',
      expr: "@outputs('001_Seed')?['id']",
      count: 25,
      enabled: true,
      nothing: null,
      items: ['literal', 0, false, null, { nestedExpr: '@utcNow()', flag: true }],
    }),
  );
  Object.defineProperty(parametersWithProto, '__proto__', {
    value: 'secret-proto-value',
    enumerable: true,
    configurable: true,
    writable: true,
  });

  const donorFlow = {
    $schema:
      'https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#',
    contentVersion: '1.0.0.0',
    triggers: {
      When_item_is_created: {
        type: 'OpenApiConnectionWebhook',
        inputs: {
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_sharepointonline',
            operationId: 'GetOnNewItems',
            connectionName: 'shared_sp_trigger',
          },
          parameters: { dataset: 'https://contoso.sharepoint.com/sites/Trigger' },
        },
      },
    },
    actions: {
      '001_Compose': { type: 'Compose', inputs: 'ignore' },
      '002_Legacy': {
        type: 'ApiConnection',
        inputs: {
          host: {
            api: { id: '/providers/Microsoft.PowerApps/apis/shared_office365' },
            connection: { name: '@parameters("$connections")["shared_office365"]["connectionId"]' },
          },
          method: 'post',
          path: '/v2/Mail',
        },
      },
      '003_ConnectionInstancePath': {
        type: 'OpenApiConnection',
        inputs: {
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_teams/connections/SECRET_INSTANCE',
            operationId: 'PostMessageToConversation',
            connectionName: 'shared_teams_1',
          },
        },
      },
      '004_BadOperationSlug': {
        type: 'OpenApiConnection',
        inputs: {
          host: {
            apiId: '/providers/Microsoft.PowerApps/apis/shared_teams',
            operationId: 'Post/SECRET_INSTANCE',
            connectionName: 'shared_teams_1',
          },
        },
      },
      '010_Scope': {
        type: 'Scope',
        actions: {
          '011_CreateItem': {
            type: 'OpenApiConnection',
            description: 'secret note',
            runAfter: { '001_Compose': ['Succeeded'] },
            metadata: { operationMetadataId: 'secret-meta-guid' },
            runtimeConfiguration: { paginationPolicy: { minimumItemCount: 100 } },
            trackedProperties: { secret: 'tracked' },
            limit: { count: 10, timeout: 'PT1H' },
            inputs: {
              host: {
                apiId:
                  ' /subscriptions/12345678-1234-1234-1234-123456789abc/providers/Microsoft.PowerApps/apis/shared_sharepointonline/ ',
                operationId: ' PostItem ',
                connectionName: 'shared_sharepointonline_secret',
              },
              parameters: parametersWithProto,
              authentication: "@parameters('$authentication')",
            },
          },
          '012_If': {
            type: 'If',
            expression: { equals: [1, 1] },
            actions: {
              '013_Foreach': {
                type: 'Foreach',
                foreach: '@triggerBody()',
                actions: {
                  '014_NoParams': {
                    type: 'OpenApiConnection',
                    inputs: {
                      host: {
                        apiId: '/providers/Microsoft.PowerApps/apis/shared_approvals',
                        operationId: 'GetApproval',
                        connectionName: 'shared_approvals_1',
                      },
                    },
                  },
                },
              },
            },
            else: {
              actions: {
                '015_Until': {
                  type: 'Until',
                  expression: '@equals(1, 1)',
                  limit: { count: 1, timeout: 'PT5M' },
                  actions: {
                    '016_Switch': {
                      type: 'Switch',
                      expression: '@triggerOutputs()',
                      cases: {
                        Case_A: {
                          case: 'A',
                          actions: {
                            '017_TeamsCase': {
                              type: 'OpenApiConnection',
                              inputs: {
                                host: {
                                  apiId: '/providers/Microsoft.PowerApps/apis/shared_teams',
                                  operationId: 'PostMessageToConversation',
                                  connectionName: 'shared_teams_1',
                                },
                                parameters: { poster: 'Flow bot', 'body/messageBody': 'hi' },
                              },
                            },
                          },
                        },
                      },
                      default: {
                        actions: {
                          '018_OfficeDefault': {
                            type: 'OpenApiConnection',
                            inputs: {
                              host: {
                                apiId: '/providers/Microsoft.PowerApps/apis/shared_office365',
                                operationId: 'SendEmailV2',
                                connectionName: 'shared_office365_1',
                              },
                              parameters: { 'emailMessage/To': 'user@contoso.com' },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };

  const candidates = extractDonorActions(donorFlow);
  assert.equal(candidates.length, 4);

  const [first, second, third, fourth] = candidates;
  assert.equal(first.id, '/actions/010_Scope/actions/011_CreateItem');
  assert.equal(first.actionName, '011_CreateItem');
  assert.equal(first.connector, 'shared_sharepointonline');
  assert.equal(first.apiId, '/providers/Microsoft.PowerApps/apis/shared_sharepointonline');
  assert.equal(first.operationId, 'PostItem');
  assert.deepEqual(Object.keys(first).sort(), [
    'actionName',
    'apiId',
    'connector',
    'id',
    'operationId',
    'parameters',
  ]);
  assert.equal(Object.getPrototypeOf(first.parameters), Object.prototype);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.hasOwn(first.parameters, '__proto__'), true);
  assert.equal(first.parameters.dataset, '__DONOR_1__');
  assert.equal(first.parameters.table, '__DONOR_2__');
  assert.equal(first.parameters.empty, '__DONOR_3__');
  assert.equal(first.parameters.expr, '__DONOR_4__');
  assert.equal(first.parameters.count, 25);
  assert.equal(first.parameters.enabled, true);
  assert.equal(first.parameters.nothing, null);
  assert.deepEqual(first.parameters.items, [
    '__DONOR_5__',
    0,
    false,
    null,
    { nestedExpr: '__DONOR_6__', flag: true },
  ]);
  assert.equal(
    Object.getOwnPropertyDescriptor(first.parameters, '__proto__')?.value,
    '__DONOR_7__',
  );
  assert.ok(!JSON.stringify(candidates).includes('contoso'));
  assert.ok(!JSON.stringify(candidates).includes('11111111'));
  assert.ok(!JSON.stringify(candidates).includes('12345678'));
  assert.ok(!JSON.stringify(candidates).includes('SECRET_INSTANCE'));
  assert.ok(!JSON.stringify(candidates).includes('secret'));

  assert.deepEqual(second, {
    id: '/actions/010_Scope/actions/012_If/actions/013_Foreach/actions/014_NoParams',
    actionName: '014_NoParams',
    connector: 'shared_approvals',
    apiId: '/providers/Microsoft.PowerApps/apis/shared_approvals',
    operationId: 'GetApproval',
  });
  assert.equal(Object.hasOwn(second, 'parameters'), false);

  assert.deepEqual(third, {
    id: '/actions/010_Scope/actions/012_If/else/actions/015_Until/actions/016_Switch/cases/Case_A/actions/017_TeamsCase',
    actionName: '017_TeamsCase',
    connector: 'shared_teams',
    apiId: '/providers/Microsoft.PowerApps/apis/shared_teams',
    operationId: 'PostMessageToConversation',
    parameters: { poster: '__DONOR_1__', 'body/messageBody': '__DONOR_2__' },
  });

  assert.deepEqual(fourth, {
    id: '/actions/010_Scope/actions/012_If/else/actions/015_Until/actions/016_Switch/default/actions/018_OfficeDefault',
    actionName: '018_OfficeDefault',
    connector: 'shared_office365',
    apiId: '/providers/Microsoft.PowerApps/apis/shared_office365',
    operationId: 'SendEmailV2',
    parameters: { 'emailMessage/To': '__DONOR_1__' },
  });
});

test('summarizeConnectionReferences and resolveDonorAttachments resolve Dataverse, Flow RP, and in-definition bindings without leaking instance IDs', () => {
  assert.equal(connectorFromApiId(null), null);
  assert.equal(connectorFromApiId('   ///  '), null);
  assert.equal(
    connectorFromApiId(
      '/providers/Microsoft.PowerApps/apis/shared_teams/connections/SECRET_INSTANCE',
    ),
    null,
  );
  assert.equal(connectorFromApiId('/SECRET_INSTANCE/apis/shared_teams'), null);
  assert.equal(connectorFromApiId('shared_teams'), null);
  assert.equal(
    connectorFromApiId(
      ' /subscriptions/12345678-1234-1234-1234-123456789abc/providers/Microsoft.PowerApps/apis/shared_teams/ ',
    ),
    'shared_teams',
  );
  assert.equal(
    connectorFromApiId('/providers/Microsoft.PowerApps/managedApis/shared_sharepointonline'),
    'shared_sharepointonline',
  );
  assert.equal(
    connectorFromApiId('/providers/Microsoft.Web/locations/japaneast/apis/shared_office365'),
    'shared_office365',
  );
  assert.equal(
    connectorFromApiId('/providers/Microsoft.Web/locations/westus-2/managedApis/shared_teams-v2.1'),
    'shared_teams-v2.1',
  );
  assert.equal(connectorFromApiId('/apis/shared_teams'), 'shared_teams');

  const targetDefinition = {
    $schema: 'test',
    contentVersion: '1.0.0.0',
    triggers: {
      When_new: {
        type: 'OpenApiConnectionWebhook',
        inputs: {
          host: {
            connectionName: 'shared_sp_in_def',
            apiId: '/providers/Microsoft.PowerApps/apis/shared_sharepointonline',
          },
        },
      },
    },
    actions: {
      '010_Scope': {
        type: 'Scope',
        actions: {
          '011_Mail': {
            type: 'OpenApiConnection',
            inputs: {
              host: {
                connectionName: 'shared_mail_fallback',
                apiId: '/providers/Microsoft.PowerApps/apis/shared_office365',
              },
            },
          },
        },
      },
    },
  };

  const rawReferences = {
    shared_dv_name: {
      runtimeSource: 'embedded',
      connection: { connectionReferenceLogicalName: 'cr_dv_1' },
      api: { name: 'shared_commondataserviceforapps' },
    },
    shared_dv_id: {
      api: { id: '/providers/Microsoft.PowerApps/apis/shared_sharepointonline' },
    },
    shared_flowrp_primary: {
      connectionName: 'shared-teams-concrete-secret-instance-9999',
      id: '/providers/Microsoft.PowerApps/apis/shared_teams',
    },
    shared_flowrp_secondary: {
      connectionName: 'shared-teams-concrete-secret-instance-8888',
      id: '/providers/Microsoft.PowerApps/apis/shared_teams',
    },
    shared_flowrp_secret_only: {
      connectionName: 'shared-secret-concrete-id-must-never-leak',
    },
    shared_connection_path_leak: {
      api: {
        name: '/providers/Microsoft.PowerApps/apis/shared_teams/connections/SECRET_INSTANCE',
        id: '/providers/Microsoft.PowerApps/apis/shared_teams/connections/SECRET_INSTANCE',
      },
      id: '/providers/Microsoft.PowerApps/apis/shared_teams/connections/SECRET_INSTANCE',
    },
    shared_mail_fallback: {
      connectionName: 'shared-office365-concrete-secret-instance',
    },
  };

  const refs = summarizeConnectionReferences(rawReferences, targetDefinition);
  assert.deepEqual(refs, [
    { connectionName: 'shared_dv_name', connector: 'shared_commondataserviceforapps' },
    { connectionName: 'shared_dv_id', connector: 'shared_sharepointonline' },
    { connectionName: 'shared_flowrp_primary', connector: 'shared_teams' },
    { connectionName: 'shared_flowrp_secondary', connector: 'shared_teams' },
    { connectionName: 'shared_mail_fallback', connector: 'shared_office365' },
  ]);
  assert.ok(!JSON.stringify(refs).includes('concrete'));
  assert.deepEqual(summarizeConnectionReferences(null, targetDefinition), []);
  assert.deepEqual(summarizeConnectionReferences(undefined, targetDefinition), [
    { connectionName: 'shared_sp_in_def', connector: 'shared_sharepointonline' },
    { connectionName: 'shared_mail_fallback', connector: 'shared_office365' },
  ]);

  const missingDonor = {
    key: 'd1',
    sourceLabel: 'Donor A',
    actionName: '010_Approve',
    connector: 'shared_approvals',
    apiId: '/providers/Microsoft.PowerApps/apis/shared_approvals',
    operationId: 'StartAndWaitForAnApproval',
  };
  const singleDonor = {
    key: 'd2',
    sourceLabel: 'Donor B',
    actionName: '020_GetItems',
    connector: 'SHARED_SHAREPOINTONLINE',
    apiId: '/providers/Microsoft.PowerApps/apis/shared_sharepointonline',
    operationId: 'GetItems',
  };
  const multiDonor = {
    key: 'd3',
    sourceLabel: 'Donor C',
    actionName: '030_PostTeams',
    connector: 'shared_teams',
    apiId: '/providers/Microsoft.PowerApps/apis/shared_teams',
    operationId: 'PostMessageToConversation',
  };

  assert.equal(MAX_DONOR_ACTIONS, 2);
  const firstPass = resolveDonorAttachments([missingDonor, singleDonor, multiDonor], refs);
  assert.equal(firstPass.length, 2);
  assert.deepEqual(firstPass[0], { ...missingDonor, status: 'missing', options: [] });
  assert.deepEqual(firstPass[1], {
    ...singleDonor,
    status: 'ready',
    connectionName: 'shared_dv_id',
    options: [{ connectionName: 'shared_dv_id', connector: 'shared_sharepointonline' }],
  });

  const ambiguousPass = resolveDonorAttachments([multiDonor], refs);
  assert.deepEqual(ambiguousPass, [
    {
      ...multiDonor,
      status: 'choose',
      options: [
        { connectionName: 'shared_flowrp_primary', connector: 'shared_teams' },
        { connectionName: 'shared_flowrp_secondary', connector: 'shared_teams' },
      ],
    },
  ]);

  const selectedPass = resolveDonorAttachments(
    [{ ...multiDonor, selectedConnectionName: 'shared_flowrp_secondary' }],
    refs,
  );
  assert.deepEqual(selectedPass, [
    {
      ...multiDonor,
      selectedConnectionName: 'shared_flowrp_secondary',
      status: 'ready',
      connectionName: 'shared_flowrp_secondary',
      options: [
        { connectionName: 'shared_flowrp_primary', connector: 'shared_teams' },
        { connectionName: 'shared_flowrp_secondary', connector: 'shared_teams' },
      ],
    },
  ]);
});

test('buildPrompt leaves inactive/designer/rebase prompts byte-identical and renders contiguous __DONOR_N__ skeletons inline and with attachments', () => {
  const sampleDonors = [
    {
      apiId: '/providers/Microsoft.PowerApps/apis/shared_sharepointonline',
      operationId: 'GetItems',
      connectionName: 'shared_sharepointonline_target',
      parameters: {
        dataset: 'https://raw-url-should-never-appear.example',
        $top: 50,
        $filter: "Status eq 'Open'",
      },
    },
    {
      apiId: '/providers/Microsoft.PowerApps/apis/shared_teams',
      operationId: 'PostMessageToConversation',
      connectionName: 'shared_teams_target',
      parameters: {
        poster: 'Flow bot',
        'messageBody/content': '@outputs("010_Get")',
        notify: true,
      },
    },
  ];

  for (const inactive of [
    undefined,
    null,
    [],
    [
      {
        apiId: '/providers/Microsoft.PowerApps/apis/shared_teams/connections/SECRET_INSTANCE',
        operationId: 'PostMessageToConversation',
        connectionName: 'shared_teams_target',
      },
      {
        apiId: '/providers/Microsoft.PowerApps/apis/shared_teams',
        operationId: 'Post/SECRET_OPERATION',
        connectionName: 'shared_teams_target',
      },
    ],
  ]) {
    assert.deepEqual(buildPrompt({ ...input, donorActions: inactive }), buildPrompt(input));
  }
  const designerFollowUp = {
    kind: 'designer',
    provider: 'dataverse',
    error: 'InvalidTemplate',
    previousResponse: 'old',
  };
  assert.deepEqual(
    buildPrompt({ ...input, followUp: designerFollowUp, donorActions: sampleDonors }),
    buildPrompt({ ...input, followUp: designerFollowUp }),
  );
  const rebaseFollowUp = {
    kind: 'rebase',
    provider: 'dataverse',
    liveDefinition: { triggers: {}, actions: {} },
  };
  assert.deepEqual(
    buildPrompt({ ...input, followUp: rebaseFollowUp, donorActions: sampleDonors }),
    buildPrompt({ ...input, followUp: rebaseFollowUp }),
  );

  const sampleLock = {
    targets: [{ pointer: '/actions/Send', name: 'Send', type: 'Compose', isContainer: false }],
    referencedOutputs: [],
    sharedVariables: [],
    uncertainReferences: false,
  };

  for (const delivery of ['inline', 'attachment']) {
    const built = buildPrompt({
      ...input,
      delivery,
      scopeLock: sampleLock,
      donorActions: sampleDonors,
      diagnostics: [
        { code: 'VARIABLE_UNUSED', subject: 'V', path: '/actions/Send', message: 'unused' },
      ],
    });
    if (delivery === 'inline') assert.equal(built.attachment, null);
    else assert.deepEqual(built.attachment?.text, pretty);

    assert.ok(!built.text.includes('raw-url-should-never-appear'));
    assert.ok(!built.text.includes("Status eq 'Open'"));
    assert.ok(!built.text.includes('Flow bot'));
    assert.ok(built.text.includes('REFERENCE_ACTION_SHAPES'));
    assert.ok(built.text.includes('REFERENCE SHAPE RULES'));
    assert.ok(built.text.includes('"__DONOR_1__"'));
    assert.ok(built.text.includes('"__DONOR_2__"'));
    assert.ok(built.text.includes('"__DONOR_3__"'));
    assert.ok(built.text.includes('"__DONOR_4__"'));
    assert.ok(!built.text.includes('"__DONOR_5__"'));
    assert.ok(built.text.includes('"$top": 50'));
    assert.ok(built.text.includes('"notify": true'));
    assert.ok(built.text.includes('"connectionName": "shared_sharepointonline_target"'));
    assert.ok(built.text.includes('"connectionName": "shared_teams_target"'));
    assert.match(built.text, /@parameters\('\$authentication'\)/);
    assert.match(built.text, /NEEDS_INFORMATION:/);

    const lockIndex = built.text.indexOf('TARGET SCOPE LOCK');
    const donorIndex = built.text.indexOf('REFERENCE_ACTION_SHAPES');
    const analysisIndex = built.text.indexOf('LOCAL_STATIC_ANALYSIS');
    const baseIndex = built.text.indexOf(`BASE_SHA256\n${input.hash}`);
    assert.ok(
      lockIndex > 0 &&
        lockIndex < donorIndex &&
        donorIndex < analysisIndex &&
        analysisIndex < baseIndex,
    );
  }
});
