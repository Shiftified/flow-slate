import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { MAX_PATCH_OPERATIONS } from '../../.cache/node/core/patch.js';
import { buildPrompt, flowFileStem, PROMPT_INLINE_LIMIT } from '../../.cache/node/core/prompt.js';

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
