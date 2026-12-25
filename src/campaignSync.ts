/**
 * campaignSync.ts - "define it once, apply it to every link".
 *
 * A client often runs several campaigns (links) that are the same conversation under different trigger phrases, so the owner can tell
 * where each participant came from. This module decides WHICH parts of one campaign's conversation can be copied onto the others.
 * Identity never travels: name, trigger phrase / type, contact-name suffix, active flag, schedule, results and Twilio settings stay as they are.
 *
 * Pure functions, no I/O. The route (adminServer.ts) normalises the merged result with the same `conversationSettings` the normal save uses.
 */

import type { CampaignConversationSettings } from './storage';

type ConversationField = keyof CampaignConversationSettings;

export interface CampaignSyncSectionDef {
  label: string;
  fields: ReadonlyArray<ConversationField>;
}

/** What can be copied, grouped the way the dashboard talks about it. Every field of the conversation belongs to exactly one section. */
export const CAMPAIGN_SYNC_SECTIONS = {
  flow: {
    label: 'זרימה ושאלות (השלבים, ההמתנות וההודעות על תשובה לא תקינה)',
    fields: ['decisionFlow', 'decisionTimeoutMinutes', 'decisionTimeoutText', 'decisionTimeoutMode', 'decisionTimeoutNextStepId', 'timeoutFlowStarted', 'invalidReplyText', 'flowRecoveryText', 'allowJumpBack'],
  },
  completion: {
    label: 'הודעת סיום, קישורים, קבצים והודעות המשך',
    fields: ['replyText', 'completionLinks', 'completionFileIds', 'followupMessages'],
  },
  name: {
    label: 'בקשת שם (נוסח, זמן המתנה והודעת פתיחה)',
    fields: ['askNameEnabled', 'nameTimeoutMinutes', 'askNameText', 'preNamePromptText', 'preNamePromptAutoContinue', 'preNamePromptTimeoutMinutes'],
  },
  contactCard: {
    label: 'כרטיס איש קשר',
    fields: ['sendContactCard', 'contactCardPlacement', 'contactCardSendMode', 'contactCards', 'contactCardName', 'contactCardPhone', 'contactCardEmail', 'contactCardOrganization', 'contactCardIntroText', 'contactCardWaitForConfirmation', 'contactCardConfirmationTimeoutMinutes'],
  },
  handoff: {
    label: 'העברה לנציג אנושי',
    fields: ['humanHandoffEnabled', 'humanHandoffText', 'humanHandoffPhone'],
  },
  groupJoin: {
    label: 'הצטרפות לקבוצה',
    fields: ['groupJoinManagerPhone', 'groupJoinParticipantConfirmationText', 'groupJoinParticipantFailureText', 'groupJoinMetaTemplateName', 'groupJoinMetaTemplateLanguage', 'groupJoinMetaTemplateParams'],
  },
} as const satisfies Record<string, CampaignSyncSectionDef>;

export type CampaignSyncSection = keyof typeof CAMPAIGN_SYNC_SECTIONS;

export const CAMPAIGN_SYNC_SECTION_IDS = Object.keys(CAMPAIGN_SYNC_SECTIONS) as CampaignSyncSection[];

export function isCampaignSyncSection(value: unknown): value is CampaignSyncSection {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CAMPAIGN_SYNC_SECTIONS, value);
}

/** Valid, distinct section ids from a request body value (anything else is dropped). */
export function parseCampaignSyncSections(raw: unknown): CampaignSyncSection[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter(isCampaignSyncSection))];
}

function fieldsOf(sections: ReadonlyArray<CampaignSyncSection>): ConversationField[] {
  return sections.flatMap((section) => [...CAMPAIGN_SYNC_SECTIONS[section].fields] as ConversationField[]);
}

/**
 * `target` with the chosen sections taken from `source`. A field the source does not have is removed from the result, so the target
 * ends up exactly like the source in those sections (the caller then fills the gaps from its defaults while normalising).
 */
export function mergeSyncSections(
  target: CampaignConversationSettings,
  source: CampaignConversationSettings,
  sections: ReadonlyArray<CampaignSyncSection>,
): Partial<CampaignConversationSettings> {
  const merged: Record<string, unknown> = { ...target };
  const src = source as unknown as Record<string, unknown>;
  for (const field of fieldsOf(sections)) {
    if (src[field] === undefined) delete merged[field];
    else merged[field] = JSON.parse(JSON.stringify(src[field]));
  }
  return merged as Partial<CampaignConversationSettings>;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return '{' + entries.map(([k, v]) => JSON.stringify(k) + ':' + stableStringify(v)).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

/** Which of the chosen sections differ between two conversations (empty = applying them would change nothing). */
export function changedSyncSections(
  before: CampaignConversationSettings,
  after: CampaignConversationSettings,
  sections: ReadonlyArray<CampaignSyncSection>,
): CampaignSyncSection[] {
  const a = before as unknown as Record<string, unknown>;
  const b = after as unknown as Record<string, unknown>;
  return sections.filter((section) => CAMPAIGN_SYNC_SECTIONS[section].fields.some((field) => stableStringify(a[field]) !== stableStringify(b[field])));
}
