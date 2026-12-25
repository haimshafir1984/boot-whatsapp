/**
 * conversationState.ts
 * In-memory store for conversations that are waiting for the user's next reply.
 * The runtime timers stay in memory, while a small JSON snapshot lets the app
 * restore pending conversations after a restart/redeploy.
 */

import fs from 'fs';
import path from 'path';

export interface PendingNameConversation {
  kind: 'name';
  senderJid: string;
  senderPhone: string;
  campaignId?: string;
  campaignResultId?: string;
  replyText: string;
  completionLinks?: import('./storage').CompletionLink[];
  completionFileIds?: string[];
  sendContactCard?: boolean;
  contactCards?: import('./storage').ContactCard[];
  contactCardPlacement?: import('./storage').CampaignConversationSettings['contactCardPlacement'];
  contactCardSendMode?: import('./storage').CampaignConversationSettings['contactCardSendMode'];
  contactCardName?: string;
  contactCardPhone?: string;
  contactCardEmail?: string;
  contactCardOrganization?: string;
  contactCardIntroText?: string;
  contactCardWaitForConfirmation?: boolean;
  contactCardConfirmationTimeoutMinutes?: number;
  followupMessages: string[];
  decisionFlow: import('./storage').DecisionFlowStep[];
  humanHandoffEnabled?: boolean;
  humanHandoffText?: string;
  humanHandoffPhone?: string;
  nameTimeoutMinutes?: number;
  decisionTimeoutMinutes?: number;
  decisionTimeoutText?: string;
  decisionTimeoutMode?: 'message' | 'flow';
  decisionTimeoutNextStepId?: string;
  timeoutFlowStarted?: boolean;
  /** Suffix to append to the final contact name (" - Bot" or " - [referrer]"). */
  suffix: string;
  /** Fallback: the sender's WhatsApp pushname, used if they don't reply. */
  whatsappName: string;
  /** Timestamp when the pending state was created (ms). */
  timestamp: number;
  /** Cancel this to prevent the auto-save when the user replies in time. */
  timeoutHandle: NodeJS.Timeout;
}

export interface PendingPreNamePromptConversation {
  kind: 'pre-name-prompt';
  senderJid: string;
  senderPhone: string;
  campaignId?: string;
  campaignResultId?: string;
  replyText: string;
  completionLinks?: import('./storage').CompletionLink[];
  completionFileIds?: string[];
  sendContactCard?: boolean;
  contactCards?: import('./storage').ContactCard[];
  contactCardPlacement?: import('./storage').CampaignConversationSettings['contactCardPlacement'];
  contactCardSendMode?: import('./storage').CampaignConversationSettings['contactCardSendMode'];
  contactCardName?: string;
  contactCardPhone?: string;
  contactCardEmail?: string;
  contactCardOrganization?: string;
  contactCardIntroText?: string;
  contactCardWaitForConfirmation?: boolean;
  contactCardConfirmationTimeoutMinutes?: number;
  followupMessages: string[];
  decisionFlow: import('./storage').DecisionFlowStep[];
  humanHandoffEnabled?: boolean;
  humanHandoffText?: string;
  humanHandoffPhone?: string;
  nameTimeoutMinutes?: number;
  preNamePromptTimeoutMinutes?: number;
  askNameText: string;
  decisionTimeoutMinutes?: number;
  decisionTimeoutText?: string;
  decisionTimeoutMode?: 'message' | 'flow';
  decisionTimeoutNextStepId?: string;
  timeoutFlowStarted?: boolean;
  suffix: string;
  whatsappName: string;
  timestamp: number;
  timeoutHandle: NodeJS.Timeout;
}

