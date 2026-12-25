import { type ScopeLockContract, walkExecutableActions } from './analysis.js';
import { type FlowDefinition, isRecord } from './definition.js';
import { fence, MAX_PATCH_OPERATIONS } from './patch.js';

export const PROMPT_INLINE_LIMIT = 16_000;
export const MAX_DONOR_ACTIONS = 2;
export const PROMPT_DELIVERY_MODES = ['auto', 'inline', 'attachment'] as const;
export type PromptDeliveryMode = (typeof PROMPT_DELIVERY_MODES)[number];
export type PromptAttachment = { filename: string; text: string };
export type BuiltPrompt = { text: string; attachment: PromptAttachment | null };

export type FlowConnectionReference = { connectionName: string; connector: string };
export type DonorActionCandidate = {
  id: string;
  actionName: string;
  connector: string;
  apiId: string;
  operationId: string;
  parameters?: Record<string, unknown>;
};
export type DonorActionTemplate = {
  apiId: string;
  operationId: string;
  connectionName: string;
  parameters?: Record<string, unknown>;
};
export type AttachedDonor = {
  key: string;
  sourceLabel: string;
  actionName: string;
  connector: string;
  apiId: string;
  operationId: string;
  parameters?: Record<string, unknown>;
  selectedConnectionName?: string;
};
export type ResolvedDonorAttachment = AttachedDonor &
  (
    | { status: 'missing'; options: readonly [] }
    | { status: 'choose'; options: readonly FlowConnectionReference[] }
    | { status: 'ready'; connectionName: string; options: readonly FlowConnectionReference[] }
  );

export type PromptFollowUp =
  | { kind: 'repair'; error: string; previousResponse: string }
  | {
      kind: 'upload' | 'designer';
      provider: 'dataverse' | 'flowrp';
      error: string;
      previousResponse?: string;
    }
  | {
      kind: 'rebase';
      provider: 'dataverse' | 'flowrp';
      liveDefinition: object;
      repair?: { error: string; previousResponse: string };
    };

export type PromptInput = {
  flowName: string;
  language: string;
  request: string;
  definition: object;
  hash: string;
  diagnostics: readonly { code: string; subject: string; path: string; message: string }[];
  followUp?: PromptFollowUp;
  delivery?: PromptDeliveryMode;
  scopeLock?: ScopeLockContract | null;
  donorActions?: readonly DonorActionTemplate[] | null;
};

