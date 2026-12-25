import type { editor } from 'monaco-editor/editor/editor.api.js';
import type { FlowDocument, UploadRejection, UploadResult } from '../../../contracts/editor.js';
import type { TransportError } from '../../../contracts/protocol.js';
import {
  type Advisory,
  analyzeDefinition,
  describeScopeLock,
  normalizeScopeLock,
  type ScopeLockContract,
  type SourceSpan,
  toggleScopeLockPointers,
} from '../../../core/analysis.js';
import { readDefinition, structurallyEqual } from '../../../core/definition.js';
import {
  AmbiguousAnswer,
  type AnswerChoice,
  applyAnswer,
  MAX_PATCH_OPERATIONS,
  type PatchEnvelope,
  PatchError,
  parseAnswer,
} from '../../../core/patch.js';
import {
  type PatchReviewChange,
  type PatchReviewContext,
  reviewPatch,
} from '../../../core/patch-review.js';
import {
  type AttachedDonor,
  buildPrompt,
  MAX_DONOR_ACTIONS,
  type PromptAttachment,
  type PromptDeliveryMode,
  type PromptFollowUp,
  type ResolvedDonorAttachment,
  resolveDonorAttachments,
  summarizeConnectionReferences,
} from '../../../core/prompt.js';
import { planRecurrence, type RecurrenceForm } from '../../../core/recurrence.js';
import { ApiFailure } from '../../api/client.js';

export type EditorIssue =
  | 'STALE_OPERATION'
  | 'CLIPBOARD_EMPTY'
  | 'CLIPBOARD_FAILED'
  | 'CHAT_URL_INVALID'
  | 'EDITOR_FAILED';
export class EditorError extends Error {
  constructor(readonly code: EditorIssue) {
    super(code);
  }
}
type Dependencies = {
  hash: (text: string) => Promise<string>;
  copy: (text: string) => Promise<void>;
  paste: () => Promise<string>;
  open: (url: string) => void;
  download: (filename: string, text: string) => void;
  upload: (id: string, text: string) => Promise<UploadResult>;
  reconcile: (id: string, text: string, acknowledgeUnchanged?: true) => Promise<UploadResult>;
  reloadLive?: () => Promise<FlowDocument>;
};
type Explanation = Pick<PatchEnvelope, 'summary' | 'messageMarkdown'>;
type Recovery = 'upload' | 'designer';
type Prompt = {
  kind: 'prompt';
  text: string;
  openUrl: string | null;
  chatUrl?: string | null;
  copied: boolean;
  attachment: PromptAttachment | null;
  downloaded: boolean;
  recovery?: Recovery;
};
type GenerateOptions = {
  language: string;
  describeIssue: (issue: Advisory) => string;
  normal?: boolean;
  url?: string | null;
  supplement?: string | undefined;
  recovery?: Recovery;
  delivery?: PromptDeliveryMode;
};
type Workflow = {
  current: 1 | 2 | 3 | 4 | 5 | null;
  completed: readonly number[];
  recovery: boolean;
};
type SentPrompt = { text: string; openUrl: string; version: number; recopyFailed: boolean };
type Handoff = (
  | { kind: 'compose' | 'edited' }
  | { kind: 'stale'; previousResponse: string }
  | { kind: 'choices'; choices: readonly AnswerChoice[] }
  | Prompt
  | { kind: 'repair'; error: string; previousResponse: string }
  | { kind: 'question'; question: string }
  | ({ kind: 'empty' | 'unchanged' | 'applied' } & Explanation)
  | ({
      kind: 'review';
      open: boolean;
      snapshot: ReturnType<EditorController['capture']>;
      next: string;
      changes: PatchReviewChange[];
      context: PatchReviewContext;
      choice?: AnswerChoice;
    } & Explanation)
) & { choices?: readonly AnswerChoice[] };