export interface PendingDecisionConversation {
  kind: 'decision';
  senderJid: string;
  senderPhone?: string;
  campaignId?: string;
  campaignResultId?: string;
  flow: import('./storage').DecisionFlowStep[];
  stepId: string;
  humanHandoffEnabled?: boolean;
  humanHandoffText?: string;
  humanHandoffPhone?: string;
  decisionTimeoutMinutes?: number;
  decisionTimeoutText?: string;
  decisionTimeoutMode?: 'message' | 'flow';
  decisionTimeoutNextStepId?: string;
  /** Prevents the inactivity continuation route from running again inside itself. */
  timeoutFlowStarted?: boolean;
  timestamp: number;
  /** Cancel this to prevent stale unanswered decision prompts from staying in memory. */
  timeoutHandle?: NodeJS.Timeout;
}

export interface PendingWaitReplyConversation {
  kind: 'wait-reply';
  senderJid: string;
  senderPhone?: string;
  campaignId?: string;
  campaignResultId?: string;
  flow: import('./storage').DecisionFlowStep[];
  stepId: string;
  humanHandoffEnabled?: boolean;
  humanHandoffText?: string;
  humanHandoffPhone?: string;
  decisionTimeoutMinutes?: number;
  decisionTimeoutText?: string;
  decisionTimeoutMode?: 'message' | 'flow';
  decisionTimeoutNextStepId?: string;
  /** Prevents the inactivity continuation route from running again inside itself. */
  timeoutFlowStarted?: boolean;
  timestamp: number;
  timeoutHandle?: NodeJS.Timeout;
}
export interface PendingExpiredDecisionConversation {
  kind: 'expired-decision';
  senderJid: string;
  senderPhone?: string;
  campaignId?: string;
  campaignResultId?: string;
  flow: import('./storage').DecisionFlowStep[];
  stepId: string;
  humanHandoffEnabled?: boolean;
  humanHandoffText?: string;
  humanHandoffPhone?: string;
  decisionTimeoutMinutes?: number;
  decisionTimeoutText?: string;
  decisionTimeoutMode?: 'message' | 'flow';
  decisionTimeoutNextStepId?: string;
  timeoutFlowStarted?: boolean;
  timestamp: number;
  timeoutHandle?: NodeJS.Timeout;
}
export interface PendingContactCardConfirmationConversation {
  kind: 'contact-card-confirmation';
  senderJid: string;
  senderPhone?: string;
  campaignId?: string;
  campaignResultId?: string;
  followupMessages: string[];
  decisionFlow: import('./storage').DecisionFlowStep[];
  humanHandoffEnabled?: boolean;
  humanHandoffText?: string;
  humanHandoffPhone?: string;
  decisionTimeoutMinutes?: number;
  decisionTimeoutText?: string;
  decisionTimeoutMode?: 'message' | 'flow';
  decisionTimeoutNextStepId?: string;
  timeoutFlowStarted?: boolean;
  contactCardConfirmationTimeoutMinutes?: number;
  timestamp: number;
  timeoutHandle?: NodeJS.Timeout;
}
export interface PendingHandoffConversation {
  kind: 'handoff';
  senderJid: string;
  senderPhone?: string;
  campaignId?: string;
  campaignResultId?: string;
  humanHandoffEnabled?: boolean;
  humanHandoffText?: string;
  humanHandoffPhone?: string;
  timestamp: number;
  timeoutHandle?: NodeJS.Timeout;
}

/**
 * Blocks further processing for this sender after a message-handling failure
 * whose business-state effect could not be verified (finding 01). Unlike
 * every other kind, this one carries no timer - it is meant to persist
 * indefinitely (including across restart) until an authenticated admin
 * action explicitly resolves it (see /api/needs-review/:jid/resolve in
 * adminServer.ts, which calls conversationState.remove()).
 */
export interface HeldIncomingMessage {
  messageId?: string;
  source?: string;
  /** Best-effort text preview, length-capped - never the full raw payload. */
  bodyPreview?: string;
  timestamp: number;
  /**
   * Baileys only (it has no inbox queue that keeps the message): everything needed to process the message again once the
   * hold is released, so a released hold never silently drops a participant's message. Meta messages do not carry this -
   * their inbox item is what gets requeued.
   */
  replay?: {
    from: string;
    senderPhone?: string;
    body: string;
    isReaction?: boolean;
    hasUserSignal?: boolean;
    media?: { kind: 'image' | 'video' | 'audio' | 'document' | 'sticker' | 'media'; mimeType?: string; fileName?: string; providerMediaId?: string; providerUrl?: string };
    messageTimestamp?: number;
    displayName?: string;
  };
}