const OPEN_API_STEP_TYPE = /^OpenApiConnection(?:Webhook|Notification)?$/;
const CONNECTOR_SLUG = /^[\w.-]+$/;
const API_RESOURCE_PATH =
  /^(?:\/subscriptions\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?(\/providers\/Microsoft\.(?:PowerApps|Web)(?:\/locations\/[\w-]+)?\/(?:managed)?apis\/([\w.-]+)|\/apis\/([\w.-]+))\/?$/i;

function connectorSlug(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return CONNECTOR_SLUG.test(trimmed) ? trimmed : null;
}

function normalizeConnectorApiId(apiId: unknown): { apiId: string; connector: string } | null {
  if (typeof apiId !== 'string') return null;
  const match = API_RESOURCE_PATH.exec(apiId.trim());
  const normalizedApiId = match?.[1];
  const connector = match?.[2] ?? match?.[3];
  return normalizedApiId && connector ? { apiId: normalizedApiId, connector } : null;
}

export function connectorFromApiId(apiId: unknown): string | null {
  return normalizeConnectorApiId(apiId)?.connector ?? null;
}

export function summarizeConnectionReferences(
  rawReferences: unknown,
  definition?: FlowDefinition,
): FlowConnectionReference[] {
  const inDef = new Map<string, string>();
  const collectStep = (step: unknown) => {
    if (!isRecord(step) || typeof step.type !== 'string' || !OPEN_API_STEP_TYPE.test(step.type))
      return;
    if (!isRecord(step.inputs) || !isRecord(step.inputs.host)) return;
    const rawName = step.inputs.host.connectionName;
    const connectionName = typeof rawName === 'string' ? rawName.trim() : '';
    const connector = connectorFromApiId(step.inputs.host.apiId);
    if (connectionName && connector && !inDef.has(connectionName))
      inDef.set(connectionName, connector);
  };
  if (definition) {
    if (isRecord(definition.triggers)) {
      for (const trigger of Object.values(definition.triggers)) collectStep(trigger);
    }
    walkExecutableActions(definition.actions, ({ value }) => collectStep(value));
  }
  if (rawReferences !== undefined) {
    if (!isRecord(rawReferences)) return [];
    const references: FlowConnectionReference[] = [];
    const seen = new Set<string>();
    for (const [rawKey, entry] of Object.entries(rawReferences)) {
      const connectionName = rawKey.trim();
      if (!connectionName || seen.has(connectionName)) continue;
      const apiConnector =
        isRecord(entry) && isRecord(entry.api)
          ? (connectorSlug(entry.api.name) ?? connectorFromApiId(entry.api.id))
          : null;
      const connector =
        apiConnector ??
        (isRecord(entry) ? connectorFromApiId(entry.id) : null) ??
        inDef.get(connectionName) ??
        null;
      if (!connector) continue;
      seen.add(connectionName);
      references.push({ connectionName, connector });
    }
    return references;
  }
  return [...inDef.entries()].map(([connectionName, connector]) => ({ connectionName, connector }));
}

function sanitizeDonorRecord(
  record: Record<string, unknown>,
  nextToken: () => string,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    Object.defineProperty(sanitized, key, {
      value: sanitizeDonorValue(value, nextToken),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return sanitized;
}

function sanitizeDonorValue(value: unknown, nextToken: () => string): unknown {
  if (typeof value === 'string') return nextToken();
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value === null) return null;
  if (Array.isArray(value))
    return value.map((item) => (item === undefined ? null : sanitizeDonorValue(item, nextToken)));
  if (isRecord(value)) return sanitizeDonorRecord(value, nextToken);
  return null;
}

export function extractDonorActions(definition: FlowDefinition): DonorActionCandidate[] {
  const candidates: DonorActionCandidate[] = [];
  walkExecutableActions(definition.actions, (entry) => {
    if (entry.type !== 'OpenApiConnection') return;
    if (!isRecord(entry.value.inputs) || !isRecord(entry.value.inputs.host)) return;
    const { host, parameters } = entry.value.inputs;
    const normalized = normalizeConnectorApiId(host.apiId);
    const operationId = connectorSlug(host.operationId);
    if (!normalized || !operationId) return;
    let count = 0;
    const nextToken = () => `__DONOR_${++count}__`;
    candidates.push({
      id: entry.pointer,
      actionName: entry.name,
      connector: normalized.connector,
      apiId: normalized.apiId,
      operationId,
      ...(isRecord(parameters) ? { parameters: sanitizeDonorRecord(parameters, nextToken) } : {}),
    });
  });
  return candidates;
}

export function resolveDonorAttachments(
  attached: readonly AttachedDonor[],
  references: readonly FlowConnectionReference[],
): ResolvedDonorAttachment[] {
  const uniqueReferences: FlowConnectionReference[] = [];
  const seen = new Set<string>();
  for (const ref of references) {
    const connectionName = ref.connectionName.trim();
    const connector = ref.connector.trim();
    if (!connectionName || !connector || seen.has(connectionName)) continue;
    seen.add(connectionName);
    uniqueReferences.push({ connectionName, connector });
  }
  return attached.slice(0, MAX_DONOR_ACTIONS).map((donor) => {
    const targetConnector = donor.connector.toLowerCase();
    const matches = uniqueReferences.filter(
      (ref) => ref.connector.toLowerCase() === targetConnector,
    );
    const [only] = matches;
    if (matches.length === 0) return { ...donor, status: 'missing', options: [] as const };
    if (matches.length === 1 && only)
      return { ...donor, status: 'ready', connectionName: only.connectionName, options: matches };
    const selected = matches.find((ref) => ref.connectionName === donor.selectedConnectionName);
    if (selected)
      return {
        ...donor,
        status: 'ready',
        connectionName: selected.connectionName,
        options: matches,
      };
    return { ...donor, status: 'choose', options: matches };
  });
}

export function flowFileStem(flowName: string): string {
  return (
    Array.from(flowName.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').trim())
      .slice(0, 60)
      .join('')
      .replace(/[. ]+$/, '') || 'flow'
  );
}

function patchRules(
  hash: string,
  language: string,
  attachmentFilename?: string,
  isRebase = false,
  hasScopeLock = false,
) {
  const contractLead = attachmentFilename
    ? `Missing-attachment exception: if the file "${attachmentFilename}" is not attached or its JSON contents cannot be read, do NOT output a JSON code block. Reply only in plain text in the user's language (use ${language} if unclear), telling them that "${attachmentFilename}" was downloaded automatically when this prompt was copied and asking them to attach that file and send the message again.\nOnce "${attachmentFilename}" is attached and readable, return exactly one fenced JSON code block and no prose outside it. Every response must contain:`
    : 'Return exactly one fenced JSON code block and no prose outside it. Every response must contain:';
  const sourceBehavior = attachmentFilename
    ? isRebase
      ? `- Both definitions are supplied in the attached UTF-8 JSON file "${attachmentFilename}" as {"latestLiveDefinitionTheirs": ..., "currentEditedDefinitionOurs": ...}. It was parsed and formatted by the local app immediately before this prompt was copied.\n- Treat "latestLiveDefinitionTheirs" as LATEST_LIVE_DEFINITION_JSON (THEIRS) and "currentEditedDefinitionOurs" as CURRENT_DEFINITION_JSON (OURS, the JSON Patch root matching BASE_SHA256 ${hash}). Never guess either structure if the file is missing or unreadable; follow the OUTPUT CONTRACT missing-attachment exception instead.`
      : `- CURRENT_DEFINITION_JSON is supplied in the attached UTF-8 text file "${attachmentFilename}". It was parsed and formatted by the local app immediately before this prompt was copied, so it is valid JSON.\n- Treat the attached file "${attachmentFilename}" as the sole authoritative source for CURRENT_DEFINITION_JSON. Never guess the flow structure if the file is missing or unreadable; follow the OUTPUT CONTRACT missing-attachment exception instead.`
    : "- CURRENT_DEFINITION_JSON was parsed successfully by the local app immediately before this prompt was copied. It is valid JSON.\n- The chat UI's Markdown rendering may visually turn HTML, URLs, or anchor strings inside the JSON into links or duplicated/malformed-looking HTML. That is a chat-rendering artifact, not source corruption. Ignore it. Never return NEEDS_INFORMATION or an empty patch merely because HTML/link text looks broken in the chat UI. Treat the source code block as authoritative.";
  return `OUTPUT CONTRACT
${contractLead}
{"baseSha256":"${hash}","summary":"Short plain-text summary","messageMarkdown":"Human-facing Markdown answer","patch":[{"op":"add|remove|replace","path":"/JSON/Pointer/path","value":"value when required"}]}

- Write summary and messageMarkdown in ${language}. Return baseSha256 unchanged and use the literal NEEDS_INFORMATION: prefix in every language when asking a question.
- "summary" is a short plain-text audit summary. Keep it concise and meaningful without Markdown structure; it is the fallback text if the human message cannot be shown.
- "messageMarkdown" is your human-facing answer to the user, written in concise Markdown. Explain what the patch changes and any notable consequence or caveat. Use short paragraphs and bullets; inline code is appropriate for action and variable names. Do not use HTML, images, or tables.
- Describe the changes represented by the patch. Do not claim that the local app applied, saved, uploaded, executed, or validated anything; the local app reports the application result itself.
- Always include "patch". Use [] when no change is needed, and explain in "messageMarkdown" why no change was necessary.
- If required information is missing, keep "patch" empty and begin "messageMarkdown" with NEEDS_INFORMATION: followed by the question.

IMPORTANT BEHAVIOR
${sourceBehavior}
- User requests may be short or ambiguous. Make a strong best-effort interpretation from the whole definition and apply normal Power Automate naming and structure best practices. Do not refuse just because exact action names, variable names, or every target were not specified.
- Example: "Please change the action name and variable name appropriately." means inspect the definition, choose clear consistent English names, rename the relevant actions/variables, and update every dependent reference consistently.
- Use NEEDS_INFORMATION only when a required external fact is truly absent, or when different reasonable interpretations would materially change business behavior, security, connections, or target resources.

FLOW STYLE RULES
Apply these conventions whenever the request creates or changes actions, controls, or flow structure.

Structure
- Group meaningful processing blocks with Scope to keep the flow readable.
- Use Try/Catch Scopes for error handling and surface every unhandled error explicitly.
- End unrecovered failures with Terminate: Failed.
- Keep the main happy path shallow by handling invalid, irrelevant, or completed cases early.

Nesting
- Limit nesting to 4 levels. Count each Scope, Condition, Switch, loop, and other container as one level.
- When depth would exceed 4, flatten the logic with guard conditions, early termination, trigger conditions, pre-filtering, or Child Flows.
- Prefer filtering data before loops to reduce branching inside loops.

Parallel Execution
- Prefer parallel branches for variable initialization because they improve Designer readability.
- Also use parallel execution for clearly independent actions when it materially improves readability or execution time.
- Keep shared-state mutations sequential.

Conditions
- Evaluate non-trivial conditions immediately beforehand with Compose, producing a clear Boolean value.
- Let Condition consume that Boolean result with minimal embedded logic.
- Use Compose for intermediate calculations and values that remain immutable.

Naming
- Number every action and control with one flow-wide, three-digit sequential number using the format NNN_<VerbOrControl>_<Meaning>.
- Assign numbers in logical top-to-bottom Designer reading order, continuing the same sequence through nested branches; nesting depth is represented by the flow structure itself.
- Include Scope, Condition, Switch, loops, Compose, Terminate, and all other actions in the same sequence.
- Example: 010_Scope_ProcessUsers, 011_Calc_HasUsers, 012_If_HasUsers, 013_Filter_TargetUsers, 014_ForEach_TargetUser, 015_Calc_NeedsUpdate, 016_If_NeedsUpdate, 017_Update_User, 018_Calc_Summary.
${
  hasScopeLock
    ? '- Because TARGET SCOPE LOCK is active below, do NOT renumber actions outside the locked scope. Keep all outer sequence numbers unchanged, and when inserting child actions inside a locked container, use local suffixed sequence identifiers such as 042a_<Verb>_<Meaning>, 042b_<Verb>_<Meaning> and update dependent references within the locked scope atomically.'
    : '- If you insert, delete, or move any action or control, renumber the whole flow sequentially and update every affected expression, action reference, and runAfter dependency atomically (see PATCH RULES 5 and 6).'
}
- If you rename an action or control without inserting, deleting, or moving anything, preserve its existing sequence number, change only the verb/meaning portion of its name, and update every affected expression, action reference, and runAfter dependency atomically (see PATCH RULES 5 and 6).
- If you do not insert, delete, move, or rename any action or control, preserve the existing names and sequence numbers and honor PATCH RULES 3.

PATCH RULES
1. The patch root is CURRENT_DEFINITION_JSON. Use only RFC 6902 add, remove, and replace operations.
2. Escape JSON Pointer tokens correctly: ~ becomes ~0 and / becomes ~1.
3. Keep unrelated values and unknown fields unchanged. Never return the complete definition.
4. You may create or rename action and variable identifiers when the request requires or reasonably implies it; follow the FLOW STYLE RULES naming and numbering conventions when you do. Do not invent external facts such as connector IDs, connection names, operation IDs, site IDs, list IDs, schemas, data types, environment IDs, tenant-specific values, or business rules.
5. When renaming an action key, preserve its action body and update every reference to the old action name, including runAfter and expressions in all relevant nested scopes. With add/remove/replace only, add the new key, update references, then remove the old key.
6. When renaming a variable, update its declaration/name and every variables('...'), set/increment/append reference or other expression that uses it.
7. Do not change $schema, contentVersion, parameters.$connections, triggers, recurrence, concurrency, or connector bindings unless the user request explicitly requires it. For connector actions, never infer or invent parameters from the underlying REST/API surface; add or change connector parameters only when they are verified as supported by that action's exact operationId definition. If support cannot be verified, preserve the existing valid connector parameters and prefer behavior/saveability over speculative optimization.
8. Every runAfter and expression action reference must point to an existing action in the correct scope. Avoid dependency cycles. Preserve valid Power Automate Workflow Definition Language syntax and existing value types.
9. Before answering, mentally verify that the patch can be applied in order to the supplied definition and that renamed references remain consistent.
10. If you are unsure about Power Automate definition JSON syntax, action/property structure, or Workflow Definition Language details, consult https://context7.com/microsoftdocs/power-automate-docs before guessing. Use it as a reference, not as permission to invent tenant-specific IDs, schemas, connections, or business rules.
11. Put the short plain-text audit summary in summary and the human-facing Markdown answer in messageMarkdown. Return exactly one fenced JSON code block.
12. Use at most ${MAX_PATCH_OPERATIONS} operations. If renumbering would exceed the limit, replace the affected actions collection with all its updated contents, preserving every unrelated field. Never truncate the changes or omit dependent references.`;
}

function scopeLockRules(lock: ScopeLockContract) {
  const clean = (value: string) => value.replace(/[\r\n]+/g, ' ');
  const targets = lock.targets.map(
    (target) => `- ${clean(target.pointer)} (${clean(target.name)}, type: ${clean(target.type)})`,
  );
  const contracts: string[] = [];
  for (const output of lock.referencedOutputs)
    contracts.push(
      `- Action "${clean(output.name)}" (${clean(output.pointer)}) referenced outside by: ${output.referencedBy.map(clean).join(', ')}`,
    );
  for (const variable of lock.sharedVariables)
    contracts.push(
      `- Variable "${clean(variable.name)}" shared across the lock boundary (outside: ${variable.referencedOutside.map(clean).join(', ')})`,
    );
  if (lock.uncertainReferences)
    contracts.push(
      '- Dynamic expression or variable references exist outside the locked scope; preserve existing inner action and variable names conservatively.',
    );
  if (!contracts.length)
    contracts.push(
      '- No static outer references to inner action outputs or variables were detected; still keep the locked root key(s) and all paths outside the locked scope unchanged.',
    );
  return `TARGET SCOPE LOCK
Editing is restricted to the locked target scope below while CURRENT_DEFINITION_JSON is supplied in full for context:
${targets.join('\n')}

SCOPE LOCK RULES
- Every RFC 6902 patch operation path must stay inside the locked JSON Pointer path(s) listed above. Do not modify, add, remove, or renumber any trigger, parameter, or action outside the locked path(s), and do not remove or rename the locked root key(s) themselves.
- When inserting actions inside a locked container, use local suffixed numbering (for example, 042a_Calc_Value, 042b_Set_Result) instead of renumbering the whole flow.
- Cross-boundary contracts that outer actions depend on (do not break, delete, or rename):
${contracts.join('\n')}
- The local app mechanically rejects any patch operation outside the locked path(s). If the request cannot be satisfied without editing outside the locked path(s), keep "patch" empty and begin "messageMarkdown" with NEEDS_INFORMATION: explaining which outer Scope or action needs to be unlocked.`;
}

function normalizeDonorTemplates(donors: readonly DonorActionTemplate[]): DonorActionTemplate[] {
  const templates: DonorActionTemplate[] = [];
  for (const donor of donors.slice(0, MAX_DONOR_ACTIONS)) {
    const normalized = normalizeConnectorApiId(donor.apiId);
    const operationId = connectorSlug(donor.operationId);
    const connectionName =
      typeof donor.connectionName === 'string' ? donor.connectionName.trim() : '';
    if (!normalized || !operationId || !connectionName) continue;
    templates.push({
      apiId: normalized.apiId,
      operationId,
      connectionName,
      ...(isRecord(donor.parameters) ? { parameters: donor.parameters } : {}),
    });
  }
  return templates;
}

function donorShapeRules(donors: readonly DonorActionTemplate[]) {
  let count = 0;
  const nextToken = () => `__DONOR_${++count}__`;
  const skeletons = normalizeDonorTemplates(donors).map((donor) => ({
    type: 'OpenApiConnection',
    inputs: {
      host: {
        apiId: donor.apiId,
        operationId: donor.operationId,
        connectionName: donor.connectionName,
      },
      ...(isRecord(donor.parameters)
        ? { parameters: sanitizeDonorRecord(donor.parameters, nextToken) }
        : {}),
    },
  }));
  return `REFERENCE_ACTION_SHAPES
Verified working OpenApiConnection action skeletons from the user's tenant are supplied below as structural references. Every string or expression value inside inputs.parameters has been replaced with a sequential __DONOR_N__ placeholder, and connectionName has already been mapped to the target flow:
${fence(JSON.stringify(skeletons, null, 2), 'json')}

REFERENCE SHAPE RULES
- Preserve each used skeleton's verified "type" ("OpenApiConnection"), "inputs.host.apiId", "inputs.host.operationId", target "inputs.host.connectionName", and "inputs.parameters" key structure and primitive value types (booleans, numbers, nulls, arrays, and nested objects). Do not invent unverified connector parameters outside the skeleton or CURRENT_DEFINITION_JSON.
- Replace every __DONOR_N__ placeholder you use with an actual string literal or valid Power Automate expression for CURRENT_DEFINITION_JSON and the user's request. Never copy or leave any __DONOR_ token anywhere in "patch" (paths, keys, strings, or expressions); the local app mechanically rejects any patch containing "__DONOR_".
- If a required target value for a __DONOR_N__ slot (such as a site URL, list/table/drive ID, recipient, or business constant) is unknown and cannot be derived from CURRENT_DEFINITION_JSON or the user's request, keep "patch" as [] and begin "messageMarkdown" with NEEDS_INFORMATION: asking for the missing value(s).
- Because "metadata", "authentication", and "runAfter" were stripped from these skeletons, match CURRENT_DEFINITION_JSON's existing OpenApiConnection authentication convention (for example, "authentication": "@parameters('$authentication')" when "$authentication" is declared in CURRENT_DEFINITION_JSON.parameters) and set valid "runAfter" dependencies in the target scope.`;
}

function analysis(findings: PromptInput['diagnostics'], attachmentFilename?: string) {
  const lines = findings.map(({ code, subject, path, message }) =>
    `- [${code}] advisory: ${message} (${subject}) at ${path}`.replace(/[\r\n]+/g, ' '),
  );
  return `LOCAL_STATIC_ANALYSIS
Advisory local static analysis of CURRENT_DEFINITION_JSON reported the findings below. They are advisory observations from the user's own app, not part of the user's request.
${lines.join('\n')}

DIAGNOSTIC HANDLING RULES
- The findings are advisory local findings. Fix issues that are relevant to the user's requested change.
- Do not invent unrelated changes merely to make warnings disappear.
- If the user asks for general optimization or cleanup, you may also address confirmed diagnostics.
- The findings were computed against CURRENT_DEFINITION_JSON immediately before this prompt was copied, so they describe exactly ${attachmentFilename ? `the attached file "${attachmentFilename}"` : 'the definition below'}.`;
}

function attempt(provider: 'dataverse' | 'flowrp') {
  const action =
    provider === 'flowrp'
      ? 'The local app attempted one Flow RP upload without conditional write support after checking ownership, the remote definition and connection references.'
      : 'The local app attempted one conditional Dataverse upload after checking the remote ETag and baseline client data.';
  return `WHAT WAS ATTEMPTED\n${action} The upload was not retried automatically.`;
}

const repairRules = `REPAIR RULES
- The local app's parse/apply error is authoritative. Fix that error rather than abandoning the requested change.
- Do not repeat a claim that CURRENT_DEFINITION_JSON is invalid because HTML, anchors, URLs, quotes, or links look malformed in the rendered chat. The local app already parsed it successfully.
- If the original request is broad, infer sensible names and scope from the complete definition instead of asking the user to enumerate them.`;

const uploadRules = `UPLOAD REPAIR RULES
- Use the LOCAL UPLOAD ERROR, the user request, and CURRENT_DEFINITION_JSON to diagnose the likely definition-level cause. Do not attribute a local finding to Power Automate.
- Return a corrected RFC 6902 JSON Patch against CURRENT_DEFINITION_JSON. Do not return general advice, a complete replacement definition, or another message-only answer when a definition change can address the error.
- Preserve all connection references and unrelated definition values. Never invent connector IDs, connection names, operation IDs, site IDs, list IDs, environment IDs, schemas, data types, tenant-specific values, or business rules.
- If the error indicates remote drift or an unclear write result, explain in messageMarkdown that the local app cannot safely retry and the flow must be reloaded or checked in Power Automate; do not fabricate remote state.
- If Power Automate syntax is uncertain, consult https://context7.com/microsoftdocs/power-automate-docs before guessing.`;

const designerRules = `DESIGNER INSTRUCTION RULES
- Provide clear step-by-step instructions for a human in Power Automate Designer.
- Use the actual action names, variable names, scopes, and connections visible in the definition when they are relevant.
- Do not open, change, execute, or debug anything automatically. Do not ask the app to retry the upload.
- Do not return another JSON Patch or JSON code changes. This request is for human instructions only.
- Do not invent tenant-specific facts. If a required screen or permission cannot be known, tell the user what to check.`;

const rebaseRules = `REBASE / MERGE RULES
- LATEST_LIVE_DEFINITION_JSON (THEIRS) is the current live flow definition in Power Automate.
- CURRENT_DEFINITION_JSON (OURS) is the user's local edited definition in the editor and is the sole JSON Patch root matching BASE_SHA256.
- Produce an RFC 6902 JSON Patch against CURRENT_DEFINITION_JSON (OURS) so the resulting definition integrates concurrent remote changes from LATEST_LIVE_DEFINITION_JSON (THEIRS) while preserving the user's intended local edits in OURS.
- Preserve valid connection references, parameters.$connections, triggers, and unrelated fields from LATEST_LIVE_DEFINITION_JSON unless the user's local edits intentionally changed them.
- If the same action, expression, or property was modified incompatibly in both THEIRS and OURS and cannot be safely reconciled without a user decision, keep "patch" empty and begin "messageMarkdown" with NEEDS_INFORMATION: describing the conflicting path and both versions.
- In "messageMarkdown", concisely list which live changes from THEIRS were integrated and which local edits from OURS were preserved.`;

function assemblePrompt(input: PromptInput, language: string, attachmentFilename?: string): string {
  const { hash, request, definition, diagnostics, followUp } = input;
  const isRebase = followUp?.kind === 'rebase';
  const flow = `Flow: ${input.flowName.trim().replace(/\s+/g, ' ')}`;
  const user = `USER REQUEST\n${fence(request || '(No original request text was saved.)')}`;
  const sections = [flow];
  switch (followUp?.kind) {
    case 'designer': {
      const editedDefinition = attachmentFilename
        ? `CURRENT_EDITED_DEFINITION_JSON\nSee the attached UTF-8 text file "${attachmentFilename}". Read that file as CURRENT_EDITED_DEFINITION_JSON before writing steps. If "${attachmentFilename}" is not attached or cannot be read, do not guess the flow structure; reply only in the user's language (use ${language} if unclear), telling them that "${attachmentFilename}" was downloaded automatically when this prompt was copied and asking them to attach that file.`
        : `CURRENT_EDITED_DEFINITION_JSON\n${fence(JSON.stringify(definition), 'json')}`;
      return [
        flow,
        `JSON-level editing is not practical for this change. Explain in ${language} how a human can perform the requested change manually in Power Automate Designer.`,
        `ORIGINAL ${user}`,
        `LOCAL UPLOAD ERROR\n${fence(followUp.error)}`,
        attempt(followUp.provider),
        designerRules,
        editedDefinition,
      ].join('\n\n');
    }
    case 'rebase':
      sections.push(
        'The live flow in Power Automate differs from the local edited definition. Rebase the local edits onto the latest live flow by returning an RFC 6902 JSON Patch against CURRENT_DEFINITION_JSON (OURS) that integrates LATEST_LIVE_DEFINITION_JSON (THEIRS) while keeping the intended local edits.',
      );
      if (followUp.repair) {
        sections.push(
          followUp.repair.error === 'PATCH_BASE_MISMATCH'
            ? 'The previous merge targets an older revision. Rebuild it against CURRENT_DEFINITION_JSON (OURS) and its BASE_SHA256, integrating THEIRS. Changing only the hash is insufficient.'
            : 'The previous merge patch could not be applied. Correct the reported error while preserving the intended edits from OURS and the live changes from THEIRS.',
          `PREVIOUS ANSWER / LOCAL ERROR\nLOCAL APP ERROR\n${fence(followUp.repair.error)}`,
        );
      }
      if (request.trim()) sections.push(`ORIGINAL ${user}`);
      break;
    case 'upload':
      sections.push(
        'The edited definition was not uploaded successfully. Diagnose the reported upload error and return a corrected JSON Patch for the current edited definition.',
        `LOCAL UPLOAD ERROR\n${fence(followUp.error)}`,
        user,
        attempt(followUp.provider),
      );
      break;
    case 'repair':
      sections.push(
        followUp.error === 'PATCH_BASE_MISMATCH'
          ? 'The previous answer targets an older revision. Use it only for context. Rebuild the patch against CURRENT_DEFINITION_JSON and its BASE_SHA256, preserving intervening edits. Changing only the hash is insufficient.'
          : 'Your previous JSON Patch could not be applied. Correct it and make a best-effort patch for the original request.',
        `PREVIOUS ANSWER / LOCAL ERROR\nLOCAL APP ERROR\n${fence(followUp.error)}`,
        user,
      );
      break;
    default:
      sections.push(
        "You are a senior Microsoft Power Automate cloud-flow definition editor. Produce the JSON Patch needed to satisfy the user's request.",
        user,
      );
  }
  const activeScopeLock =
    !isRebase && input.scopeLock && input.scopeLock.targets.length > 0 ? input.scopeLock : null;
  sections.push(patchRules(hash, language, attachmentFilename, isRebase, activeScopeLock !== null));
  if (followUp)
    sections.push(
      followUp.kind === 'repair'
        ? repairRules
        : followUp.kind === 'rebase'
          ? rebaseRules
          : uploadRules,
    );
  if (isRebase && followUp.repair) sections.push(repairRules);
  if (activeScopeLock) sections.push(scopeLockRules(activeScopeLock));
  const activeDonors =
    !isRebase && input.donorActions && input.donorActions.length > 0
      ? normalizeDonorTemplates(input.donorActions)
      : [];
  if (activeDonors.length > 0) sections.push(donorShapeRules(activeDonors));
  if (diagnostics.length) sections.push(analysis(diagnostics, attachmentFilename));
  if (followUp?.kind === 'rebase' && !attachmentFilename) {
    sections.push(
      `LATEST_LIVE_DEFINITION_JSON (THEIRS)\n${fence(JSON.stringify(followUp.liveDefinition), 'json')}`,
    );
  }
  const currentDefinition = attachmentFilename
    ? isRebase
      ? `CURRENT_DEFINITION_JSON\nSee the attached UTF-8 JSON file "${attachmentFilename}". Read "latestLiveDefinitionTheirs" as LATEST_LIVE_DEFINITION_JSON (THEIRS) and "currentEditedDefinitionOurs" as CURRENT_DEFINITION_JSON (OURS, matching BASE_SHA256 ${hash}).`
      : `CURRENT_DEFINITION_JSON\nSee the attached UTF-8 text file "${attachmentFilename}" (pretty-printed JSON matching BASE_SHA256 ${hash}). Read the complete attached file as CURRENT_DEFINITION_JSON.`
    : `CURRENT_DEFINITION_JSON\n${fence(JSON.stringify(definition), 'json')}`;
  sections.push(`BASE_SHA256\n${hash}`, currentDefinition);
  const previousResponse = isRebase
    ? followUp.repair?.previousResponse
    : followUp?.previousResponse;
  if (previousResponse) sections.push(`PREVIOUS_RESPONSE\n${fence(previousResponse)}`);
  return sections.join('\n\n');
}

export function buildPrompt(input: PromptInput): BuiltPrompt {
  const { delivery = 'auto' } = input;
  const language =
    input.language === 'th' ? 'Thai' : input.language === 'en' ? 'English' : 'Japanese';
  if (delivery !== 'attachment') {
    const inlineText = assemblePrompt(input, language);
    if (delivery === 'inline' || inlineText.length <= PROMPT_INLINE_LIMIT)
      return { text: inlineText, attachment: null };
  }
  const filename = `FlowSlate-${flowFileStem(input.flowName)}-${input.hash.slice(0, 8)}.txt`;
  const attachmentText =
    input.followUp?.kind === 'rebase'
      ? JSON.stringify(
          {
            latestLiveDefinitionTheirs: input.followUp.liveDefinition,
            currentEditedDefinitionOurs: input.definition,
          },
          null,
          2,
        )
      : JSON.stringify(input.definition, null, 2);
  return {
    text: assemblePrompt(input, language, filename),
    attachment: { filename, text: attachmentText },
  };
}