export class EditorController {
  readonly viewId: string;
  handoff: Handoff = { kind: 'compose' };
  sentPrompt: SentPrompt | null = null;
  request = '';
  answer = '';
  busy = false;
  writing = false;
  private versionAnchored = new Map<number, boolean>();
  private lastAltVersion: number;
  private activeRebase = false;
  private lockedScope: ReadonlySet<string> = new Set();
  private donors: AttachedDonor[] = [];
  private pendingChoice: AnswerChoice | undefined;
  uploadState: UploadResult['outcome'] | 'idle' | 'drift' | 'expired' | 'failed' = 'idle';
  uploadError: TransportError | null = null;
  rejection: UploadRejection | null = null;
  private awaitingUploadRepair = false;
  private lastAttachment: { attachment: PromptAttachment; version: number } | null = null;
  get activeAttachment(): PromptAttachment | null {
    return this.alive && this.lastAttachment?.version === this.modified.getVersionId()
      ? this.lastAttachment.attachment
      : null;
  }
  private appliedRequest: ({ request: string; answer: string } & Explanation) | null = null;
  get designerExplanation() {
    return this.handoff.kind === 'prompt' && this.handoff.recovery === 'designer'
      ? this.appliedRequest
      : null;
  }
  private suspendedRequest: string | null = null;
  /** The text whose result is being checked: this tab's upload or reopened draft. */
  private submitted: { version: number | null; text: string } | null = null;
  private readonly initialVersionId: number;
  error = '';
  errorPath: string | null = null;
  appliedLocations: { path: string; kind: PatchReviewChange['kind']; span: SourceSpan }[] = [];
  private alive = true;
  private cachedAnalysis: { version: number; value: ReturnType<typeof analyzeDefinition> } | null =
    null;
  private cachedOriginal: { version: number; value: ReturnType<typeof analyzeDefinition> } | null =
    null;
  private cachedScopeLock: {
    analysis: ReturnType<typeof analyzeDefinition>;
    locked: ReadonlySet<string>;
    value: ScopeLockContract | null;
  } | null = null;
  private cachedDirty: { original: number; modified: number; value: boolean } | null = null;
  get originalAnalysis() {
    const version = this.original.getVersionId();
    if (this.cachedOriginal?.version !== version)
      this.cachedOriginal = { version, value: analyzeDefinition(this.original.getValue()) };
    return this.cachedOriginal.value;
  }
  get analysis() {
    const version = this.modified.getVersionId();
    if (this.cachedAnalysis?.version !== version)
      this.cachedAnalysis = { version, value: analyzeDefinition(this.modified.getValue()) };
    return this.cachedAnalysis.value;
  }
  private subscription: { dispose: () => void };
  constructor(
    public document: FlowDocument,
    readonly original: editor.ITextModel,
    readonly modified: editor.ITextModel,
    private deps: Dependencies,
    private changed: () => void,
  ) {
    this.viewId = document.sessionId;
    this.initialVersionId = modified.getVersionId();
    this.lastAltVersion = modified.getAlternativeVersionId();
    this.versionAnchored.set(this.lastAltVersion, true);
    if (document.pendingText !== null) {
      this.uploadState = 'unknown';
      this.submitted = { version: modified.getVersionId(), text: modified.getValue() };
    }
    this.subscription = modified.onDidChangeContent((event) => {
      this.appliedLocations = [];
      this.appliedRequest = null;
      this.sentPrompt = null;
      this.lastAttachment = null;
      this.restoreDraft();
      this.rejection = null;
      if (['verified', 'unchanged', 'failed'].includes(this.uploadState)) {
        this.uploadState = 'idle';
        this.uploadError = null;
      }
      const alt = this.modified.getAlternativeVersionId();
      const matchesLive = !this.dirty && this.uploadState !== 'expired' && !this.needsReload;
      if (!this.versionAnchored.has(alt)) {
        const inherited =
          event.isUndoing || event.isRedoing
            ? false
            : (this.versionAnchored.get(this.lastAltVersion) ?? false);
        this.versionAnchored.set(alt, inherited || matchesLive);
      }
      this.lastAltVersion = alt;
      if (!this.dirty) this.activeRebase = false;
      const hadReview = this.handoff.kind === 'review';
      this.clearHandoff('edited');
      if (hadReview) this.error = 'STALE_OPERATION';
      this.changed();
    });
  }
  get valid() {
    return this.analysis.ok;
  }
  get scopeLock(): ScopeLockContract | null {
    const { analysis, lockedScope: locked } = this;
    if (this.document.capability === 'draft' || !locked.size || !analysis.ok) return null;
    // The outline asks once or twice per action, and each answer scans every action.
    if (this.cachedScopeLock?.analysis !== analysis || this.cachedScopeLock.locked !== locked)
      this.cachedScopeLock = { analysis, locked, value: describeScopeLock(analysis, locked) };
    return this.cachedScopeLock.value;
  }
  isScopeLocked(pointer: string): boolean {
    return this.scopeLock?.targets.some((target) => target.pointer === pointer) ?? false;
  }
  isWithinLockedScope(pointer: string): boolean {
    return (
      this.scopeLock?.targets.some(
        (target) => pointer === target.pointer || pointer.startsWith(`${target.pointer}/`),
      ) ?? false
    );
  }
  toggleScopeLock(pointer: string) {
    if (this.busy || this.document.capability === 'draft' || !this.analysis.ok) return;
    this.lockedScope = toggleScopeLockPointers(this.analysis, this.lockedScope, pointer);
    this.sentPrompt = null;
    this.lastAttachment = null;
    if (this.error === 'PATCH_OUTSIDE_SCOPE') {
      this.pendingChoice = undefined;
      this.clearHandoff();
    }
    this.changed();
  }
  clearScopeLock() {
    if (this.busy || !this.lockedScope.size) return;
    this.lockedScope = new Set();
    this.sentPrompt = null;
    this.lastAttachment = null;
    if (this.error === 'PATCH_OUTSIDE_SCOPE') {
      this.pendingChoice = undefined;
      this.clearHandoff();
    }
    this.changed();
  }
  unlockScopeAndReview() {
    if (this.busy || this.error !== 'PATCH_OUTSIDE_SCOPE' || this.handoff.kind !== 'repair')
      return Promise.resolve();
    const choice = this.pendingChoice;
    const previousResponse = this.handoff.previousResponse;
    this.lockedScope = new Set();
    this.pendingChoice = undefined;
    if (!choice) this.answer = previousResponse;
    return this.preparePatch(false, choice);
  }
  get connectionReferences() {
    return (
      this.document.connectionReferences ??
      summarizeConnectionReferences(
        undefined,
        this.originalAnalysis.ok ? this.originalAnalysis.definition : undefined,
      )
    );
  }
  get donorAttachments() {
    return resolveDonorAttachments(this.donors, this.connectionReferences);
  }
  get donorsReady() {
    return this.donorAttachments.every((item) => item.status === 'ready');
  }
  get canGenerateFollowUp(): boolean {
    return !this.busy && this.valid && (this.activeRebase || this.donorsReady);
  }
  get rawDonors(): readonly AttachedDonor[] {
    return this.donors;
  }
  isDonorAttached(key: string): boolean {
    return this.donors.some((item) => item.key === key);
  }
  private invalidateDonorPrompt() {
    this.sentPrompt = null;
    this.lastAttachment = null;
    if (this.handoff.kind === 'prompt') {
      this.activeRebase = false;
      this.restoreDraft();
      this.clearHandoff();
    }
  }
  toggleDonor(donor: Omit<AttachedDonor, 'selectedConnectionName'>) {
    if (this.busy || this.document.capability === 'draft') return;
    if (this.donors.some((item) => item.key === donor.key)) {
      this.donors = this.donors.filter((item) => item.key !== donor.key);
    } else if (this.donors.length < MAX_DONOR_ACTIONS) {
      this.donors = [...this.donors, { ...donor }];
    } else {
      return;
    }
    this.invalidateDonorPrompt();
    this.changed();
  }
  removeDonor(key: string) {
    if (this.busy || !this.donors.some((item) => item.key === key)) return;
    this.donors = this.donors.filter((item) => item.key !== key);
    this.invalidateDonorPrompt();
    this.changed();
  }
  clearDonors() {
    if (this.busy || !this.donors.length) return;
    this.donors = [];
    this.invalidateDonorPrompt();
    this.changed();
  }
  selectDonorConnection(key: string, connectionName: string) {
    if (this.busy) return;
    let updated = false;
    this.donors = this.donors.map((item) => {
      if (item.key !== key || item.selectedConnectionName === connectionName) return item;
      updated = true;
      return { ...item, selectedConnectionName: connectionName };
    });
    if (!updated) return;
    this.invalidateDonorPrompt();
    this.changed();
  }
  restoreComposeDraft(request: string, donors: readonly AttachedDonor[]) {
    this.request = request;
    this.donors = donors.slice(0, MAX_DONOR_ACTIONS).map((item) => ({ ...item }));
    this.changed();
  }
  get canUndo(): boolean {
    if (this.document.capability === 'draft') return false;
    const model = this.modified as unknown as { canUndo?: () => boolean };
    return typeof model.canUndo === 'function'
      ? model.canUndo()
      : this.modified.getVersionId() !== this.initialVersionId;
  }
  get canRedo(): boolean {
    if (this.document.capability === 'draft') return false;
    const model = this.modified as unknown as { canRedo?: () => boolean };
    return typeof model.canRedo === 'function' ? model.canRedo() : false;
  }
  get hasTextChanges() {
    if (this.dirty) return true;
    if (this.uploadState === 'verified' && this.submitted?.version === this.modified.getVersionId())
      return false;
    return this.modified.getValue() !== this.original.getValue();
  }
  get dirty() {
    const before = this.original.getVersionId();
    const after = this.modified.getVersionId();
    if (this.cachedDirty?.original === before && this.cachedDirty.modified === after)
      return this.cachedDirty.value;
    const current = this.analysis;
    const original = this.originalAnalysis;
    const value =
      current.ok && original.ok
        ? !structurallyEqual(current.definition, original.definition)
        : this.modified.getValue() !== this.original.getValue();
    this.cachedDirty = { original: before, modified: after, value };
    return value;
  }
  get baseAnchored(): boolean {
    return (
      this.versionAnchored.get(this.modified.getAlternativeVersionId()) ??
      (!this.dirty && this.uploadState !== 'expired' && !this.needsReload)
    );
  }
  get requiresBaseConfirmation(): boolean {
    return !this.baseAnchored && this.dirty;
  }
  get offerUpload() {
    return (
      this.baseAnchored &&
      this.document.capability === 'writable' &&
      !this.uncertain &&
      !this.needsReload &&
      !this.rejection &&
      this.uploadError !== 'FLOW_WRITE_PROTECTED' &&
      this.dirty &&
      !this.writing
    );
  }
  get writable() {
    return this.offerUpload && this.valid && !this.busy;
  }
  get uncertain() {
    return this.uploadState === 'unknown' || this.uploadState === 'conflict';
  }
  get needsReload() {
    return ['conflict', 'drift', 'expired'].includes(this.uploadState);
  }
  get workflow(): Workflow {
    const recovery = this.uploadState !== 'idle' && this.uploadState !== 'verified';
    const completed = [];
    if (this.request.trim()) completed.push(1);
    if (this.sentPrompt) completed.push(2);
    if (this.handoff.kind === 'applied' || this.designerExplanation) completed.push(3);
    if (this.uploadState === 'verified' && !this.dirty) completed.push(4);
    return { current: this.currentStep(recovery), completed, recovery };
  }
  private currentStep(recovery: boolean): Workflow['current'] {
    if (this.writing) return 4;
    if (recovery) return this.awaitingUploadRepair ? 3 : 5;
    if (this.document.capability === 'draft') return null;
    const state = this.handoff;
    switch (state.kind) {
      case 'edited':
        if (this.offerUpload) return 4;
        if (this.uploadState === 'verified') return null;
        return this.request.trim() ? 2 : 1;
      case 'compose':
        if (
          this.answer.trim() ||
          this.sentPrompt ||
          this.error === 'CLIPBOARD_EMPTY' ||
          this.error === 'CLIPBOARD_FAILED'
        )
          return 3;
        if (this.request.trim()) return 2;
        if (this.offerUpload) return 4;
        return this.uploadState === 'verified' ? null : 1;
      case 'prompt':
        return state.openUrl && !state.copied ? 2 : 3;
      case 'applied':
      case 'empty':
      case 'unchanged':
        return this.offerUpload ? 4 : null;
      default:
        return 3;
    }
  }
  private capture() {
    return {
      model: this.modified,
      version: this.modified.getVersionId(),
      text: this.modified.getValue(),
    };
  }
  private check(snapshot: ReturnType<EditorController['capture']>) {
    if (
      !this.alive ||
      this.modified !== snapshot.model ||
      this.modified.getVersionId() !== snapshot.version
    )
      throw new EditorError('STALE_OPERATION');
  }
  private clearHandoff(kind: 'compose' | 'edited' = 'compose') {
    this.handoff = { kind };
    this.pendingChoice = undefined;
    this.error = '';
    this.errorPath = null;
  }
  changeRequest(request: string) {
    if (this.request === request) return;
    this.suspendedRequest = null;
    this.request = request;
    this.editRequest();
  }
  private restoreDraft() {
    this.awaitingUploadRepair = false;
    this.request = this.suspendedRequest ?? this.request;
    this.suspendedRequest = null;
  }
  editRequest(another = false) {
    this.activeRebase = false;
    if (
      another &&
      (this.handoff.kind !== 'applied' || this.request === this.appliedRequest?.request)
    )
      this.request = '';
    this.restoreDraft();
    this.sentPrompt = null;
    this.lastAttachment = null;
    this.clearHandoff();
    this.answer = '';
    this.changed();
  }
  adoptLiveBase() {
    if (
      this.busy ||
      this.writing ||
      this.uncertain ||
      this.needsReload ||
      this.document.capability !== 'writable'
    )
      return;
    this.versionAnchored.set(this.modified.getAlternativeVersionId(), true);
    this.activeRebase = false;
    this.changed();
  }
  private replaceOriginal(text: string) {
    if (text === this.original.getValue()) return;
    this.original.setValue(text);
    this.versionAnchored.clear();
  }
  private checkPending(fresh: FlowDocument) {
    if (fresh.pendingText === null) return;
    const clean = !this.hasTextChanges;
    this.document = fresh;
    this.replaceOriginal(fresh.text);
    if (clean && this.modified.getValue() !== fresh.text) {
      this.modified.setValue(fresh.text);
      this.lastAltVersion = this.modified.getAlternativeVersionId();
      this.versionAnchored.set(this.lastAltVersion, true);
    }
    this.uploadState = 'unknown';
    this.submitted = {
      version: this.modified.getValue() === fresh.pendingText ? this.modified.getVersionId() : null,
      text: fresh.pendingText,
    };
    this.uploadError = null;
    this.rejection = null;
    this.awaitingUploadRepair = false;
    throw new ApiFailure('UPLOAD_PENDING');
  }
  importDefinition(text: string, cancelled: () => boolean) {
    if (this.document.capability === 'draft' || this.writing || this.uploadState === 'unknown')
      return Promise.resolve();
    return this.run(async () => {
      const parsed = readDefinition(text);
      if (!parsed.ok) throw new PatchError('PATCH_RESULT_INVALID');
      if (this.deps.reloadLive) {
        try {
          const fresh = await this.deps.reloadLive();
          if (!this.alive || cancelled()) return;
          this.checkPending(fresh);
          this.document = fresh;
          this.replaceOriginal(fresh.text);
          this.uploadState = 'idle';
          this.uploadError = null;
          this.rejection = null;
          this.awaitingUploadRepair = false;
          if (fresh.capability === 'draft') {
            this.lockedScope = new Set();
            this.donors = [];
            this.pendingChoice = undefined;
            return;
          }
        } catch (error) {
          if (!this.alive || cancelled()) return;
          if (error instanceof ApiFailure && error.code === 'UPLOAD_PENDING') throw error;
          if (this.needsReload) this.versionAnchored.clear();
          if (this.needsReload && this.uploadState !== 'expired') throw error;
        }
      }
      this.lockedScope = new Set();
      this.donors = [];
      this.pendingChoice = undefined;
      if (this.modified.getValue() !== text) {
        this.modified.pushStackElement();
        this.modified.pushEditOperations(
          [],
          [{ range: this.modified.getFullModelRange(), text }],
          () => null,
        );
        this.modified.pushStackElement();
      } else {
        this.clearHandoff('edited');
      }
      this.activeRebase = false;
      const alt = this.modified.getAlternativeVersionId();
      this.lastAltVersion = alt;
      this.versionAnchored.set(
        alt,
        this.uploadState === 'expired' || this.needsReload ? false : !this.dirty,
      );
    });
  }
  rebaseWithAi({
    language,
    url = null,
    delivery,
    describeIssue,
  }: {
    language: string;
    url?: string | null;
    delivery?: PromptDeliveryMode;
    describeIssue: (issue: Advisory) => string;
  }) {
    if (this.document.capability === 'draft' || this.writing || this.uploadState === 'unknown')
      return Promise.resolve();
    return this.run(async () => {
      const snapshot = this.capture();
      const request = this.request;
      if (!this.analysis.ok) throw new PatchError('PATCH_RESULT_INVALID');
      if (this.deps.reloadLive) {
        const fresh = await this.deps.reloadLive();
        this.check(snapshot);
        this.checkPending(fresh);
        if (fresh.capability === 'draft') {
          this.document = fresh;
          this.replaceOriginal(fresh.text);
          this.uploadState = 'idle';
          this.uploadError = null;
          this.rejection = null;
          this.awaitingUploadRepair = false;
          return;
        }
        this.document = fresh;
        this.replaceOriginal(fresh.text);
      }
      const liveParsed = this.originalAnalysis;
      const currentParsed = this.analysis;
      if (!liveParsed.ok || !currentParsed.ok) throw new PatchError('PATCH_RESULT_INVALID');
      this.uploadState = 'idle';
      this.uploadError = null;
      this.rejection = null;
      this.awaitingUploadRepair = false;
      if (!this.dirty) {
        this.versionAnchored.set(this.modified.getAlternativeVersionId(), true);
        this.activeRebase = false;
        return;
      }
      this.versionAnchored.set(this.modified.getAlternativeVersionId(), false);
      this.activeRebase = true;
      const hash = await this.deps.hash(JSON.stringify(currentParsed.definition));
      this.check(snapshot);
      if (this.request !== request) throw new EditorError('STALE_OPERATION');
      const { text, attachment } = buildPrompt({
        flowName: this.document.name,
        language,
        definition: currentParsed.definition,
        hash,
        request,
        diagnostics: currentParsed.issues.map((issue) => ({
          code: issue.code,
          subject: issue.subject,
          path: issue.action.pointer,
          message: describeIssue(issue),
        })),
        followUp: {
          kind: 'rebase',
          provider: this.document.provider ?? 'dataverse',
          liveDefinition: liveParsed.definition,
        },
        ...(delivery ? { delivery } : {}),
      });
      this.answer = '';
      this.lastAttachment = attachment
        ? { attachment, version: this.modified.getVersionId() }
        : null;
      this.handoff = {
        kind: 'prompt',
        text,
        openUrl: null,
        chatUrl: url,
        copied: false,
        attachment,
        downloaded: false,
      };
      await this.copyPrompt(this.handoff);
    });
  }
  private async run(action: () => Promise<void>) {
    if (this.busy || !this.alive) return;
    this.busy = true;
    this.error = '';
    this.errorPath = null;
    this.changed();
    try {
      await action();
    } catch (error) {
      if (this.alive) {
        this.error =
          error instanceof ApiFailure || error instanceof PatchError || error instanceof EditorError
            ? error.code
            : 'EDITOR_FAILED';
        this.errorPath = error instanceof PatchError ? error.path : null;
      }
    } finally {
      this.busy = false;
      this.writing = false;
      if (this.alive) this.changed();
    }
  }
  generate({
    language,
    url = null,
    describeIssue,
    supplement = '',
    recovery,
    normal = false,
    delivery,
  }: GenerateOptions) {
    if (!recovery && !(this.activeRebase && !normal) && !this.donorsReady) return Promise.resolve();
    const state = this.handoff;
    const request = this.request;
    let promptRequest = request;
    let followUp: PromptFollowUp | undefined;
    const repair =
      !normal && !recovery && (state.kind === 'repair' || state.kind === 'stale')
        ? {
            error: state.kind === 'repair' ? state.error : 'PATCH_BASE_MISMATCH',
            previousResponse: state.previousResponse,
          }
        : undefined;
    if (recovery) {
      const reason = this.rejection;
      if (reason?.kind !== 'definition' && reason?.kind !== 'local') return Promise.resolve();
      promptRequest = this.appliedRequest?.request ?? '';
      followUp = {
        kind: recovery,
        provider: this.document.provider ?? 'dataverse',
        error:
          reason.kind === 'local'
            ? `FlowSlate found this issue locally. The reason for the rejection is unknown.\n${JSON.stringify(reason)}`
            : JSON.stringify(reason),
        ...(this.appliedRequest ? { previousResponse: this.appliedRequest.answer } : {}),
      };
    } else if (!normal && state.kind === 'question') {
      promptRequest = [request, state.question, supplement.trim()].filter(Boolean).join('\n\n');
    }
    const openChat = !recovery && (normal || state.kind === 'compose');
    return this.run(async () => {
      if (normal || recovery || !['repair', 'stale', 'question'].includes(state.kind))
        this.activeRebase = false;
      if (this.activeRebase) {
        const live = this.originalAnalysis;
        if (!live.ok) throw new PatchError('PATCH_RESULT_INVALID');
        followUp = {
          kind: 'rebase',
          provider: this.document.provider ?? 'dataverse',
          liveDefinition: live.definition,
          ...(repair ? { repair } : {}),
        };
      } else if (repair) {
        followUp = { kind: 'repair', ...repair };
      }
      if (!url && openChat) throw new EditorError('CHAT_URL_INVALID');
      const snapshot = this.capture();
      const parsed = this.analysis;
      if (!parsed.ok) throw new PatchError('PATCH_RESULT_INVALID');
      const hash = await this.deps.hash(JSON.stringify(parsed.definition));
      this.check(snapshot);
      if (this.request !== request || this.handoff !== state)
        throw new EditorError('STALE_OPERATION');
      const resolvedDonors =
        this.activeRebase || recovery === 'designer' ? [] : this.donorAttachments;
      const readyDonors = resolvedDonors.every(
        (item): item is Extract<ResolvedDonorAttachment, { status: 'ready' }> =>
          item.status === 'ready',
      )
        ? resolvedDonors
        : [];
      const donorActions =
        readyDonors.length > 0
          ? readyDonors.map((item) => ({
              apiId: item.apiId,
              operationId: item.operationId,
              connectionName: item.connectionName,
              ...(item.parameters ? { parameters: item.parameters } : {}),
            }))
          : undefined;
      const { text, attachment } = buildPrompt({
        flowName: this.document.name,
        language,
        definition: parsed.definition,
        hash,
        request: promptRequest,
        diagnostics: parsed.issues.map((issue) => ({
          code: issue.code,
          subject: issue.subject,
          path: issue.action.pointer,
          message: describeIssue(issue),
        })),
        ...(followUp ? { followUp } : {}),
        ...(delivery ? { delivery } : {}),
        ...(this.activeRebase || recovery === 'designer'
          ? {}
          : { scopeLock: this.scopeLock, ...(donorActions ? { donorActions } : {}) }),
      });
      if (recovery && request && request !== promptRequest) this.suspendedRequest ??= request;
      this.request = promptRequest;
      if (recovery || openChat) this.awaitingUploadRepair = false;
      if (openChat || (request !== promptRequest && recovery)) this.sentPrompt = null;
      if (!openChat) this.answer = '';
      this.lastAttachment = attachment
        ? { attachment, version: this.modified.getVersionId() }
        : null;
      this.handoff = {
        kind: 'prompt',
        text,
        openUrl: openChat ? url : null,
        ...(this.activeRebase ? { chatUrl: url } : {}),
        copied: false,
        attachment,
        downloaded: false,
        ...(recovery ? { recovery } : {}),
      };
      await this.copyPrompt(this.handoff);
    });
  }
  private async copyPrompt(prompt: Prompt) {
    try {
      await this.deps.copy(prompt.text);
    } catch {
      if (this.handoff !== prompt) throw new EditorError('STALE_OPERATION');
      prompt.copied = false;
      throw new EditorError('CLIPBOARD_FAILED');
    }
    if (!this.alive || this.handoff !== prompt) throw new EditorError('STALE_OPERATION');
    this.finishCopy(prompt);
  }
  private finishCopy(prompt: Prompt) {
    prompt.copied = true;
    if (prompt.attachment && !prompt.downloaded) {
      prompt.downloaded = true;
      this.deps.download(prompt.attachment.filename, prompt.attachment.text);
    }
    if (prompt.recovery === 'upload') this.awaitingUploadRepair = true;
    if (prompt.openUrl) {
      this.sentPrompt = {
        text: prompt.text,
        openUrl: prompt.openUrl,
        version: this.modified.getVersionId(),
        recopyFailed: false,
      };
      this.deps.open(prompt.openUrl);
      return;
    }
    if (prompt.chatUrl) {
      this.sentPrompt = {
        text: prompt.text,
        openUrl: prompt.chatUrl,
        version: this.modified.getVersionId(),
        recopyFailed: false,
      };
    }
  }
  downloadAttachment() {
    const attachment = this.activeAttachment;
    if (!attachment || this.busy) return;
    if (this.handoff.kind === 'prompt' && this.handoff.attachment === attachment)
      this.handoff.downloaded = true;
    this.deps.download(attachment.filename, attachment.text);
  }
  async recopyRequest() {
    const prompt = this.sentPrompt;
    if (!prompt || !this.alive || this.busy || prompt.version !== this.modified.getVersionId())
      return;
    this.busy = true;
    this.changed();
    try {
      await this.deps.copy(prompt.text);
      prompt.recopyFailed = false;
    } catch {
      prompt.recopyFailed = true;
    } finally {
      this.busy = false;
      if (this.alive) this.changed();
    }
  }
  copyManual() {
    const prompt = this.handoff;
    if (prompt.kind === 'prompt') return this.run(() => this.copyPrompt(prompt));
  }
  markCopied() {
    const prompt = this.handoff;
    if (this.busy || prompt.kind !== 'prompt' || prompt.copied) return;
    this.error = '';
    this.finishCopy(prompt);
    this.changed();
  }
  get review() {
    return this.handoff.kind === 'review' && this.handoff.open ? this.handoff : null;
  }
  changeAnswer(answer: string) {
    if (answer === this.answer) return;
    this.answer = answer;
    this.clearHandoff();
    this.changed();
  }
  preparePatch(fromClipboard = false, choice?: AnswerChoice) {
    if (this.document.capability === 'draft') return Promise.resolve();
    return this.run(async () => {
      const snapshot = this.capture();
      const request = this.request;
      const choices = this.handoff.choices;
      if (choice && (fromClipboard || !choices?.includes(choice)))
        throw new EditorError('STALE_OPERATION');
      let answer = this.answer;
      if (fromClipboard) {
        try {
          answer = await this.deps.paste();
        } catch {
          throw new EditorError('CLIPBOARD_FAILED');
        }
        this.check(snapshot);
        if (this.request !== request) throw new EditorError('STALE_OPERATION');
        if (!answer.trim()) throw new EditorError('CLIPBOARD_EMPTY');
        this.answer = answer;
      }
      this.clearHandoff();
      const alternatives = choice && choices ? { choices } : {};
      const response = choice?.text ?? answer;
      const lockedPointers = this.activeRebase
        ? undefined
        : this.scopeLock?.targets.map((target) => target.pointer);
      try {
        const envelope = parseAnswer(response);
        const parsed = this.analysis;
        if (!parsed.ok) throw new PatchError('PATCH_RESULT_INVALID');
        const hash = await this.deps.hash(JSON.stringify(parsed.definition));
        this.check(snapshot);
        if (this.answer !== answer || this.request !== request)
          throw new EditorError('STALE_OPERATION');
        const candidate = applyAnswer(
          parsed.definition,
          envelope,
          hash,
          lockedPointers?.length ? { lockedPointers } : undefined,
        );
        const next = candidate.text;
        const { changes: rawChanges, context } = reviewPatch(parsed, candidate);
        const foldedPaths = new Set(
          context.renames.flatMap((item) => [item.beforePath, item.afterPath]),
        );
        const rank = (item: PatchReviewChange) =>
          foldedPaths.has(item.path) ? 0 : item.connection ? 2 : 1;
        const changes = rawChanges.sort((a, b) => rank(b) - rank(a));
        const explanation = {
          summary: envelope.summary,
          ...(envelope.messageMarkdown ? { messageMarkdown: envelope.messageMarkdown } : {}),
        };
        const question = [envelope.messageMarkdown, envelope.summary].find((value) =>
          value?.trimStart().startsWith('NEEDS_INFORMATION:'),
        );
        if (changes.length) {
          this.handoff = {
            kind: 'review',
            open: true,
            snapshot,
            next,
            changes,
            context,
            ...explanation,
            ...(choice ? { choice } : {}),
            ...alternatives,
          };
        } else if (!envelope.patch.length && question) {
          this.handoff = {
            kind: 'question',
            ...alternatives,
            question:
              question.trimStart().slice('NEEDS_INFORMATION:'.length).trim() ||
              envelope.messageMarkdown ||
              envelope.summary,
          };
        } else {
          this.handoff = {
            kind: envelope.patch.length ? 'unchanged' : 'empty',
            ...explanation,
            ...alternatives,
          };
        }
      } catch (error) {
        if (error instanceof AmbiguousAnswer) {
          this.handoff = { kind: 'choices', choices: error.choices };
          return;
        }
        if (error instanceof PatchError) {
          if (error.code === 'PATCH_BASE_MISMATCH')
            this.handoff = { kind: 'stale', previousResponse: response, ...alternatives };
          else if (error.code === 'PATCH_OUTSIDE_SCOPE') {
            this.pendingChoice = choice;
            const diagnostic = `PATCH_OUTSIDE_SCOPE: ${JSON.stringify(error.path)} is outside the locked target scope (${(lockedPointers ?? []).join(', ')}). Keep all operations inside the locked target scope and preserve every outer action and sequence number.`;
            this.handoff = {
              kind: 'repair',
              error: diagnostic,
              previousResponse: response,
              ...alternatives,
            };
          } else if (error.code === 'PATCH_DONOR_PLACEHOLDER') {
            const diagnostic = `PATCH_DONOR_PLACEHOLDER: ${JSON.stringify(error.path)} still contains a __DONOR_ placeholder. Replace every __DONOR_N__ slot with a real string literal or expression for CURRENT_DEFINITION_JSON, or return patch: [] with NEEDS_INFORMATION: if a required target value is unknown.`;
            this.handoff = {
              kind: 'repair',
              error: diagnostic,
              previousResponse: response,
              ...alternatives,
            };
          } else {
            const diagnostic =
              error.code === 'PATCH_TOO_LARGE'
                ? 'Use at most ' +
                  MAX_PATCH_OPERATIONS +
                  ' operations. Combine related edits at a common parent and preserve all unrelated fields.'
                : error.path === null
                  ? error.code
                  : `${error.code}: ${JSON.stringify(error.path)}`;
            this.handoff = {
              kind: 'repair',
              error: diagnostic,
              previousResponse: response,
              ...alternatives,
            };
          }
        }
        throw error;
      }
    });
  }
  cancelPatch() {
    const review = this.review;
    if (review?.choices) this.handoff = { kind: 'choices', choices: review.choices };
    else if (review) review.open = false;
    this.changed();
  }
  reopenPatch() {
    if (this.handoff.kind !== 'review' || this.busy) return;
    this.error = '';
    this.handoff.open = true;
    this.changed();
  }
  confirmPatch() {
    return this.run(async () => {
      const review = this.review;
      if (!review) return;
      this.check(review.snapshot);
      if (this.document.capability === 'draft') throw new EditorError('STALE_OPERATION');
      if (review.choice) this.answer = review.choice.text;
      const appliedRequest = { request: this.request, answer: this.answer };
      const explanation = {
        summary: review.summary,
        ...(review.messageMarkdown ? { messageMarkdown: review.messageMarkdown } : {}),
      };
      const sentPrompt = this.sentPrompt;
      const wasRebase = this.activeRebase;
      this.clearHandoff();
      this.modified.pushStackElement();
      this.modified.pushEditOperations(
        [],
        [{ range: this.modified.getFullModelRange(), text: review.next }],
        () => null,
      );
      this.modified.pushStackElement();
      if (wasRebase) {
        this.versionAnchored.set(this.modified.getAlternativeVersionId(), true);
        this.activeRebase = false;
      }
      const analysis = this.analysis;
      if (analysis.ok) {
        this.lockedScope = new Set(normalizeScopeLock(analysis, this.lockedScope));
        this.appliedLocations = review.changes.map(({ path, kind, after }) => {
          const { keys, values } = analysis.source;
          let target = path;
          // A deletion has no Modified span. Jump to its nearest surviving container.
          while (target && !values.has(target)) target = target.slice(0, target.lastIndexOf('/'));
          const span = (kind === 'removed' || (after !== null && typeof after === 'object')
            ? keys.get(target)
            : values.get(target)) ?? { start: 0, end: 0 };
          return { path, kind, span };
        });
      }
      this.appliedRequest = { ...appliedRequest, ...explanation };
      this.sentPrompt = sentPrompt;
      this.handoff = { kind: 'applied', ...explanation };
    });
  }
  closeAppliedLocations() {
    this.appliedLocations = [];
    this.changed();
  }
  dismissRejection() {
    if (this.uncertain || this.needsReload || this.writing) return;
    this.awaitingUploadRepair = false;
    this.rejection = null;
    this.uploadState = 'idle';
    this.uploadError = null;
    if (this.handoff.kind === 'prompt' && this.handoff.recovery) return this.editRequest();
    this.changed();
  }
  private accept(result: UploadResult) {
    const foreignPending = this.submitted !== null && this.submitted.version === null;
    this.rejection =
      !foreignPending && this.submitted?.version === this.modified.getVersionId()
        ? (result.rejection ?? null)
        : null;
    this.uploadState = result.outcome;
    this.uploadError = null;
    if (result.outcome !== 'verified' || !result.document) return;
    if (!foreignPending) {
      this.document = result.document;
      this.original.setValue(result.document.text);
      return;
    }
    const hadChanges = this.hasTextChanges;
    this.document = result.document;
    this.replaceOriginal(result.document.text);
    if (hadChanges) {
      this.uploadState = 'conflict';
      return;
    }
    this.modified.setValue(result.document.text);
    this.lastAltVersion = this.modified.getAlternativeVersionId();
    this.versionAnchored.set(this.lastAltVersion, true);
    this.uploadState = 'idle';
  }
  upload() {
    if (!this.writable) return Promise.resolve();
    return this.run(async () => {
      const snapshot = this.capture();
      this.submitted = snapshot;
      this.rejection = null;
      this.writing = true;
      this.uploadState = 'idle';
      this.uploadError = null;
      this.changed();
      try {
        const result = await this.deps.upload(this.document.sessionId, snapshot.text);
        if (this.alive) this.accept(result);
      } catch (error) {
        if (!this.alive) return;
        const code = error instanceof ApiFailure ? error.code : null;
        if (code === 'REMOTE_DRIFT') this.uploadState = 'drift';
        else if (code === 'DOCUMENT_EXPIRED') this.uploadState = 'expired';
        else if (
          code &&
          [
            'REQUEST_INVALID',
            'REQUEST_TOO_LARGE',
            'ORIGIN_REJECTED',
            'METHOD_NOT_ALLOWED',
            'NOT_FOUND',
            'DOCUMENT_INVALID',
            'FLOW_WRITE_PROTECTED',
            'BACKUP_FAILED',
            'AUTH_REQUIRED',
            'AUTH_BUSY',
            'MICROSOFT_UNAVAILABLE',
            'INVENTORY_INVALID',
          ].includes(code)
        ) {
          this.uploadState = 'failed';
          this.uploadError = code;
        } else {
          this.uploadState = 'unknown';
          this.uploadError = code === 'UPLOAD_PENDING' ? null : code;
        }
      }
    });
  }
  reconcile(acknowledgeUnchanged?: true) {
    const { submitted } = this;
    if (this.uploadState !== 'unknown' || !submitted) return Promise.resolve();
    return this.run(async () => {
      this.uploadError = null;
      try {
        const result = await this.deps.reconcile(
          this.document.sessionId,
          submitted.text,
          acknowledgeUnchanged,
        );
        if (this.alive) this.accept(result);
      } catch (error) {
        if (!this.alive) return;
        if (error instanceof ApiFailure && error.code === 'DOCUMENT_EXPIRED')
          this.uploadState = 'expired';
        else if (error instanceof ApiFailure) this.uploadError = error.code;
        else throw error;
      }
    });
  }
  dispose() {
    this.alive = false;
    this.lastAttachment = null;
    this.clearHandoff();
    this.subscription.dispose();
  }
  setRecurrence(name: string, form: RecurrenceForm, version: number) {
    if (this.document.capability === 'draft') return Promise.resolve();
    return this.run(async () => {
      if (this.modified.getVersionId() !== version) throw new EditorError('STALE_OPERATION');
      const edit = planRecurrence(this.analysis, name, form);
      if (!edit.ok) throw new EditorError('STALE_OPERATION');
      if (!edit.changed) return;
      const start = this.modified.getPositionAt(edit.span.start);
      const end = this.modified.getPositionAt(edit.span.end);
      this.modified.pushStackElement();
      this.modified.pushEditOperations(
        [],
        [
          {
            range: {
              startLineNumber: start.lineNumber,
              startColumn: start.column,
              endLineNumber: end.lineNumber,
              endColumn: end.column,
            },
            text: edit.replacement,
          },
        ],
        () => null,
      );
      this.modified.pushStackElement();
    });
  }
}