export interface PendingNeedsReviewConversation {
  kind: 'needs_review';
  senderJid: string;
  senderPhone?: string;
  campaignId?: string;
  campaignResultId?: string;
  /** Which inbound message triggered the failure, for the admin resolution UI. */
  messageId?: string;
  source?: string;
  /** Sanitized (length-capped) error summary - never the raw error object, to avoid leaking secrets into a persisted file. */
  reason: string;
  timestamp: number;
  timeoutHandle?: NodeJS.Timeout;
  /**
   * Set ONLY for a hold created because one specific outbox message has an unknown delivery outcome
   * (delivery recovery). Such a hold may be released automatically - and only by the resolution of that
   * very message. Every other needs_review hold (no `recovery`) stays admin-only, as before.
   */
  recovery?: { outboxId: string; unitId?: string };
  /**
   * Every further inbound message that arrived for this sender WHILE blocked
   * (finding 01 / R1). These are never processed automatically - an admin
   * must explicitly choose what happens to them via the resolve endpoint
   * (requeue or discard). Capped so a chatty blocked sender cannot grow this
   * unboundedly.
   */
  heldMessages?: HeldIncomingMessage[];
}

export type PendingConversation = PendingNameConversation | PendingPreNamePromptConversation | PendingDecisionConversation | PendingWaitReplyConversation | PendingExpiredDecisionConversation | PendingContactCardConfirmationConversation | PendingHandoffConversation | PendingNeedsReviewConversation;

export type PersistablePendingConversation =
  | Omit<PendingNameConversation, 'timeoutHandle'>
  | Omit<PendingPreNamePromptConversation, 'timeoutHandle'>
  | Omit<PendingDecisionConversation, 'timeoutHandle'>
  | Omit<PendingWaitReplyConversation, 'timeoutHandle'>
  | Omit<PendingExpiredDecisionConversation, 'timeoutHandle'>
  | Omit<PendingContactCardConfirmationConversation, 'timeoutHandle'>
  | Omit<PendingHandoffConversation, 'timeoutHandle'>
  | Omit<PendingNeedsReviewConversation, 'timeoutHandle'>;

export interface ConversationStateSnapshot {
  version: 1;
  savedAt: string;
  conversations: Record<string, PersistablePendingConversation>;
}

interface ConversationStatePersistenceBackend {
  loadConversationStateSnapshot(): ConversationStateSnapshot | undefined;
  /**
   * @param changedJids Exactly which conversations this call changed, so the
   * PostgreSQL backend can skip re-comparing every other one. 'all' (the
   * default) forces the full comparison, matching pre-optimization behavior.
   */
  saveConversationStateSnapshot(
    snapshot: ConversationStateSnapshot,
    changedJids: readonly string[] | 'all',
  ): void;
  /**
   * PostgreSQL mode only (row persistence, stage E / C4): the CHANGED conversations, one clone each. No full snapshot is built, no
   * full deep copy is made and no shadow file is written - the cost of a change no longer grows with the number of resident
   * conversations. `removed` are jids that no longer exist.
   */
  upsertConversationRows?(upserts: Record<string, PersistablePendingConversation>, removed: string[]): void;
  /**
   * True only in JSON mode, where the on-disk conversation-state file is the
   * sole source of truth and therefore must be written atomically. In Postgres
   * mode the DB owns the data and the file is a secondary copy — that write
   * path is left unchanged here (a fallback redesign is a separate task).
   */
  isPrimaryConversationStore?(): boolean;
}

/**
 * Rebuilds a campaign's decision flow on restore. The flow is an identical copy
 * for every conversation on the same campaign, so it is stripped before the
 * snapshot is written (see persist) and resolved back afterwards.
 */
export type DecisionFlowResolver = (campaignId: string | undefined)
  => import('./storage').DecisionFlowStep[] | undefined;

/** State kinds that carry the campaign flow under `flow`. */
const FLOW_KINDS = new Set(['decision', 'wait-reply', 'expired-decision']);
/** State kinds that carry the same list under `decisionFlow`. */
const DECISION_FLOW_KINDS = new Set(['name', 'pre-name-prompt', 'contact-card-confirmation']);

function flowFieldFor(kind: unknown): 'flow' | 'decisionFlow' | null {
  if (typeof kind !== 'string') return null;
  if (FLOW_KINDS.has(kind)) return 'flow';
  if (DECISION_FLOW_KINDS.has(kind)) return 'decisionFlow';
  return null;
}

class ConversationStateManager {
  private readonly map = new Map<string, PendingConversation>();
  /**
   * normalizedPhone -> jids that share it, in insertion order. Lets findByPhone
   * skip the full-map scan while preserving its exact semantics: it returned the
   * first matching conversation in insertion order, so we return the first jid in
   * this Set (Set keeps insertion order like Map). Every mutator of `map` keeps
   * this in sync via reindexPhone / unindexPhone.
   */
  private readonly phoneIndex = new Map<string, Set<string>>();
  private filePath = '';
  private backend?: ConversationStatePersistenceBackend;
  private hydrationComplete = false;

  set(jid: string, state: PendingConversation): void {
    this.clearTimer(this.map.get(jid));
    this.reindexPhone(jid, state.senderPhone);
    this.map.set(jid, state);
    this.persist([jid]);
  }

  get(jid: string): PendingConversation | undefined {
    return this.map.get(jid);
  }

  /**
   * Keep the last recoverable state while a reply is being processed, but stop
   * its timeout. The next successfully-sent step replaces it; a failed send
   * leaves the previous question available for a safe retry.
   */
  pause(jid: string): boolean {
    const state = this.map.get(jid);
    if (!state) return false;
    this.clearTimer(state);
    state.timestamp = Date.now();
    (state as PendingConversation & { timeoutHandle?: NodeJS.Timeout }).timeoutHandle = undefined;
    // pause() does not change senderPhone today, but keep the index in sync so a
    // future change here cannot silently desync it.
    this.reindexPhone(jid, state.senderPhone);
    this.map.set(jid, state);
    this.persist([jid]);
    return true;
  }

  findByPhone(phone: string | undefined): PendingConversation | undefined {
    const normalized = normalizePhone(phone);
    if (!normalized) return undefined;
    const jids = this.phoneIndex.get(normalized);
    if (!jids) return undefined;
    const firstJid = jids.values().next().value;
    return firstJid ? this.map.get(firstJid) : undefined;
  }

  /** Every sender currently blocked pending admin review (finding 01). Used by the admin dashboard/endpoint. */
  listNeedsReview(): Array<{ jid: string; state: PendingNeedsReviewConversation }> {
    const results: Array<{ jid: string; state: PendingNeedsReviewConversation }> = [];
    for (const [jid, state] of this.map.entries()) {
      if (state.kind === 'needs_review') results.push({ jid, state });
    }
    return results;
  }

  /**
   * True when `jidOrPhone` (either a jid or a bare/prefixed phone string) is
   * currently blocked pending admin review. Used by the Outbox dispatcher and
   * the service-bot follow-up dispatcher (R4) to hold back automatic sends
   * for a sender that is under review, without touching or losing the queued
   * work itself.
   */
  /** The needs_review hold of a sender, if any (by jid or phone). */
  getNeedsReview(jidOrPhone: string | undefined): PendingNeedsReviewConversation | undefined {
    if (!jidOrPhone) return undefined;
    const direct = this.map.get(jidOrPhone);
    if (direct?.kind === 'needs_review') return direct;
    const byPhone = this.findByPhone(jidOrPhone);
    return byPhone?.kind === 'needs_review' ? byPhone : undefined;
  }

  isHeldForReview(jidOrPhone: string | undefined): boolean {
    if (!jidOrPhone) return false;
    const direct = this.map.get(jidOrPhone);
    if (direct?.kind === 'needs_review') return true;
    const byPhone = this.findByPhone(jidOrPhone);
    return byPhone?.kind === 'needs_review';
  }

  /**
   * Records a further inbound message that arrived for an already-blocked
   * sender (R1), and persists the block synchronously (via the same path as
   * set()) so the durable snapshot always reflects every message the sender
   * is owed a decision about - not just the one that triggered the block.
   * Capped at 50 entries (oldest dropped first) so a chatty blocked sender
   * cannot grow the snapshot without bound.
   */
  appendHeldMessage(jid: string, entry: HeldIncomingMessage): boolean {
    const state = this.map.get(jid);
    if (!state || state.kind !== 'needs_review') return false;
    const list = [...(state.heldMessages ?? []), entry];
    state.heldMessages = list.length > 50 ? list.slice(list.length - 50) : list;
    this.persist([jid]);
    return true;
  }

  remove(jid: string): void {
    const existing = this.map.get(jid);
    this.clearTimer(existing);
    if (existing) this.unindexPhone(jid, existing.senderPhone);
    this.map.delete(jid);
    this.persist([jid]);
  }

  /**
   * Drops every pending conversation for a phone number, regardless of kind
   * or how close its own timeout is. Used when a fresh trigger message from
   * this phone (possibly for a different campaign, or on another client
   * sharing the same Meta number) makes any older pending conversation moot -
   * the sender has moved on, so it should stop being a candidate for future
   * replies immediately rather than waiting for its own timeout.
   */
  removeByPhone(phone: string | undefined): number {
    const normalized = normalizePhone(phone);
    if (!normalized) return 0;
    const touched: string[] = [];
    for (const [jid, state] of this.map.entries()) {
      if (normalizePhone(state.senderPhone) !== normalized) continue;
      this.clearTimer(state);
      this.unindexPhone(jid, state.senderPhone);
      this.map.delete(jid);
      touched.push(jid);
    }
    if (touched.length) this.persist(touched);
    return touched.length;
  }

  countByCampaign(campaignId: string): number {
    let count = 0;
    for (const state of this.map.values()) if (state.campaignId === campaignId) count += 1;
    return count;
  }

  removeByCampaign(campaignId: string): number {
    const touched: string[] = [];
    for (const [jid, state] of this.map.entries()) {
      if (state.campaignId !== campaignId) continue;
      this.clearTimer(state);
      this.unindexPhone(jid, state.senderPhone);
      this.map.delete(jid);
      touched.push(jid);
    }
    if (touched.length) this.persist(touched);
    return touched.length;
  }

  size(): number {
    return this.map.size;
  }

  /**
   * Test-only introspection. `__debugEntriesForTest` lists conversations in live
   * insertion order so a test can run the pre-index full scan as an oracle
   * against findByPhone(); `__debugPhoneIndexForTest` exposes the index itself
   * for leak checks (no empty Sets, no stale jids). Not used by production code.
   */
  __debugEntriesForTest(): Array<{ jid: string; senderPhone: string | undefined }> {
    return [...this.map.entries()].map(([jid, state]) => ({ jid, senderPhone: state.senderPhone }));
  }

  __debugPhoneIndexForTest(): Array<{ phone: string; jids: string[] }> {
    return [...this.phoneIndex.entries()].map(([phone, jids]) => ({ phone, jids: [...jids] }));
  }

  configurePersistence(filePath: string, backend?: ConversationStatePersistenceBackend): void {
    this.filePath = filePath;
    this.backend = backend;
  }

  /**
   * True when the database owns the data (PostgreSQL) AND the backend can persist single rows. Then: rows only, restore from the
   * database only (never from a leftover file), no shadow file. JSON mode (the file IS the data) is unchanged.
   */
  private get rowsMode(): boolean {
    return typeof this.backend?.upsertConversationRows === 'function' && this.backend.isPrimaryConversationStore?.() !== true;
  }

  /** Test-only: forget every in-memory conversation (simulates a fresh process before restore()). */
  __resetForTest(): void {
    for (const state of this.map.values()) this.clearTimer(state);
    this.map.clear();
    this.phoneIndex.clear();
    this.hydrationComplete = false;
  }

  restore(
    schedule: (jid: string, state: PersistablePendingConversation) => NodeJS.Timeout | undefined,
    resolveDecisionFlow?: DecisionFlowResolver,
  ): number {
    try {
      // PostgreSQL: the database rows are the only source; a stale leftover file must never resurrect conversations.
      const parsed = this.backend?.loadConversationStateSnapshot()
        ?? (this.rowsMode ? undefined : this.readSnapshotFile());
      if (!parsed) {
        this.hydrationComplete = true;
        return 0;
      }
      const entries = Object.entries(parsed.conversations ?? {});
      const dropped: string[] = [];   // rows that are not restorable (unknown kind / no timer): removed from the database, as the full rewrite used to do
      for (const [jid, state] of entries) {
        if (!state || typeof state !== 'object') { dropped.push(jid); continue; }
        if (state.kind !== 'name' && state.kind !== 'pre-name-prompt' && state.kind !== 'decision' && state.kind !== 'wait-reply' && state.kind !== 'expired-decision' && state.kind !== 'contact-card-confirmation' && state.kind !== 'handoff' && state.kind !== 'needs_review') { dropped.push(jid); continue; }
        const hydrated = hydrateDecisionFlow(state, resolveDecisionFlow);
        const timeoutHandle = schedule(jid, hydrated);
        // needs_review deliberately has no timer (it must survive until an
        // admin resolves it, not expire) - schedule() returns undefined for
        // it by design, so it must not be treated as "nothing to restore".
        if (!timeoutHandle && state.kind !== 'needs_review') { dropped.push(jid); continue; }
        // restore() writes straight to `map` instead of going through set(), so
        // build the phone index here too - otherwise it stays empty after every
        // restart until a fresh message touches each conversation, which is the
        // original full-scan fallback all over again.
        this.reindexPhone(jid, (hydrated as { senderPhone?: string }).senderPhone);
        this.map.set(jid, { ...hydrated, timeoutHandle } as PendingConversation);
      }
      this.hydrationComplete = true;
      if (this.rowsMode) {
        if (dropped.length) this.backend!.upsertConversationRows!({}, dropped);
      } else {
        this.persist();
      }
      return this.map.size;
    } catch (err) {
      console.warn('Could not restore conversation state:', err);
      this.hydrationComplete = true;
      return 0;
    }
  }

  /**
   * Reads the on-disk snapshot, falling back to the .bak copy if the main file
   * is missing or truncated (e.g. a crash mid-write before atomic writes existed,
   * or a .tmp that never got renamed). Returns undefined when nothing parses.
   */
  private readSnapshotFile(): Partial<ConversationStateSnapshot> | undefined {
    if (!this.filePath) return undefined;
    for (const candidate of [this.filePath, `${this.filePath}.bak`]) {
      if (!fs.existsSync(candidate)) continue;
      try {
        return JSON.parse(fs.readFileSync(candidate, 'utf-8')) as Partial<ConversationStateSnapshot>;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`Conversation state file ${candidate} is unreadable (${message}); trying fallback.`);
      }
    }
    return undefined;
  }

  private clearTimer(state: PendingConversation | undefined): void {
    if (state?.timeoutHandle) {
      clearTimeout(state.timeoutHandle);
    }
  }

  /**
   * Points `jid` at its current normalized phone in phoneIndex, dropping any
   * stale entry under the phone it was previously indexed by. Call before
   * writing the new state into `map` (or right after, for restore()).
   *
   * A no-op when the phone is unchanged: Set.add on a member already present
   * does not move it, but unindexPhone-then-add (delete + re-add) does - so
   * unconditionally reindexing on every set()/pause() refresh of an existing
   * jid would silently reorder that phone's Set on every conversation-step
   * update, diverging from the original full-scan's order (Map.set on an
   * existing key never moves it). Two jids sharing a phone is rare, but a
   * refresh of one of them while the sibling still exists is not - it is
   * exactly what happens on every normal flow-step transition.
   *
   * When an EXISTING jid's phone actually changes, a plain append to the new
   * phone's Set is wrong: it would place `jid` after every jid already on that
   * phone, even if `jid` was inserted into `map` earlier than some of them. The
   * old full scan always returned the first match in `map`'s own insertion
   * order, independent of when each entry acquired its current phone - so the
   * target phone's Set must be rebuilt from a fresh scan to preserve that.
   * A real phone reassignment on an existing jid is rare (unlike a same-phone
   * refresh, which is the hot path this index exists to avoid scanning on), so
   * an O(n) rebuild here does not reintroduce the cost this fix removes.
   */
  private reindexPhone(jid: string, phone: string | undefined): void {
    const existing = this.map.get(jid);
    const normalized = normalizePhone(phone);
    if (existing && normalizePhone(existing.senderPhone) === normalized) return;
    if (existing) this.unindexPhone(jid, existing.senderPhone);
    if (!normalized) return;
    if (existing) {
      this.rebuildPhoneIndexEntryForReassignment(normalized, jid);
      return;
    }
    // A brand-new jid is, by definition, being appended to the end of map's own
    // insertion order too, so appending it to the end of its phone's Set is
    // already correct - no rebuild needed.
    let jids = this.phoneIndex.get(normalized);
    if (!jids) {
      jids = new Set();
      this.phoneIndex.set(normalized, jids);
    }
    jids.add(jid);
  }

  /**
   * Rebuilds `normalizedPhone`'s Set from `map`'s actual insertion order, for
   * the rare case where an existing jid is being reassigned to this phone.
   * `jid`'s own entry in `map` still holds its OLD phone at this point (this is
   * called before `map.set` writes the new state) - its position in `map`'s
   * iteration order is what matters here, not its stale phone value, so `jid`
   * is force-included alongside every entry whose CURRENT phone already
   * matches.
   */
  private rebuildPhoneIndexEntryForReassignment(normalizedPhone: string, jid: string): void {
    const ordered: string[] = [];
    for (const [mapJid, state] of this.map.entries()) {
      if (mapJid === jid || normalizePhone(state.senderPhone) === normalizedPhone) {
        ordered.push(mapJid);
      }
    }
    this.phoneIndex.set(normalizedPhone, new Set(ordered));
  }

  private unindexPhone(jid: string, phone: string | undefined): void {
    const normalized = normalizePhone(phone);
    if (!normalized) return;
    const jids = this.phoneIndex.get(normalized);
    if (!jids) return;
    jids.delete(jid);
    if (jids.size === 0) this.phoneIndex.delete(normalized); // don't leak empty Sets
  }

  /**
   * @param changedJids The conversations this call actually changed. Every
   * mutator names them, so the PostgreSQL sync compares only those instead of
   * scanning all pending conversations - measured at 47.5ms per change with
   * ~1,200 conversations in state, on every single step transition.
   * 'all' keeps the full scan for bulk paths such as restore().
   */
  private persist(changedJids: readonly string[] | 'all' = 'all'): void {
    if (this.rowsMode && this.hydrationComplete) {
      // PostgreSQL: ONLY the changed rows. No snapshot of every conversation, no full deep copy, no synchronous shadow-file write.
      try {
        const upserts: Record<string, PersistablePendingConversation> = {};
        const removed: string[] = [];
        for (const jid of changedJids === 'all' ? [...this.map.keys()] : changedJids) {
          const state = this.map.get(jid);
          if (!state) { removed.push(jid); continue; }
          const { timeoutHandle: _timeoutHandle, ...persistable } = state;
          upserts[jid] = JSON.parse(JSON.stringify(stripDecisionFlow(persistable))) as PersistablePendingConversation;   // a clone of ONE conversation
        }
        this.backend!.upsertConversationRows!(upserts, removed);
      } catch (err) {
        console.warn('Could not persist conversation state:', err);
      }
      return;
    }
    if (!this.filePath || !this.hydrationComplete) return;
    try {
      const dir = path.dirname(this.filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const conversations: Record<string, PersistablePendingConversation> = {};
      for (const [jid, state] of this.map.entries()) {
        const { timeoutHandle: _timeoutHandle, ...persistable } = state;
        // The campaign flow is an identical copy in every conversation on the
        // same campaign and dominates the snapshot (measured ~7.0 KB of a
        // ~7.6 KB conversation - 13 MB across ~1,200 live conversations).
        // persist() runs synchronously on every conversation change, so that
        // size is paid as event-loop blocking on each step transition.
        // It is rebuilt from the campaign in restore(), so it is not stored.
        conversations[jid] = stripDecisionFlow(persistable);
      }
      const snapshot: ConversationStateSnapshot = {
        version: 1,
        savedAt: new Date().toISOString(),
        conversations,
      };
      this.backend?.saveConversationStateSnapshot(snapshot, changedJids);
      if (this.filePath) {
        const json = JSON.stringify(snapshot, null, 2);
        if (this.backend?.isPrimaryConversationStore?.() === true) {
          // JSON mode: the file is the only source of truth. Write to a temp
          // file, keep the previous good copy as .bak, then rename over — a
          // crash mid-write can no longer leave a truncated file with nothing
          // to fall back to. Mirrors storage.ts / metaGatewayInbox.ts.
          const tempPath = `${this.filePath}.tmp`;
          const backupPath = `${this.filePath}.bak`;
          fs.writeFileSync(tempPath, json, 'utf-8');
          if (fs.existsSync(this.filePath)) fs.copyFileSync(this.filePath, backupPath);
          fs.renameSync(tempPath, this.filePath);
        } else {
          // Postgres mode (or a synthetic test backend): DB is the source of
          // truth, this file is a secondary copy. Left as a plain write on
          // purpose — see docs/safety-speed-deploy-plan-2026-09-02.md B.3.
          fs.writeFileSync(this.filePath, json, 'utf-8');
        }
      }
    } catch (err) {
      // JSON mode: the file IS the source of truth, so a write failure here
      // means the caller's state change is not actually durable - it must
      // reach the processing flow (handleIncomingWhatsAppMessage's classified
      // failure handling), not vanish as a warning. Postgres mode: this file
      // is only a secondary copy while PostgreSQL is the real source of
      // truth, so a failure here can stay a warning (finding 01).
      if (this.backend?.isPrimaryConversationStore?.() === true) {
        throw err;
      }
      console.warn('Could not persist conversation state:', err);
    }
  }
}

function normalizePhone(phone: string | undefined): string {
  return String(phone ?? '').replace(/\D/g, '');
}

/** Drops the campaign flow from a conversation before it is written to disk/Postgres. */
function stripDecisionFlow(state: PersistablePendingConversation): PersistablePendingConversation {
  const field = flowFieldFor((state as { kind?: unknown }).kind);
  if (!field) return state;
  const lean = { ...(state as unknown as Record<string, unknown>) };
  delete lean[field];
  return lean as unknown as PersistablePendingConversation;
}

/**
 * Puts the campaign flow back after a restore. Snapshots written before this
 * optimization still carry their own copy and are left untouched. When the
 * campaign is gone (deleted, or its flow emptied) the conversation is restored
 * with an empty flow: every reader already treats "step not found" as a stale
 * conversation and ends it cleanly, which is the correct outcome here too.
 */
function hydrateDecisionFlow(
  state: PersistablePendingConversation,
  resolve?: DecisionFlowResolver,
): PersistablePendingConversation {
  const field = flowFieldFor((state as { kind?: unknown }).kind);
  if (!field) return state;
  const raw = state as unknown as Record<string, unknown>;
  const existing = raw[field];
  if (Array.isArray(existing) && existing.length) return state;
  const campaignId = typeof raw.campaignId === 'string' ? raw.campaignId : undefined;
  const resolved = resolve?.(campaignId);
  return { ...raw, [field]: Array.isArray(resolved) ? resolved : [] } as unknown as PersistablePendingConversation;
}

export const conversationState = new ConversationStateManager();
