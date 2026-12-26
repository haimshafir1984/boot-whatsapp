/**
 * adminServer.ts
 * Express server for the admin dashboard.
 * Serves static files and exposes a REST API for settings and campaigns.
 */

import { mountVcfLinkRoutes } from './vcfLink';
import { decideGatewayButton, interactiveReplyId, loadGatewayButtonKeys, loadClientButtonKeys, verifyClientButton } from './buttonVerify';
import { deriveRouteKey, isV1ButtonId } from './buttonToken';
import { buttonLeaseValidUntil, grantButtonLease, leasePushIntervalMs, leaseTtlMs } from './buttonLease';
import { changedSyncSections, mergeSyncSections, parseCampaignSyncSections, CAMPAIGN_SYNC_SECTIONS } from './campaignSync';
import { buildCostReport, computeMessageUsage, costFilePeriods, readUsagePrices, type ClientUsageInput, type MessageUsage } from './messageUsage';
import { ButtonReadinessReport, buttonIssuanceEnabled, buttonReadinessReport, oversizedButtonOptions, routeKeyFingerprint } from './buttonIssuer';
import express from 'express';
import { hasCampaignWork, stopCampaignWork } from './campaignWork';
import ExcelJS from 'exceljs';
import { addFriendlyReportSheets } from './campaignFriendlyReport';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import {
  Storage,
  AdminSettings,
  Campaign,
  CampaignConversationSettings,
  CampaignEvent,
  CampaignResult,
  CompletionLink,
  DecisionFlowOption,
  DecisionFlowStep,
  ServiceBotConfig,
  TwilioTemplateDraft,
} from './storage';
import { validateServiceBotConfig } from './serviceBot';
import { config } from './config';
import { botState } from './botState';
import { resetAndStartWhatsAppBot, startWhatsAppBot, stopWhatsAppBot } from './whatsappLifecycle';
import {
  isGoogleConnected,
  getGoogleAuthUrl,
  handleGoogleCallback,
  disconnectGoogle,
  getGoogleRelayReturnUrl,
} from './googleContacts';
import { createAccessControl } from './accessControl';
import { createMetaSignatureVerifier } from './metaWebhookSignature';
import { ManagedClient, MetaOnboardingStatus, OwnerStorage } from './ownerStorage';
import { DokployProvisioner } from './dokployProvisioner';
import {
  detectMetaOnboardingPath,
  discoverMetaDedicatedPhoneNumberId,
  exchangeMetaEmbeddedSignupCode,
  generateMetaRegistrationPin,
  getMetaPhoneNumberDetails,
  hashConnectLinkToken,
  generateConnectLinkToken,
  META_CONNECT_LINK_TTL_MS,
  registerMetaPhoneNumber,
  subscribeMetaWabaApp,
  syncMetaSmbAppData,
  validateConnectLinkToken,
  verifyMetaEmbeddedSignupToken,
} from './metaEmbeddedSignup';
import { conversationState } from './conversationState';
import { getFlowHealthSnapshot, handleIncomingWhatsAppMessage, hasResumableRun, holdSenderForAmbiguousInbox, isStoppedQuestion, repeatableWindowCampaignId, SenderHeldForReviewError } from './messageFlow';
import { detectTrigger } from './triggerDetector';
import { redactSecrets } from './secretRedaction';
import { TwilioProvider } from './providers/TwilioProvider';
import { MetaCloudProvider, prewarmMetaMedia } from './providers/MetaCloudProvider';
import { IncomingWhatsAppMessage } from './types/whatsapp';
import { getTwilioEvents, recordTwilioEvent } from './twilioEvents';
import { isMetaAuthError, notifySystemAlert, systemAlertEmailConfigured, SystemAlert, testSystemAlertEmail } from './systemAlerts';
import { getPairingCodeBlockedUntil, pairingCodeRateLimitMessage } from './pairingRateLimit';
import { getEventLoopLagSnapshot, startEventLoopLagMonitor } from './eventLoopLag';
import {
  defaultMetaCampaignEndAt,
  metaCampaignReservesTrigger,
  normalizeMetaTrigger,
  selectMetaRouteCandidate,
} from './metaCampaignRouting';
import {
  AsyncExpiringCache,
  META_CAMPAIGN_CACHE_TTL_MS,
  decideMetaFallbackRoute,
  groupMetaItemsBySender,
  createSenderDrainer,
  metaPayloadSenderKey,
  retryTransientMetaOperation,
  splitMetaWebhookMessages,
  splitMetaWebhookStatuses,
} from './metaGatewayReliability';

import { createInboxStore, DisabledInboxStore, InboxStore, PostgresInboxStore, StoredInboxItem } from './inbox/store';
import { readInboxConfig } from './inbox/config';
import { runWithInboundOutcome } from './inboundOutcome';
import { MetaStatusQueue, StatusQueueItem, statusDedupeKey } from './metaStatusQueue';
import { DeliveryRecoveryRelease } from './deliveryRecovery';
import { deliveryRecoveryBus } from './deliveryRecoveryBus';
import { findAutoAdvanceCycleStepIds } from './flowCycles';
interface TwilioGatewaySession {
  from: string;
  clientId: string;
  campaignId: string;
  updatedAt: string;
}

export interface MetaGatewayRoute extends Campaign {
  routeKind: 'campaign' | 'service_bot';
}

const SERVICE_BOT_META_ROUTE_ID = '__service_bot__';

function serviceBotMetaRouteId(botId: string): string {
  return botId === 'service-bot-main' ? SERVICE_BOT_META_ROUTE_ID : `${SERVICE_BOT_META_ROUTE_ID}:${botId}`;
}

export function preferCampaignMetaRoutes<T extends {
  clientId: string;
  triggerText: string;
  campaign: Pick<MetaGatewayRoute, 'routeKind'>;
}>(candidates: T[]): T[] {
  return candidates.filter((candidate) =>
    candidate.campaign.routeKind !== 'service_bot'
    || !candidates.some((other) =>
      other.clientId === candidate.clientId
      && other.triggerText === candidate.triggerText
      && other.campaign.routeKind === 'campaign'));
}

export function campaignsToMetaGatewayRoutes(campaigns: Campaign[]): MetaGatewayRoute[] {
  return campaigns.map((campaign) => ({ ...campaign, routeKind: 'campaign' }));
}

export function buildMetaGatewayRoutes(storage: Storage, serviceBotFeatureEnabled = config.CLIENT_SERVICE_BOT_ENABLED): MetaGatewayRoute[] {
  const routes = campaignsToMetaGatewayRoutes(storage.getCampaigns());
  if (!serviceBotFeatureEnabled) return routes;
  for (const serviceBot of storage.getServiceBots().slice().reverse()) {
    if (!serviceBot.enabled || !serviceBot.triggerText.trim() || !validateServiceBotConfig(serviceBot).ok) continue;
    routes.push({
      id: serviceBotMetaRouteId(serviceBot.id),
      name: serviceBot.name || 'Service Bot',
      triggerType: 1,
      triggerPhrase: serviceBot.triggerText.trim(),
      suffix: '',
      active: true,
      runtimeStatus: 'active',
      routeKind: 'service_bot',
    });
  }
  return routes;
}

interface MetaPendingRouteResponse {
  activeWork?: boolean;
  pending: boolean;
  campaignId?: string;
  kind?: string;
  timestamp?: number;
  /** Not a pending conversation: this client has a repeatable button this sender may still tap shortly after her flow ended. */
  repeatWindowCampaignId?: string;
  /** This client holds a current, not replaced run of the sender inside the 24 hour recovery window (see hasResumableRun). */
  resumable?: boolean;
  /** What this client can do for the gateway (see CLIENT_FLEET_CAPABILITIES). Absent on clients that predate it. */
  capabilities?: string[];
}

/**
 * Capabilities a client reports in meta-pending-route. The gateway needs ALL clients of the shared number to have them before it relies on
 * them: a client without them cannot say "she still has a run here" and would leave an old run eligible for resumption.
 *   resumable-v1          reports `resumable` for a sender
 *   durable-supersede-v1  meta-clear-pending marks her runs as replaced and saves that BEFORE it answers `cancelled`
 */
export const CLIENT_FLEET_CAPABILITIES = ['resumable-v1', 'durable-supersede-v1'] as const;

const fleetCapabilityWarnedAt = new Map<string, number>();
/**
 * With META_RESUMABLE_HANDOVER=1 the gateway relies on EVERY client of the shared number to report resumable runs and to cancel durably.
 * Returns the clients that do not report both capabilities: one that answered without them, or one that predates the endpoint (404, no
 * answer recorded). A non-target client whose live check FAILED is not listed here: the blind cancel (and its fail-closed retry) covers it.
 */
function clientsLackingFleetCapabilities(
  clients: ManagedClient[],
  pendingByClient: Map<string, MetaPendingRouteResponse>,
  failedCheck: Map<string, ManagedClient>,
  targetClientId: string,
): ManagedClient[] {
  return clients.filter((client) => {
    // A failed check of any OTHER client is covered by the blind cancel (which must return cancelled:true). The TARGET is never cancelled,
    // so if its own check failed nothing confirms its capabilities: it counts as lacking and the trigger is held back.
    if (failedCheck.has(client.id)) return client.id === targetClientId;
    const reported = pendingByClient.get(client.id)?.capabilities;
    return !Array.isArray(reported) || !CLIENT_FLEET_CAPABILITIES.every((capability) => reported.includes(capability));
  });
}

/** Log line for the above, at most once a minute for the same set of clients. */
function logFleetLackingCapabilities(lacking: ManagedClient[], total: number): void {
  const now = Date.now();
  const ids = lacking.map((client) => client.id).sort().join(',');
  if (now - (fleetCapabilityWarnedAt.get(ids) ?? 0) < 60_000) return;
  fleetCapabilityWarnedAt.set(ids, now);
  if (fleetCapabilityWarnedAt.size > 50) fleetCapabilityWarnedAt.delete(fleetCapabilityWarnedAt.keys().next().value as string);
  console.warn('[META_RESUMABLE_HANDOVER_FLEET_INCOMPLETE]', `lacking=${lacking.length}/${total}`, ids);
}

interface MetaRoutingSnapshotResponse {
  routes: MetaGatewayRoute[];
  pendingRoute: MetaPendingRouteResponse;
}

function localMetaPendingRoute(storage: Storage, phone: string): MetaPendingRouteResponse {
  const pending = conversationState.findByPhone(phone);
  // 'expired-decision' is kept around only to let a one-shot inactivity
  // continuation run once; the sender is no longer actively expected to
  // reply, so it must not keep winning future cross-client routing forever.
  //
  // R5: a needs_review hold must count as "pending" here even when it has no
  // campaignId (e.g. a failure before any campaign was ever matched) - the
  // whole point is that THIS client still owns the sender and must keep
  // receiving their messages (to record them into heldMessages) rather than
  // the gateway treating a reply as no_match and trying other clients.
  if (pending && pending.kind !== 'expired-decision' && (pending.campaignId || pending.kind === 'needs_review')) {
    return { pending: true, campaignId: pending.campaignId, kind: pending.kind, timestamp: pending.timestamp };
  }
  const serviceBotSession = storage.getServiceBotSession(phone);
  const serviceBot = serviceBotSession
    ? storage.getServiceBots().find((item) => item.id === serviceBotSession.botId && item.enabled)
    : undefined;
  return serviceBotSession && serviceBot
    ? {
      pending: true,
      campaignId: serviceBotMetaRouteId(serviceBot.id),
      kind: 'service-bot',
      timestamp: new Date(serviceBotSession.updatedAt).getTime(),
    }
    : { pending: false };
}

interface TwilioGatewaySessionStore {
  get(from: string): TwilioGatewaySession | null;
  set(session: TwilioGatewaySession): void;
  delete(from: string): void;
}

const TWILIO_GATEWAY_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RECENT_TWILIO_MESSAGE_LIMIT = 500;
const recentTwilioMessageIds = new Map<string, number>();

function rememberTwilioMessage(id: string): boolean {
  const cleanId = id.trim();
  if (!cleanId) return false;
  if (recentTwilioMessageIds.has(cleanId)) return true;
  recentTwilioMessageIds.set(cleanId, Date.now());
  if (recentTwilioMessageIds.size > RECENT_TWILIO_MESSAGE_LIMIT) {
    const oldest = [...recentTwilioMessageIds.entries()]
      .sort((a, b) => a[1] - b[1])
      .slice(0, recentTwilioMessageIds.size - RECENT_TWILIO_MESSAGE_LIMIT);
    for (const [oldId] of oldest) recentTwilioMessageIds.delete(oldId);
  }
  return false;
}

function normalizeGatewayPhone(value: string): string {
  return value.replace(/^whatsapp:/i, '').replace(/[^\d+]/g, '').replace(/^\+/, '');
}

/**
 * docs/gateway-dedicated-number-scope-plan-2026-10-13.md section 4.1: the one scope rule used by
 * trigger-uniqueness checking (inspectMetaTriggerAvailability), inbound gateway routing
 * (routeMetaGatewayInbound) and delivery-status fan-out (statusTargetClients) - one rule, not
 * three that could silently drift apart. A client with its own metaPhoneNumberId that differs
 * from the shared admin number (config.META_PHONE_NUMBER_ID) is scoped to that number; every
 * other client - including one with no metaPhoneNumberId at all, or when the shared number is not
 * configured - is 'shared'. That is exactly how every one of today's 11 shared-number clients is
 * already stored, so this rule changes nothing about their group.
 */
export function metaPhoneScope(client: Pick<ManagedClient, 'metaPhoneNumberId'>): string {
  const phoneNumberId = String(client.metaPhoneNumberId || '').trim();
  const sharedMetaPhoneNumberId = String(config.META_PHONE_NUMBER_ID || '').trim();
  if (phoneNumberId && (!sharedMetaPhoneNumberId || phoneNumberId !== sharedMetaPhoneNumberId)) {
    return `phone:${phoneNumberId}`;
  }
  return 'shared';
}

function normalizeGatewayText(value: string): string {
  return normalizeMetaTrigger(value);
}

/**
 * Meta sends replies to modern interactive messages under `interactive`, but
 * replies to legacy reply-buttons under `button`. Always prefer the payload
 * / id because it is stable even when WhatsApp truncates the visible title.
 */
export function getMetaInboundBody(message: any): string {
  const candidates = [
    message?.text?.body,
    message?.interactive?.button_reply?.id,
    message?.interactive?.list_reply?.id,
    message?.interactive?.button_reply?.title,
    message?.interactive?.list_reply?.title,
    message?.button?.payload,
    message?.button?.text,
    message?.button_reply?.id,
    message?.button_reply?.title,
    message?.list_reply?.id,
    message?.list_reply?.title,
    message?.reply?.id,
    message?.reply?.title,
  ];
  for (const candidate of candidates) {
    const body = String(candidate ?? '').trim();
    if (body) return body;
  }
  return '';
}

export function isMetaButtonReply(message: any): boolean {
  const type = String(message?.type ?? '').trim().toLowerCase();
  const interactiveType = String(message?.interactive?.type ?? '').trim().toLowerCase();
  return type === 'button'
    || type === 'interactive'
    || interactiveType === 'button_reply'
    || interactiveType === 'list_reply'
    || Boolean(message?.button || message?.button_reply || message?.list_reply || message?.reply);
}

function twilioMediaSecret(): string {
  return config.TWILIO_WEBHOOK_TOKEN || config.TWILIO_AUTH_TOKEN;
}

function signTwilioMediaFilename(filename: string): string {
  return crypto.createHmac('sha256', twilioMediaSecret()).update(filename).digest('hex');
}

function twilioMediaTokenMatches(filename: string, provided: unknown): boolean {
  const token = typeof provided === 'string' ? provided.trim() : '';
  const secret = twilioMediaSecret();
  if (!secret || !token) return false;
  const expected = signTwilioMediaFilename(filename);
  const left = Buffer.from(token);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function createTwilioGatewaySessionStore(filePath: string): TwilioGatewaySessionStore {
  const load = (): Record<string, TwilioGatewaySession> => {
    try {
      if (!fs.existsSync(filePath)) return {};
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  };
  let sessions = load();

  const persist = () => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(sessions, null, 2), 'utf8');
  };
  const prune = () => {
    const cutoff = Date.now() - TWILIO_GATEWAY_SESSION_TTL_MS;
    let changed = false;
    for (const [key, session] of Object.entries(sessions)) {
      if (new Date(session.updatedAt).getTime() < cutoff) {
        delete sessions[key];
        changed = true;
      }
    }
    if (changed) persist();
  };

  return {
    get(from: string) {
      prune();
      return sessions[normalizeGatewayPhone(from)] ?? null;
    },
    set(session: TwilioGatewaySession) {
      prune();
      sessions[normalizeGatewayPhone(session.from)] = { ...session, from: normalizeGatewayPhone(session.from) };
      persist();
    },
    delete(from: string) {
      const key = normalizeGatewayPhone(from);
      if (!(key in sessions)) return;
      delete sessions[key];
      persist();
    },
  };
}

interface OwnerClientSummary {
  reachable: boolean;
  error?: string;
  campaignCount: number;
  activeCampaigns: number;
  endedCampaigns: number;
  savedContacts: number;
  pendingContacts: number;
  failedContacts: number;
  whatsappReady: boolean;
  whatsappShouldRun: boolean;
  whatsappLifecycle?: string;
  whatsappListeningReason?: string;
  whatsappRequestedProvider?: string;
  whatsappActualProvider?: string;
  whatsappProviderFallbackReason?: string;
  connectedPhone?: string;
  googleConnected: boolean;
  serviceExpired?: boolean;
  serviceExpiresAt?: string;
  campaigns: Array<{
    id: string;
    name: string;
    active: boolean;
    runtimeStatus?: string;
    triggerPhrase?: string;
    startAt?: string;
    endAt?: string;
    total: number;
    saved: number;
    pending: number;
    failed: number;
    awaitingName: number;
  }>;
}

function getClientBaseUrl(client: ManagedClient): string | null {
  if (!client.managementUrl) return null;
  return new URL('/', client.managementUrl).toString().replace(/\/$/, '');
}

function cookieHeaderFromSetCookie(setCookie: string | null): string {
  if (!setCookie) return '';
  return setCookie
    .split(/,(?=[^;,]+=)/)
    .map((cookie) => cookie.split(';')[0]?.trim())
    .filter(Boolean)
    .join('; ');
}

function ownerTokenMatches(provided: unknown): boolean {
  const expected = process.env.OWNER_ACCESS_TOKEN?.trim();
  if (!expected || typeof provided !== 'string') return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(provided.trim());
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function safeUploadName(name: string): string {
  const ext = path.extname(name).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 12);
  const base = crypto.randomUUID();
  return `${base}${ext}`;
}

function downloadDateStamp(value?: string): string {
  const parsed = value ? new Date(value) : new Date();
  const date = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jerusalem',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** Content-Disposition with an ASCII fallback and the real (Hebrew) name in filename*. */
function attachmentDisposition(asciiFallback: string, utf8Name: string): string {
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(utf8Name)}`;
}

function safeDownloadBaseName(name: string): string {
  return name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 120) || 'campaign';
}

function deleteUploadedFileFromDisk(filename: string): void {
  const safeName = path.basename(filename);
  if (!safeName || safeName !== filename) return;
  const fullPath = path.join(config.UPLOADS_PATH, safeName);
  if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
}

function escapeVCardValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

function normalizeVCardPhone(phone: string): string {
  const trimmed = phone.trim();
  if (trimmed.startsWith('+')) return trimmed;
  return `+${trimmed.replace(/[^\d]/g, '')}`;
}

function normalizeTwilioFrom(value: unknown): string | null | undefined {
  const raw = String(value ?? '').trim();
  if (!raw) return undefined;
  const withoutPrefix = raw.replace(/^whatsapp:/i, '').trim();
  const compact = withoutPrefix.replace(/[\s().-]/g, '');
  if (!/^\+\d{8,15}$/.test(compact)) return null;
  return `whatsapp:${compact}`;
}

function normalizeSharePhone(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const withoutWhatsappPrefix = raw.replace(/^whatsapp:/i, '');
  const withoutJid = withoutWhatsappPrefix.split('@')[0]?.split(':')[0] ?? withoutWhatsappPrefix;
  let digits = withoutJid.replace(/[^\d]/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0') && digits.length === 10) return `972${digits.slice(1)}`;
  if (/^5\d{8}$/.test(digits)) return `972${digits}`;
  return digits;
}

function getCampaignSharePhone(storage: Storage): string {
  const profile = storage.getClientProfile();
  if (config.WHATSAPP_PROVIDER === 'TWILIO_API') {
    return normalizeSharePhone(config.TWILIO_FROM) || normalizeSharePhone(profile.whatsappPhone || config.MY_CONTACT.phone);
  }
  if (config.WHATSAPP_PROVIDER === 'META_CLOUD_API') {
    return normalizeSharePhone(config.META_DISPLAY_PHONE_NUMBER) || normalizeSharePhone(profile.whatsappPhone || config.MY_CONTACT.phone);
  }
  return normalizeSharePhone(botState.connectedPhone) || normalizeSharePhone(profile.whatsappPhone) || normalizeSharePhone(config.MY_CONTACT.phone);
}

function normalizeBotReplyDelayMs(value: unknown): number | null | undefined {
  const raw = String(value ?? '').trim();
  if (!raw) return undefined;
  const delay = Number(raw);
  if (!Number.isFinite(delay) || delay < 0 || delay > 60_000) return null;
  return Math.round(delay);
}

function normalizeCampaignLimit(value: unknown): number | null {
  const limit = Number(String(value ?? '').trim());
  return Number.isInteger(limit) && limit >= 1 && limit <= 50 ? limit : null;
}

function campaignContactSuffix(value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  const raw = typeof value === 'string' ? value.trim().slice(0, 80) : '';
  const wrapped = raw.match(/^-\s*\((.*)\)$/);
  const label = (wrapped ? wrapped[1] : raw).trim();
  return label ? ` - (${label})` : '';
}

export function buildContactsVCard(contacts: Array<{ name?: string; phone: string }>): string {
  return contacts
    .filter((contact) => contact.phone.trim())
    .map((contact) => {
      const phone = normalizeVCardPhone(contact.phone);
      const name = contact.name?.trim() || phone;
      return [
        'BEGIN:VCARD',
        'VERSION:3.0',
        `FN:${escapeVCardValue(name)}`,
        `TEL;TYPE=CELL:${phone}`,
        'END:VCARD',
      ].join('\r\n');
    })
    .join('\r\n');
}

export function normalizeCampaignContactPhone(phone: string): string {
  let digits = String(phone ?? '').replace(/[^\d]/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0') && digits.length === 10) return `972${digits.slice(1)}`;
  if (/^5\d{8}$/.test(digits)) return `972${digits}`;
  return digits;
}

export function resolveCampaignContactName(
  result: { phone: string; fallbackName?: string; whatsappName?: string },
  contactNames: Map<string, string>,
): string {
  const normalizedPhone = normalizeCampaignContactPhone(result.phone);
  return contactNames.get(normalizedPhone)?.trim()
    || result.fallbackName?.trim()
    || result.whatsappName?.trim()
    || result.phone;
}

function twilioConfigured(): boolean {
  return Boolean(config.TWILIO_ACCOUNT_SID && config.TWILIO_AUTH_TOKEN && (config.TWILIO_FROM || config.TWILIO_MESSAGING_SERVICE_SID));
}

function metaConfigured(): boolean {
  return Boolean(config.META_ACCESS_TOKEN && config.META_PHONE_NUMBER_ID && config.META_VERIFY_TOKEN);
}

export function getWhatsAppHealth(profilePhone?: string) {
  if (config.WHATSAPP_PROVIDER === 'META_CLOUD_API') {
    const configured = metaConfigured();
    return {
      ready: configured,
      authenticated: configured,
      lifecycle: configured ? 'running' : 'stopped',
      notReadySince: null,
      reconnectAttempts: 0,
      lastReconnectAt: null,
      lastWatchdogRestartAt: null,
      connectedPhone: config.META_DISPLAY_PHONE_NUMBER || profilePhone || null,
      listeningReason: configured ? 'meta webhook mode' : 'meta env missing',
      requestedProvider: config.WHATSAPP_PROVIDER,
      actualProvider: 'META_CLOUD_API',
      providerFallbackReason: null,
    };
  }
  if (config.WHATSAPP_PROVIDER === 'TWILIO_API') {
    const configured = twilioConfigured();
    return {
      ready: configured,
      authenticated: configured,
      lifecycle: configured ? 'running' : 'stopped',
      notReadySince: null,
      reconnectAttempts: 0,
      lastReconnectAt: null,
      lastWatchdogRestartAt: null,
      connectedPhone: config.TWILIO_FROM.replace(/^whatsapp:/, '') || profilePhone || null,
      listeningReason: configured ? 'twilio webhook mode' : 'twilio env missing',
      requestedProvider: config.WHATSAPP_PROVIDER,
      actualProvider: 'TWILIO_API',
      providerFallbackReason: null,
    };
  }
  return {
    ready: botState.ready,
    authenticated: botState.authenticated,
    lifecycle: botState.lifecycle,
    notReadySince: botState.notReadySince ? new Date(botState.notReadySince).toISOString() : null,
    reconnectAttempts: botState.reconnectAttempts,
    lastReconnectAt: botState.lastReconnectAt,
    lastWatchdogRestartAt: botState.lastWatchdogRestartAt,
    connectedPhone: botState.connectedPhone ?? profilePhone ?? null,
    listeningReason: botState.listeningReason,
    requestedProvider: botState.requestedProvider,
    actualProvider: botState.actualProvider,
    providerFallbackReason: botState.providerFallbackReason,
  };
}

function twilioAuthHeader(): string {
  return `Basic ${Buffer.from(`${config.TWILIO_ACCOUNT_SID}:${config.TWILIO_AUTH_TOKEN}`).toString('base64')}`;
}

function sanitizeTwilioTemplateName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 512);
}

function normalizeTemplateVariables(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object') return {};
  return Object.entries(input as Record<string, unknown>).reduce<Record<string, string>>((acc, [key, value]) => {
    const normalizedKey = key.replace(/[^\d]/g, '');
    if (!normalizedKey) return acc;
    acc[normalizedKey] = String(value ?? '').trim();
    return acc;
  }, {});
}

function cleanTwilioTemplateInput(body: any): Pick<TwilioTemplateDraft, 'friendlyName' | 'templateName' | 'language' | 'category' | 'body' | 'variables'> {
  const friendlyName = String(body?.friendlyName ?? '').trim();
  const templateName = sanitizeTwilioTemplateName(String(body?.templateName ?? friendlyName));
  const language = String(body?.language ?? 'he').trim() || 'he';
  const category = ['UTILITY', 'MARKETING', 'AUTHENTICATION'].includes(String(body?.category))
    ? String(body.category) as TwilioTemplateDraft['category']
    : 'MARKETING';
  const templateBody = String(body?.body ?? '').trim();
  return {
    friendlyName,
    templateName,
    language,
    category,
    body: templateBody,
    variables: normalizeTemplateVariables(body?.variables),
  };
}

async function twilioContentRequest(pathName: string, init: RequestInit = {}): Promise<any> {
  if (!config.TWILIO_ACCOUNT_SID || !config.TWILIO_AUTH_TOKEN) {
    throw new Error('Twilio Account SID/Auth Token are not configured.');
  }
  const response = await fetch(`https://content.twilio.com/v1${pathName}`, {
    ...init,
    headers: {
      Authorization: twilioAuthHeader(),
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const responseBody = await response.json().catch(async () => ({ raw: await response.text().catch(() => '') })) as any;
  if (!response.ok) {
    throw new Error(`Twilio Content API failed (${response.status}): ${JSON.stringify(responseBody).slice(0, 500)}`);
  }
  return responseBody;
}

function validateTwilioSignature(req: express.Request): boolean {
  if (!config.TWILIO_REQUIRE_SIGNATURE) return true;
  const signature = req.get('x-twilio-signature');
  if (!signature || !config.TWILIO_AUTH_TOKEN) return false;
  const forwardedProto = String(req.get('x-forwarded-proto') || '').split(',')[0]?.trim();
  const protocol = forwardedProto || req.protocol;
  const host = req.get('x-forwarded-host') || req.get('host');
  if (!host) return false;
  const params = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
  const urls = Array.from(new Set([
    `${protocol}://${host}${req.originalUrl}`,
    `https://${host}${req.originalUrl}`,
  ]));
  return urls.some((url) => {
    const data = Object.keys(params)
      .sort()
      .reduce((acc, key) => `${acc}${key}${String(params[key] ?? '')}`, url);
    const expected = crypto
      .createHmac('sha1', config.TWILIO_AUTH_TOKEN)
      .update(data)
      .digest('base64');
    const left = Buffer.from(signature);
    const right = Buffer.from(expected);
    return left.length === right.length && crypto.timingSafeEqual(left, right);
  });
}

function getClientCapabilities(storage: Storage) {
  const expiresAt = config.CLIENT_SERVICE_EXPIRES_AT || undefined;
  const expiresTime = expiresAt ? new Date(expiresAt).getTime() : Number.POSITIVE_INFINITY;
  const serviceExpired = Number.isFinite(expiresTime) && Date.now() > expiresTime;
  const campaignCount = storage.getCampaigns().length;
  const storedCampaignLimit = storage.getAdminSettings().maxCampaignsOverride;
  const maxCampaigns = normalizeCampaignLimit(storedCampaignLimit) ?? config.CLIENT_MAX_CAMPAIGNS;
  return {
    plan: config.CLIENT_PLAN,
    readonlyDashboard: config.CLIENT_READONLY_DASHBOARD,
    maxCampaigns,
    serviceExpiresAt: expiresAt,
    serviceExpired,
    whatsappProvider: config.WHATSAPP_PROVIDER,
    twilioConfigured: twilioConfigured(),
    campaignCount,
    referralContestEnabled: true,
  };
}

async function fetchClientSummary(client: ManagedClient): Promise<OwnerClientSummary> {
  const empty: OwnerClientSummary = {
    reachable: false,
    campaignCount: 0,
    activeCampaigns: 0,
    endedCampaigns: 0,
    savedContacts: 0,
    pendingContacts: 0,
    failedContacts: 0,
    whatsappReady: false,
    whatsappShouldRun: false,
    googleConnected: false,
    campaigns: [],
  };
  const baseUrl = getClientBaseUrl(client);
  if (!baseUrl) return { ...empty, error: 'Client URL is not ready yet' };

  const login = await fetch(`${baseUrl}/auth/client/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accessCode: client.accessCode }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!login.ok) {
    return { ...empty, error: `Client login failed (${login.status})` };
  }
  const cookie = cookieHeaderFromSetCookie(login.headers.get('set-cookie'));
  if (!cookie) return { ...empty, error: 'Client session cookie was not returned' };

  const getJson = async <T>(pathName: string): Promise<T | null> => {
    const response = await fetch(`${baseUrl}${pathName}`, {
      headers: { Cookie: cookie },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    return await response.json() as T;
  };

  const [campaigns, results, queue, google, qr, capabilities] = await Promise.all([
    getJson<any[]>('/api/campaigns'),
    getJson<{ summaries: any[] }>('/api/campaign-results'),
    getJson<{ stats: { pending: number; saved: number; failed: number; total: number } }>('/api/contacts/queue?limit=1'),
    getJson<{ connected: boolean }>('/api/google/status'),
    getJson<{
      ready: boolean;
      authenticated: boolean;
      lifecycle?: string;
      listeningReason?: string;
      shouldRun?: boolean;
      connectedPhone?: string;
      requestedProvider?: string;
      actualProvider?: string;
      providerFallbackReason?: string;
    }>('/api/qr'),
    getJson<{ serviceExpired?: boolean; serviceExpiresAt?: string; campaignCount?: number }>('/api/capabilities'),
  ]);

  const summaries = new Map((results?.summaries ?? []).map((summary) => [summary.campaignId, summary]));
  const campaignRows = (campaigns ?? []).map((campaign) => {
    const summary = summaries.get(campaign.id) ?? {};
    return {
      id: campaign.id,
      name: campaign.name,
      active: Boolean(campaign.active),
      runtimeStatus: campaign.runtimeStatus,
      triggerPhrase: campaign.triggerPhrase,
      startAt: campaign.startAt,
      endAt: campaign.endAt,
      total: Number(summary.total ?? 0),
      saved: Number(summary.saved ?? 0),
      pending: Number(summary.pending ?? 0),
      failed: Number(summary.failed ?? 0),
      awaitingName: Number(summary.awaitingName ?? 0),
    };
  });

  return {
    reachable: true,
    campaignCount: Number(capabilities?.campaignCount ?? campaignRows.length),
    activeCampaigns: campaignRows.filter((campaign) => campaign.runtimeStatus === 'active').length,
    endedCampaigns: campaignRows.filter((campaign) => campaign.runtimeStatus === 'ended').length,
    savedContacts: Number(queue?.stats?.saved ?? 0),
    pendingContacts: Number(queue?.stats?.pending ?? 0),
    failedContacts: Number(queue?.stats?.failed ?? 0),
    whatsappReady: Boolean(qr?.ready || qr?.authenticated),
    whatsappShouldRun: Boolean(qr?.shouldRun),
    whatsappLifecycle: qr?.lifecycle,
    whatsappListeningReason: qr?.listeningReason,
    whatsappRequestedProvider: qr?.requestedProvider,
    whatsappActualProvider: qr?.actualProvider,
    whatsappProviderFallbackReason: qr?.providerFallbackReason,
    connectedPhone: qr?.connectedPhone,
    googleConnected: Boolean(google?.connected),
    serviceExpired: Boolean(capabilities?.serviceExpired),
    serviceExpiresAt: capabilities?.serviceExpiresAt,
    campaigns: campaignRows,
  };
}

/** `from` (inclusive) and `to` (exclusive) as ISO timestamps; either may be absent. A range longer than ~2 years is refused. */
function parseUsageRange(fromRaw: unknown, toRaw: unknown): { fromMs: number | null; toMs: number | null } | { error: string } {
  const parse = (raw: unknown): number | null | 'bad' => {
    if (raw === undefined || raw === null || String(raw).trim() === '') return null;
    const ms = Date.parse(String(raw));
    return Number.isFinite(ms) ? ms : 'bad';
  };
  const fromMs = parse(fromRaw);
  const toMs = parse(toRaw);
  if (fromMs === 'bad' || toMs === 'bad') return { error: 'from/to חייבים להיות תאריך ISO תקין' };
  if (fromMs !== null && toMs !== null && (toMs <= fromMs || toMs - fromMs > 800 * 24 * 3600 * 1000)) return { error: 'טווח תאריכים לא תקין' };
  return { fromMs, toMs };
}

async function fetchClientAsOwner<T>(
  client: ManagedClient,
  pathName: string,
  init: RequestInit = {},
): Promise<{ ok: boolean; status: number; body: T | any }> {
  const baseUrl = getClientBaseUrl(client);
  if (!baseUrl) return { ok: false, status: 409, body: { error: 'Client URL is not ready yet' } };
  if (!client.ownerAccessToken) return { ok: false, status: 409, body: { error: 'Owner token is missing. Reprovision this client.' } };

  const headers = new Headers(init.headers);
  headers.set('Content-Type', headers.get('Content-Type') || 'application/json');
  headers.set('X-Owner-Token', client.ownerAccessToken);

  const response = await fetch(`${baseUrl}${pathName}`, {
    ...init,
    headers,
    signal: init.signal ?? AbortSignal.timeout(10_000),
  });
  const body = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body };
}

/** Rejects a campaign whose steps send on to each other in a circle (the bot would send the same messages forever). */
function autoAdvanceCycleError(conversation: CampaignConversationSettings): string | undefined {
  const flow = conversation.decisionFlow ?? [];
  const ids = findAutoAdvanceCycleStepIds(flow);
  if (!ids.size) return undefined;
  const labels = flow.map((step, index) => ({ id: step.id, label: `שלב ${index + 1}` })).filter((item) => ids.has(item.id)).map((item) => item.label);
  return `הזרימה לא נשמרה: ${labels.join(', ')} שולחים זה לזה בלי הפסקה ויגרמו ללולאה אינסופית של הודעות. שנו את "השלב הבא" באחד מהם ל"שלח וסיים" או לשלב שמאוחר יותר ברשימה.`;
}

function conversationSettings(
  input: Partial<CampaignConversationSettings> | undefined,
  defaults: CampaignConversationSettings,
): CampaignConversationSettings {
  const contactCards = sanitizeContactCards(input, defaults);
  const primaryContactCard = contactCards[0] ?? {};
  return {
    askNameEnabled: typeof input?.askNameEnabled === 'boolean' ? input.askNameEnabled : defaults.askNameEnabled,
    nameTimeoutMinutes: typeof input?.nameTimeoutMinutes === 'number' && input.nameTimeoutMinutes > 0
      ? input.nameTimeoutMinutes
      : defaults.nameTimeoutMinutes,
    askNameText: typeof input?.askNameText === 'string' ? input.askNameText : defaults.askNameText,
    preNamePromptText: typeof input?.preNamePromptText === 'string'
      ? input.preNamePromptText.trim().slice(0, 2000)
      : (defaults.preNamePromptText ?? ''),
    preNamePromptAutoContinue: typeof input?.preNamePromptAutoContinue === 'boolean'
      ? input.preNamePromptAutoContinue
      : (defaults.preNamePromptAutoContinue ?? true),
    preNamePromptTimeoutMinutes: typeof input?.preNamePromptTimeoutMinutes === 'number' && input.preNamePromptTimeoutMinutes > 0
      ? Math.min(Math.max(Math.round(input.preNamePromptTimeoutMinutes), 1), 60)
      : (defaults.preNamePromptTimeoutMinutes ?? 1),
    replyText: typeof input?.replyText === 'string' ? input.replyText : defaults.replyText,
    completionLinks: sanitizeCompletionLinks(input?.completionLinks, defaults.completionLinks ?? []),
    completionFileIds: Array.isArray(input?.completionFileIds)
      ? input.completionFileIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim())).map((id) => id.trim().slice(0, 80)).slice(0, 10)
      : (defaults.completionFileIds ?? []),
    sendContactCard: typeof input?.sendContactCard === 'boolean'
      ? input.sendContactCard
      : Boolean(defaults.sendContactCard),
    contactCardPlacement: input?.contactCardPlacement === 'before_questions'
      ? 'before_questions'
      : (defaults.contactCardPlacement ?? 'after_completion'),
    contactCardSendMode: input?.contactCardSendMode === 'combined' || input?.contactCardSendMode === 'separate' || input?.contactCardSendMode === 'vcf' || input?.contactCardSendMode === 'vcf_link'
      ? input.contactCardSendMode
      : (defaults.contactCardSendMode ?? 'separate'),
    contactCards,
    contactCardName: primaryContactCard.name ?? '',
    contactCardPhone: primaryContactCard.phone ?? '',
    contactCardEmail: primaryContactCard.email ?? '',
    contactCardOrganization: primaryContactCard.organization ?? '',
    contactCardIntroText: typeof input?.contactCardIntroText === 'string'
      ? input.contactCardIntroText.trim().slice(0, 2000)
      : (defaults.contactCardIntroText ?? ''),
    contactCardWaitForConfirmation: typeof input?.contactCardWaitForConfirmation === 'boolean'
      ? input.contactCardWaitForConfirmation
      : Boolean(defaults.contactCardWaitForConfirmation),
    contactCardConfirmationTimeoutMinutes: typeof input?.contactCardConfirmationTimeoutMinutes === 'number' && input.contactCardConfirmationTimeoutMinutes > 0
      ? Math.min(Math.max(Math.round(input.contactCardConfirmationTimeoutMinutes), 1), 1440)
      : (defaults.contactCardConfirmationTimeoutMinutes ?? 30),
    followupMessages: Array.isArray(input?.followupMessages)
      ? input.followupMessages.filter((message): message is string => typeof message === 'string')
      : defaults.followupMessages,
    decisionFlow: sanitizeDecisionFlow(input?.decisionFlow, defaults.decisionFlow, true),
    decisionTimeoutMinutes: typeof input?.decisionTimeoutMinutes === 'number' && input.decisionTimeoutMinutes > 0
      ? Math.min(Math.max(Math.round(input.decisionTimeoutMinutes), 1), 1440)
      : (defaults.decisionTimeoutMinutes ?? 30),
    decisionTimeoutText: typeof input?.decisionTimeoutText === 'string'
      ? input.decisionTimeoutText.trim().slice(0, 2000)
      : (defaults.decisionTimeoutText ?? ''),
    decisionTimeoutMode: input?.decisionTimeoutMode === 'flow' ? 'flow' : 'message',
    decisionTimeoutNextStepId: typeof input?.decisionTimeoutNextStepId === 'string'
      ? input.decisionTimeoutNextStepId.trim().slice(0, 80)
      : (defaults.decisionTimeoutNextStepId ?? ''),
    invalidReplyText: typeof input?.invalidReplyText === 'string'
      ? input.invalidReplyText.trim().slice(0, 2000)
      : (defaults.invalidReplyText ?? ''),
    flowRecoveryText: typeof input?.flowRecoveryText === 'string'
      ? input.flowRecoveryText.trim().slice(0, 2000)
      : (defaults.flowRecoveryText ?? ''),
    humanHandoffEnabled: typeof input?.humanHandoffEnabled === 'boolean'
      ? input.humanHandoffEnabled
      : Boolean(defaults.humanHandoffEnabled),
    humanHandoffText: typeof input?.humanHandoffText === 'string'
      ? input.humanHandoffText.trim().slice(0, 2000)
      : (defaults.humanHandoffText ?? ''),
    humanHandoffPhone: typeof input?.humanHandoffPhone === 'string'
      ? input.humanHandoffPhone.replace(/[^\d+]/g, '').slice(0, 30)
      : (defaults.humanHandoffPhone ?? ''),
    allowJumpBack: input?.allowJumpBack === true,
    groupJoinManagerPhone: typeof input?.groupJoinManagerPhone === 'string' ? input.groupJoinManagerPhone.replace(/[^\d+]/g, '').slice(0, 30) : (defaults.groupJoinManagerPhone ?? ''),
    groupJoinParticipantConfirmationText: typeof input?.groupJoinParticipantConfirmationText === 'string' ? input.groupJoinParticipantConfirmationText.trim().slice(0, 2000) : (defaults.groupJoinParticipantConfirmationText ?? ''),
    groupJoinParticipantFailureText: typeof input?.groupJoinParticipantFailureText === 'string' ? input.groupJoinParticipantFailureText.trim().slice(0, 2000) : (defaults.groupJoinParticipantFailureText ?? ''),
    groupJoinMetaTemplateName: typeof input?.groupJoinMetaTemplateName === 'string' ? input.groupJoinMetaTemplateName.trim().replace(/[^a-z0-9_]/gi, '').slice(0, 512) : (defaults.groupJoinMetaTemplateName ?? ''),
    groupJoinMetaTemplateLanguage: typeof input?.groupJoinMetaTemplateLanguage === 'string' ? input.groupJoinMetaTemplateLanguage.trim().replace(/[^a-zA-Z_-]/g, '').slice(0, 20) : (defaults.groupJoinMetaTemplateLanguage ?? 'he'),
    groupJoinMetaTemplateParams: Array.isArray(input?.groupJoinMetaTemplateParams)
      ? input.groupJoinMetaTemplateParams.slice(0, 10).map((value: unknown) => String(value ?? '').slice(0, 500))
      : (defaults.groupJoinMetaTemplateParams ?? []),
  };
}

function sanitizeContactCards(
  input: Partial<CampaignConversationSettings> | undefined,
  defaults: CampaignConversationSettings,
): NonNullable<CampaignConversationSettings['contactCards']> {
  const fallbackCard = {
    name: input?.contactCardName ?? defaults.contactCardName,
    phone: input?.contactCardPhone ?? defaults.contactCardPhone,
    email: input?.contactCardEmail ?? defaults.contactCardEmail,
    organization: input?.contactCardOrganization ?? defaults.contactCardOrganization,
  };
  const source = Array.isArray(input?.contactCards)
    ? input.contactCards
    : (Array.isArray(defaults.contactCards) && defaults.contactCards.length ? defaults.contactCards : [fallbackCard]);
  return source
    .map((item) => ({
      name: typeof item?.name === 'string' ? item.name.trim().slice(0, 120) : '',
      phone: typeof item?.phone === 'string' ? item.phone.replace(/[^\d+]/g, '').slice(0, 30) : '',
      email: typeof item?.email === 'string' ? item.email.trim().slice(0, 160) : '',
      organization: typeof item?.organization === 'string' ? item.organization.trim().slice(0, 120) : '',
    }))
    .filter((item) => item.name || item.phone || item.email || item.organization)
    .slice(0, 2);
}

function sanitizeCompletionLinks(input: unknown, defaults: CompletionLink[]): CompletionLink[] {
  if (!Array.isArray(input)) return defaults;
  return input
    .map((raw): CompletionLink | null => {
      if (!raw || typeof raw !== 'object') return null;
      const item = raw as Partial<CompletionLink>;
      const label = typeof item.label === 'string' ? item.label.trim().slice(0, 120) : '';
      const url = typeof item.url === 'string' ? item.url.trim().slice(0, 1000) : '';
      if (!url) return null;
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      } catch {
        return null;
      }
      return { label: label || url, url };
    })
    .filter((link): link is CompletionLink => Boolean(link))
    .slice(0, 10);
}

function inferredReferralAction(option: Partial<DecisionFlowOption>, referralHub = false): DecisionFlowOption['action'] | undefined {
  if (option.action) return option.action;
  const endText = String(option.endText || '');
  if (endText.includes('{referral_link}')) return 'referral_link';
  if (endText.includes('{rank}') || endText.includes('{participants}') || endText.includes('{referrals}')) return 'referral_my_rank';
  if (referralHub) return 'referral_leaderboard';
  const text = String(option.text || '').trim();
  if (text === '\u05d9\u05e6\u05d9\u05e8\u05ea \u05dc\u05d9\u05e0\u05e7 \u05d0\u05d9\u05e9\u05d9') return 'referral_link';
  if (text === '\u05d4\u05e6\u05d2\u05ea \u05de\u05d5\u05d1\u05d9\u05dc\u05d9\u05dd') return 'referral_leaderboard';
  if (text === '\u05de\u05d4 \u05d4\u05de\u05e7\u05d5\u05dd \u05e9\u05dc\u05d9?') return 'referral_my_rank';
  return undefined;
}
function sanitizeDecisionFlow(
  input: unknown,
  defaults: DecisionFlowStep[],
  referralContestEnabled = false,
): DecisionFlowStep[] {
  if (!Array.isArray(input)) return defaults;

  const steps = input
    .map((raw, index): DecisionFlowStep | null => {
      if (!raw || typeof raw !== 'object') return null;
      const item = raw as Partial<DecisionFlowStep>;
      const id = typeof item.id === 'string' && item.id.trim()
        ? item.id.trim().slice(0, 80)
        : `step-${index + 1}`;
      const kind = item.kind === 'question' || item.kind === 'score_question' || item.kind === 'score_result' || item.kind === 'wait_reply' || item.kind === 'email_capture' || item.kind === 'contact_card' || (referralContestEnabled && item.kind === 'referral_share') ? item.kind : 'message';
      let text = typeof item.text === 'string' ? item.text.trim().slice(0, 2000) : '';
      if (!text && kind === 'score_result') text = '\u05d7\u05d9\u05e9\u05d5\u05d1 \u05ea\u05d5\u05e6\u05d0\u05d4';
      const fileId = typeof item.fileId === 'string' ? item.fileId.trim().slice(0, 80) : '';
      const canSendWithoutText = kind === 'contact_card' || (kind === 'message' && Boolean(fileId));
      if (!text && !canSendWithoutText) return null;

      const step: DecisionFlowStep = { id, kind, text };
      if (kind === 'email_capture' && typeof item.emailInvalidText === 'string' && item.emailInvalidText.trim()) {
        step.emailInvalidText = item.emailInvalidText.trim().slice(0, 500);
      }
      if (kind === 'question' && item.referralHub === true) step.referralHub = true;
      if (typeof item.nextStepId === 'string' && item.nextStepId.trim()) {
        step.nextStepId = item.nextStepId.trim().slice(0, 80);
      }
      if (typeof item.delayMs === 'number' && Number.isFinite(item.delayMs) && item.delayMs > 0) {
        step.delayMs = Math.min(Math.max(Math.round(item.delayMs), 0), 60_000);
      }
      // A step attachment is independent from the step kind.  Keep accepting
      // the legacy message/referral shapes, while allowing media alongside
      // questions, contact cards, waits, email capture and score results.
      if (fileId) step.fileId = fileId;
      if (typeof item.fileAsSticker === 'boolean') {
        step.fileAsSticker = item.fileAsSticker;
      }
      if ((kind === 'wait_reply' || kind === 'email_capture' || kind === 'referral_share') && typeof item.timeoutMinutes === 'number' && item.timeoutMinutes > 0) {
        step.timeoutMinutes = Math.min(Math.max(Math.round(item.timeoutMinutes), 1), 1440);
      }
      if ((kind === 'wait_reply' || kind === 'email_capture' || kind === 'referral_share') && typeof item.timeoutSeconds === 'number' && Number.isFinite(item.timeoutSeconds) && item.timeoutSeconds > 0) {
        step.timeoutSeconds = Math.min(Math.max(Math.round(item.timeoutSeconds), 1), 86400);
      }
      if (kind === 'wait_reply' || kind === 'email_capture' || kind === 'referral_share') {
        if (item.timeoutMode === 'continue') {
          step.timeoutMode = 'continue';
          if (typeof item.timeoutNextStepId === 'string' && item.timeoutNextStepId.trim()) {
            step.timeoutNextStepId = item.timeoutNextStepId.trim().slice(0, 80);
          }
        } else if (item.timeoutMode === 'stop') {
          step.timeoutMode = 'stop';
        }
        if (typeof item.timeoutText === 'string' && item.timeoutText.trim()) {
          step.timeoutText = item.timeoutText.trim().slice(0, 2000);
        }
      }
      if (kind === 'score_result') {
        const rawRules = Array.isArray(item.resultRules) ? item.resultRules : [];
        step.resultRules = rawRules
          .map((rule, ruleIndex) => {
            if (!rule || typeof rule !== 'object') return null;
            const rawRule = rule as any;
            const type = rawRule.type === 'majority' || rawRule.type === 'sum_range' ? rawRule.type : null;
            if (!type) return null;
            const clean: NonNullable<DecisionFlowStep['resultRules']>[number] = {
              id: typeof rawRule.id === 'string' && rawRule.id.trim() ? rawRule.id.trim().slice(0, 80) : `${id}-rule-${ruleIndex + 1}`,
              type,
            };
            if (typeof rawRule.label === 'string' && rawRule.label.trim()) clean.label = rawRule.label.trim().slice(0, 160);
            if (typeof rawRule.value === 'number' && Number.isFinite(rawRule.value)) clean.value = Math.round(rawRule.value);
            if (typeof rawRule.min === 'number' && Number.isFinite(rawRule.min)) clean.min = Math.round(rawRule.min);
            if (typeof rawRule.max === 'number' && Number.isFinite(rawRule.max)) clean.max = Math.round(rawRule.max);
            if (typeof rawRule.nextStepId === 'string' && rawRule.nextStepId.trim()) clean.nextStepId = rawRule.nextStepId.trim().slice(0, 80);
            if (typeof rawRule.endText === 'string' && rawRule.endText.trim()) clean.endText = rawRule.endText.trim().slice(0, 2000);
            if (typeof rawRule.fileId === 'string' && rawRule.fileId.trim()) clean.fileId = rawRule.fileId.trim().slice(0, 80);
            if (typeof rawRule.fileAsSticker === 'boolean') clean.fileAsSticker = rawRule.fileAsSticker;
            return clean;
          })
          .filter((rule): rule is NonNullable<DecisionFlowStep['resultRules']>[number] => Boolean(rule))
          .slice(0, 10);
        if (typeof item.fallbackText === 'string' && item.fallbackText.trim()) {
          step.fallbackText = item.fallbackText.trim().slice(0, 2000);
        }
        if (typeof item.fallbackFileId === 'string' && item.fallbackFileId.trim()) {
          step.fallbackFileId = item.fallbackFileId.trim().slice(0, 80);
          if (typeof item.fallbackFileAsSticker === 'boolean') step.fallbackFileAsSticker = item.fallbackFileAsSticker;
        }
        if (typeof item.fallbackNextStepId === 'string' && item.fallbackNextStepId.trim()) {
          step.fallbackNextStepId = item.fallbackNextStepId.trim().slice(0, 80);
        }
      }
      if (kind === 'question' || kind === 'score_question') {
        const rawOptions = Array.isArray(item.options) ? item.options : [];
        const referralActionCount = rawOptions.filter((option) => {
          if (!option || typeof option !== 'object') return false;
          const action = inferredReferralAction(option as Partial<DecisionFlowOption>);
          return action === 'referral_link' || action === 'referral_leaderboard' || action === 'referral_my_rank';
        }).length;
        if (kind === 'question' && referralActionCount >= 2) step.referralHub = true;

        if (item.presentation === 'text' || item.presentation === 'buttons' || item.presentation === 'list') {
          step.presentation = item.presentation;
        }
        if (step.presentation === 'list' && typeof item.listButtonText === 'string' && item.listButtonText.trim()) {
          step.listButtonText = Array.from(item.listButtonText.trim()).slice(0, 20).join('');
        }
        if (step.presentation === 'list') {
          step.listSelectionDisplay = item.listSelectionDisplay === 'text' ? 'text' : 'number';
        }
        if (typeof item.timeoutMinutes === 'number' && item.timeoutMinutes > 0) {
          step.timeoutMinutes = Math.min(Math.max(Math.round(item.timeoutMinutes), 1), 1440);
        }
        if (typeof item.timeoutSeconds === 'number' && Number.isFinite(item.timeoutSeconds) && item.timeoutSeconds > 0) {
          step.timeoutSeconds = Math.min(Math.max(Math.round(item.timeoutSeconds), 1), 86400);
        }
        if (item.timeoutMode === 'continue') {
          step.timeoutMode = 'continue';
          if (typeof item.timeoutNextStepId === 'string' && item.timeoutNextStepId.trim()) {
            step.timeoutNextStepId = item.timeoutNextStepId.trim().slice(0, 80);
          }
        } else if (item.timeoutMode === 'stop') {
          step.timeoutMode = 'stop';
        }
        if (typeof item.timeoutText === 'string' && item.timeoutText.trim()) {
          step.timeoutText = item.timeoutText.trim().slice(0, 2000);
        }
        if (typeof item.timeoutFileId === 'string' && item.timeoutFileId.trim()) {
          step.timeoutFileId = item.timeoutFileId.trim().slice(0, 80);
        }
        if (typeof item.timeoutFileAsSticker === 'boolean') {
          step.timeoutFileAsSticker = item.timeoutFileAsSticker;
        }
        step.options = rawOptions
          .map((option, optionIndex): DecisionFlowOption | null => {
            if (!option || typeof option !== 'object') return null;
            const rawOption = option as Partial<DecisionFlowOption>;
            const optionText = typeof rawOption.text === 'string' ? rawOption.text.trim().slice(0, 500) : '';
            if (!optionText) return null;
            const clean: DecisionFlowOption = {
              id: typeof rawOption.id === 'string' && rawOption.id.trim()
                ? rawOption.id.trim().slice(0, 80)
                : `${id}-option-${optionIndex + 1}`,
              text: optionText,
            };
            if (typeof rawOption.buttonLabel === 'string' && rawOption.buttonLabel.trim()) {
              clean.buttonLabel = Array.from(rawOption.buttonLabel.trim()).slice(0, 20).join('');
            }
            if (typeof rawOption.nextStepId === 'string' && rawOption.nextStepId.trim()) {
              clean.nextStepId = rawOption.nextStepId.trim().slice(0, 80);
            }
            if (typeof rawOption.endText === 'string' && rawOption.endText.trim()) {
              clean.endText = rawOption.endText.trim().slice(0, 2000);
            }
            if (typeof rawOption.fileId === 'string' && rawOption.fileId.trim()) {
              clean.fileId = rawOption.fileId.trim().slice(0, 80);
            }
            if (typeof rawOption.fileAsSticker === 'boolean') {
              clean.fileAsSticker = rawOption.fileAsSticker;
            }
            if (rawOption.raffleEntry === true) {
              clean.raffleEntry = true;
            }
            if (rawOption.repeatable === true && !inferredReferralAction(rawOption, step.referralHub === true)) {
              clean.repeatable = true;
            }
            const action = inferredReferralAction(rawOption, step.referralHub === true);
            if (action === 'request_group_join' || action === 'referral_link' || action === 'referral_leaderboard' || action === 'referral_my_rank') {
              clean.action = action;
              delete clean.fileId; delete clean.fileAsSticker;
              if (step.referralHub && (action === 'referral_link' || action === 'referral_leaderboard' || action === 'referral_my_rank')) {
                delete clean.nextStepId;
              }
              if (action === 'request_group_join') delete clean.endText;
              if (action === 'referral_leaderboard') {
                clean.referralLeaderboardDisplay = rawOption.referralLeaderboardDisplay === 'names_only'
                  ? 'names_only'
                  : 'names_and_counts';
                clean.referralLeaderboardNameDisplay = rawOption.referralLeaderboardNameDisplay === 'full'
                  ? 'full'
                  : 'short';
                if (typeof rawOption.referralLeaderboardEmptyText === 'string' && rawOption.referralLeaderboardEmptyText.trim()) {
                  clean.referralLeaderboardEmptyText = rawOption.referralLeaderboardEmptyText.trim().slice(0, 1000);
                }
                if (Array.isArray(rawOption.referralLeaderboardSeeds)) {
                  clean.referralLeaderboardSeeds = rawOption.referralLeaderboardSeeds
                    .map((entry) => ({
                      name: typeof entry?.name === 'string' ? entry.name.trim().slice(0, 80) : '',
                      invited: Number.isFinite(Number(entry?.invited))
                        ? Math.min(Math.max(Math.round(Number(entry.invited)), 0), 1_000_000)
                        : 3,
                    }))
                    .filter((entry) => Boolean(entry.name))
                    .slice(0, 20);
                }
              }
            }
            if (typeof rawOption.score === 'number' && Number.isFinite(rawOption.score)) {
              clean.score = Math.round(rawOption.score);
            }
            return clean;
          })
          .filter((option): option is DecisionFlowOption => Boolean(option))
          .slice(0, step.presentation === 'buttons' || !step.presentation ? 3 : 10);
        // A score question saved without options gets its 1/2/3 stored with the campaign (the same ones messageFlow would invent at send
        // time), so they survive a restart, count in the structure revision and can carry signed buttons.
        if (kind === 'score_question' && !step.options?.length) {
          step.options = [1, 2, 3].map((score) => ({ id: `${id}-${score}`, text: String(score), score }));
        }
      }
      return step;
    })
    .filter((step): step is DecisionFlowStep => Boolean(step))
    .filter((step, index, list) => step.kind !== 'contact_card' || list.findIndex((item) => item.kind === 'contact_card') === index)
    .slice(0, 20);

  const ids = new Set(steps.map((step) => step.id));
  return steps.map((step, index) => {
    const nextSequentialStepId = steps[index + 1]?.id;
    const stepNextStepId = step.nextStepId === '__NEXT__' ? nextSequentialStepId : step.nextStepId;
    const timeoutNextStepId = step.timeoutNextStepId === '__NEXT__' ? nextSequentialStepId : step.timeoutNextStepId;
    return {
      ...step,
      nextStepId: stepNextStepId && ids.has(stepNextStepId) ? stepNextStepId : undefined,
      timeoutNextStepId: timeoutNextStepId && ids.has(timeoutNextStepId) ? timeoutNextStepId : undefined,
      fallbackNextStepId: step.fallbackNextStepId && ids.has(step.fallbackNextStepId) ? step.fallbackNextStepId : undefined,
      resultRules: step.resultRules?.map((rule) => ({
        ...rule,
        nextStepId: rule.nextStepId && ids.has(rule.nextStepId) ? rule.nextStepId : undefined,
      })),
      options: step.options?.map((option) => {
        // A choice continues to the next step by default.  __END__ is the
        // explicit opt-out used by the editor for a deliberate terminal path.
        const optionNextStepId = option.nextStepId === '__END__'
          ? undefined
          : (option.nextStepId || nextSequentialStepId);
        return {
          ...option,
          nextStepId: optionNextStepId && ids.has(optionNextStepId) ? optionNextStepId : undefined,
        };
      }),
    };
  });
}

function campaignTwilioSettings(input: any): Campaign['twilio'] {
  const mode = input?.mode === 'template' ? 'template' : 'link';
  return {
    mode,
    templateId: mode === 'template' && typeof input?.templateId === 'string' ? input.templateId.trim() : undefined,
    optInConfirmed: Boolean(input?.optInConfirmed),
    audienceNotes: typeof input?.audienceNotes === 'string' ? input.audienceNotes.trim() : undefined,
  };
}

function buildCampaignDryRun(campaign: Campaign, storage: Storage) {
  const conversation = storage.getCampaignConversationSettings(campaign);
  const messages: Array<{ from: 'user' | 'bot' | 'system'; text: string }> = [
    { from: 'user', text: campaign.triggerPhrase },
  ];
  if (conversation.askNameEnabled) {
    if (conversation.preNamePromptText?.trim()) {
      messages.push({
        from: 'bot',
        text: conversation.preNamePromptText.trim(),
      });
      messages.push({ from: 'user', text: 'שמרתי' });
    }
    messages.push({
      from: 'bot',
      text: conversation.askNameText.replace('{timeout}', String(conversation.nameTimeoutMinutes)),
    });
    messages.push({ from: 'user', text: 'שם לדוגמה' });
  }
  const dryRunContactCardText = conversation.sendContactCard
    ? `איש קשר לשמירה: ${conversation.contactCardName || 'איש קשר'}`
    : '';
  const contactCardIsEarly = Boolean(dryRunContactCardText && conversation.contactCardPlacement === 'before_questions');
  if (conversation.replyText.trim() && !contactCardIsEarly) {
    messages.push({ from: 'bot', text: conversation.replyText.trim() });
  }
  if (contactCardIsEarly) {
    if (conversation.contactCardIntroText?.trim()) messages.push({ from: 'bot', text: conversation.contactCardIntroText.trim() });
    messages.push({ from: 'bot', text: dryRunContactCardText });
    if (conversation.contactCardWaitForConfirmation) messages.push({ from: 'user', text: 'שמרתי' });
  }
  if (conversation.completionLinks?.length) {
    messages.push({
      from: 'bot',
      text: conversation.completionLinks.map((link) => `${link.label}: ${link.url}`).join('\n'),
    });
  }
  for (const fileId of conversation.completionFileIds ?? []) {
    const file = storage.getUploadedFile(fileId);
    messages.push({ from: 'bot', text: file ? `קובץ סיום: ${file.originalName}` : 'קובץ סיום לא זמין' });
  }
  for (const followup of conversation.followupMessages) {
    if (followup.trim()) messages.push({ from: 'bot', text: followup.trim() });
  }
  if (dryRunContactCardText && conversation.contactCardPlacement !== 'before_questions') {
    if (conversation.contactCardIntroText?.trim()) messages.push({ from: 'bot', text: conversation.contactCardIntroText.trim() });
    messages.push({ from: 'bot', text: dryRunContactCardText });
  }
  const flow = conversation.decisionFlow || [];
  const visited = new Set<string>();
  let step = flow.find((item) => item.text.trim());
  while (step && !visited.has(step.id) && visited.size < 20) {
    visited.add(step.id);
    if (step.kind === 'contact_card') {
      if (step.text.trim()) messages.push({ from: 'bot', text: step.text.trim() });
      messages.push({ from: 'bot', text: dryRunContactCardText || `Contact card: ${conversation.contactCardName || 'Contact'}` });
      const nextStepId = step.nextStepId;
      step = nextStepId ? flow.find((item) => item.id === nextStepId) : undefined;
    } else if (step.kind === 'question') {
      const options = (step.options ?? []).map((option, index) => `${index + 1}. ${option.text}`).join('\n');
      messages.push({ from: 'bot', text: options ? `${step.text.trim()}\n\n${options}` : step.text.trim() });
      const selected = step.options?.[0];
      if (!selected) break;
      messages.push({ from: 'user', text: selected.text });
      if (selected.fileId) {
        const file = storage.getUploadedFile(selected.fileId);
        messages.push({ from: 'bot', text: file ? `קובץ לדוגמה: ${file.originalName}` : 'קובץ לא זמין' });
      }
      if (selected.endText?.trim()) messages.push({ from: 'bot', text: selected.endText.trim() });
      step = selected.nextStepId ? flow.find((item) => item.id === selected.nextStepId) : undefined;
    } else if (step.kind === 'email_capture') {
      messages.push({ from: 'bot', text: step.text.trim() });
      messages.push({ from: 'user', text: 'name@example.com' });
      const nextStepId = step.nextStepId;
      step = nextStepId ? flow.find((item) => item.id === nextStepId) : undefined;
    } else {
      messages.push({ from: 'bot', text: step.text.trim() });
      const nextStepId = step.nextStepId;
      step = nextStepId ? flow.find((item) => item.id === nextStepId) : undefined;
    }
  }
  if (conversation.humanHandoffEnabled) {
    messages.push({ from: 'system', text: 'אם המשתמש ישאל משהו שלא קשור לבחירות, תישלח הודעת מעבר לנציג.' });
  }
  return {
    campaignId: campaign.id,
    campaignName: campaign.name,
    triggerPhrase: campaign.triggerPhrase,
    messages,
  };
}

/** Set by startAdminServer; index.ts adds it to the shutdown chain (stop claiming -> drain in-flight -> close pools). */
let adminInboxWorker: { stop: () => Promise<void> } | null = null;
export function getAdminInboxWorker(): { stop: () => Promise<void> } | null { return adminInboxWorker; }

export function startAdminServer(storage: Storage): import('http').Server {
  startEventLoopLagMonitor();
  const app = express();
  const publicDir = path.join(__dirname, '..', 'public');
  const ownerPublicDir = path.join(__dirname, '..', 'owner-public');
  const sitePublicDir = path.join(__dirname, '..', 'site-public');
  const publicSiteEnabled = process.env.PUBLIC_SITE_ENABLED === 'true';
  const ownerStorage = new OwnerStorage(config.OWNER_STORAGE_PATH);
  const dokployProvisioner = new DokployProvisioner();
  const access = createAccessControl();
  const twilioGatewaySessions = createTwilioGatewaySessionStore(
    path.join(path.dirname(config.OWNER_STORAGE_PATH), 'twilio-gateway-sessions.json'),
  );
  // Inboxes (stage E): behind one async contract; JSON (legacy) or PostgreSQL by INBOX_BACKEND. A PostgreSQL inbox that cannot be
  // configured or reached is an ERROR: receipts answer 503 and workers stop claiming - there is never a fallback to a JSON file.
  const inboxBackendPostgres = String(process.env.INBOX_BACKEND ?? 'json').trim().toLowerCase() === 'postgres';
  const clientInboxCfg = readInboxConfig('client');
  const isGatewayProcess = ownerStorage.getClients().length > 0 || process.env.INBOX_GATEWAY_REQUIRED === 'true';
  // A process without managed clients (a plain client) has no gateway inbox to keep. In PostgreSQL mode it gets a store that REFUSES
  // receipts (never acknowledges, never drops) instead of demanding a gateway database it will never use.
  const gatewayInboxDisabled = inboxBackendPostgres && !isGatewayProcess && !(process.env.INBOX_DATABASE_URL || '').trim();
  const gatewayInboxCfg = readInboxConfig('gateway', gatewayInboxDisabled ? { ...process.env, INBOX_BACKEND: 'json' } : process.env);
  const metaGatewayInbox: InboxStore = gatewayInboxDisabled
    ? new DisabledInboxStore('gateway')
    : createInboxStore(gatewayInboxCfg, path.join(path.dirname(config.OWNER_STORAGE_PATH), 'meta-gateway-inbox.json'));
  const metaClientInbox: InboxStore = createInboxStore(clientInboxCfg, path.join(path.dirname(config.STORAGE_PATH), 'meta-client-inbox.json'));
  let inboxStopping = false;
  let pendingInboxClaims = 0;   // claims in flight: shutdown must wait for them, or their items would run against closed pools
  // A transient failure here (the inbox database not accepting connections yet at the exact moment this process
  // started) must not disable the inbox until someone restarts the process. `inboxReady` is reassigned on every
  // retry, so every fresh `await inboxReady` picks up the latest attempt - a caller mid-flight when an attempt
  // fails still gets that attempt's rejection (still an honest 503), but the NEXT caller gets a new attempt
  // instead of the same permanently-rejected promise. Retries stop once init succeeds.
  let inboxReady: Promise<void>;
  let inboxInitOk = false;
  let inboxInitLastError: string | null = null;
  let inboxInitAttempts = 0;
  const attemptInboxInit = (): void => {
    inboxReady = Promise.all([metaGatewayInbox.init(), metaClientInbox.init()]).then(() => undefined).then(
      () => { inboxInitOk = true; inboxInitLastError = null; inboxInitAttempts = 0; },
      (err) => {
        inboxInitOk = false;
        inboxInitLastError = err instanceof Error ? err.message : String(err);
        console.error('[INBOX_INIT_FAILED]', err);
        notifySystemAlert({
          key: 'inbox-init-failed', severity: 'critical', title: 'Inbox could not start',
          message: 'The message inbox could not be initialised. Inbound messages are refused (503) until it recovers; nothing falls back to a file. Retrying automatically.',
          details: { error: inboxInitLastError, backend: clientInboxCfg.backend, attempt: inboxInitAttempts + 1 },
        });
        const delayMs = Math.min(2_000 * 2 ** inboxInitAttempts, 30_000);
        inboxInitAttempts += 1;
        setTimeout(attemptInboxInit, delayMs).unref();
        throw err;   // this attempt's own promise stays rejected for whoever is already awaiting it
      },
    );
  };
  attemptInboxInit();
  console.log(`  Inbox backend: gateway=${metaGatewayInbox.backend}${gatewayInboxDisabled ? ' (disabled on this process)' : ''} client=${metaClientInbox.backend}`);
  // Durable, retried forwarding of delivery statuses from the gateway to the clients (stage B2, step 2).
  storage.attachEarlyStatusJournal(path.join(path.dirname(config.STORAGE_PATH), 'meta-early-statuses.jsonl'));
  const metaStatusQueue = new MetaStatusQueue(path.join(path.dirname(config.OWNER_STORAGE_PATH), 'meta-status-forward.jsonl'));

  app.set('trust proxy', 1);
  app.use(express.json({
    limit: '24mb',
    // Capture the raw body so Meta webhook HMAC verification can run on the exact
    // bytes Meta signed. Without this the parser consumes the stream first.
    verify: (req, _res, buf) => { (req as express.Request & { rawBody?: Buffer }).rawBody = buf; },
  }));
  app.use(express.urlencoded({ extended: false }));

  // Gate for POST /webhooks/meta/whatsapp — the route that takes traffic straight
  // from Meta. Rejects any request whose X-Hub-Signature-256 does not match an
  // HMAC of the raw body keyed by META_APP_SECRET, before it reaches enqueue.
  // When META_APP_SECRET is unset we do NOT block (pending the rollout audit of
  // existing clients — see docs/safety-speed-deploy-plan-2026-09-02.md B.1 step 3).
  const verifyMetaSignature = createMetaSignatureVerifier(() => config.META_APP_SECRET);

  const managedClientForOwnerToken = (provided: unknown): ManagedClient | null => {
    if (typeof provided !== 'string' || !provided.trim()) return null;
    const right = Buffer.from(provided.trim());
    return ownerStorage.getClients().find((client) => {
      const left = Buffer.from(client.ownerAccessToken || '');
      return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
    }) ?? null;
  };

  const alertForClient = (client: ManagedClient, input: any): SystemAlert => ({
    key: `client:${client.id}:${String(input?.key || 'unknown').slice(0, 160)}`,
    severity: input?.severity === 'critical' ? 'critical' : 'warning',
    title: String(input?.title || 'Client alert').slice(0, 160),
    message: String(input?.message || '').slice(0, 2000),
    details: {
      ...(input?.details && typeof input.details === 'object' && !Array.isArray(input.details) ? input.details : {}),
      clientId: client.id,
      clientName: client.name,
      managementUrl: client.managementUrl,
    },
  });

  const inspectMetaTriggerAvailability = async (
    requester: ManagedClient,
    triggerPhrase: string,
    routeId?: string,
    routeKind: MetaGatewayRoute['routeKind'] = 'campaign',
  ) => {
    const normalizedTrigger = normalizeMetaTrigger(triggerPhrase);
    if (!normalizedTrigger) return { available: false, conflicts: [], sameClientConflicts: [], crossClientConflicts: [] };
    // docs/gateway-dedicated-number-scope-plan-2026-10-13.md section 4.1: this is the module-level
    // metaPhoneScope() below - kept as a local alias here (not inlined at the two call sites) so
    // this function's own history / diff stays readable; the rule itself lives in one place.
    const metaTriggerScope = metaPhoneScope;
    const requesterScope = metaTriggerScope(requester);
    // Scoped BEFORE querying: a client on a dedicated number must not be blocked by an unrelated client - on the
    // shared number or on a different dedicated number - being unreachable. Only requester's own scope is ever
    // queried or required to answer, so the "unavailable" fail-closed below stays scoped too, not fleet-wide.
    const metaClients = ownerStorage.getClients().filter((client) =>
      client.whatsappProvider === 'META_CLOUD_API' && client.managementUrl && client.ownerAccessToken && client.provisioningStatus !== 'disabled'
      && (client.id === requester.id || metaTriggerScope(client) === requesterScope));
    const results = await Promise.all(metaClients.map(async (client) => {
      const routeResult = await fetchClientAsOwner<MetaGatewayRoute[]>(client, '/owner-api/meta-routes');
      if (routeResult.ok && Array.isArray(routeResult.body)) return { client, result: routeResult };
      if (routeResult.status !== 404) return { client, result: routeResult };
      const campaignResult = await fetchClientAsOwner<Campaign[]>(client, '/owner-api/campaigns');
      return {
        client,
        result: campaignResult.ok && Array.isArray(campaignResult.body)
          ? { ...campaignResult, body: campaignsToMetaGatewayRoutes(campaignResult.body) }
          : campaignResult,
      };
    }));
    const unavailable = results.filter(({ result }) => !result.ok || !Array.isArray(result.body));
    if (unavailable.length) throw new Error(`Could not verify Meta triggers for ${unavailable.length} managed client(s).`);
    const conflicts: Array<{ clientId: string; routeId: string; routeKind: MetaGatewayRoute['routeKind']; routeName: string; triggerPhrase: string; exact: boolean }> = [];
    for (const { client, result } of results) {
      for (const route of result.body as MetaGatewayRoute[]) {
        if (client.id === requester.id && route.id === routeId && route.routeKind === routeKind) continue;
        if (!metaCampaignReservesTrigger(route)) continue;
        const otherTrigger = normalizeMetaTrigger(route.triggerPhrase || '');
        const exact = otherTrigger === normalizedTrigger;
        const overlaps = exact || otherTrigger.includes(normalizedTrigger) || normalizedTrigger.includes(otherTrigger);
        if (!otherTrigger || !overlaps) continue;
        conflicts.push({ clientId: client.id, routeId: route.id, routeKind: route.routeKind, routeName: route.name, triggerPhrase: route.triggerPhrase, exact });
      }
    }
    const sameClientConflicts = conflicts.filter((conflict) => conflict.clientId === requester.id);
    const crossClientConflicts = conflicts.filter((conflict) => conflict.clientId !== requester.id);
    const blockingCrossClientConflicts = crossClientConflicts.filter((conflict) => conflict.exact);
    const warningConflicts = [...sameClientConflicts, ...crossClientConflicts.filter((conflict) => !conflict.exact)];
    return {
      available: blockingCrossClientConflicts.length === 0,
      conflicts,
      sameClientConflicts,
      crossClientConflicts,
      blockingCrossClientConflicts,
      warning: warningConflicts.length
        ? 'אזהרה: קיים מסלול פעיל עם משפט טריגר זהה או דומה. במקרה של התאמה לשני מסלולים, סדר העדיפות של הניתוב יקבע מי מהם יופעל.'
        : undefined,
      warningCode: warningConflicts.length ? 'META_TRIGGER_OVERLAP' : undefined,
    };
  };

  const campaignWouldReserveTrigger = (active: boolean, endAt?: string): boolean => {
    if (!active) return false;
    if (!endAt) return true;
    const end = new Date(endAt).getTime();
    return Number.isNaN(end) || end >= Date.now();
  };

  type MetaTriggerVerification = {
    ok: boolean;
    status: number;
    error?: string;
    code?: string;
    warning?: string;
    warningCode?: string;
  };

  const verifyMetaTriggerBeforeActivation = async (
    triggerPhrase: string,
    routeId?: string,
    routeKind: MetaGatewayRoute['routeKind'] = 'campaign',
    blockOccupied = true,
  ): Promise<MetaTriggerVerification> => {
    if (config.WHATSAPP_PROVIDER !== 'META_CLOUD_API') return { ok: true, status: 200 };
    const ownerToken = process.env.OWNER_ACCESS_TOKEN?.trim();
    if (!ownerToken) return { ok: false, status: 503, error: 'לא ניתן לבדוק כרגע אם משפט הטריגר פנוי. יש לפנות למנהל המערכת.', code: 'META_TRIGGER_CHECK_UNAVAILABLE' };
    try {
      const url = new URL('/internal/meta/trigger-availability', config.META_GATEWAY_BASE_URL).toString();
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Owner-Token': ownerToken },
        body: JSON.stringify({ triggerPhrase, routeId, routeKind, campaignId: routeKind === 'campaign' ? routeId : undefined }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = await response.json().catch(() => ({})) as {
        available?: boolean;
        error?: string;
        warning?: string;
        warningCode?: string;
      };
      if (!response.ok) return { ok: false, status: response.status, error: body.error || 'בדיקת משפט הטריגר נכשלה.', code: 'META_TRIGGER_CHECK_UNAVAILABLE' };
      if (body.available !== true && blockOccupied) return { ok: false, status: 409, error: 'משפט הטריגר הזה כבר תפוס אצל לקוח Meta אחר. יש לבחור משפט טריגר אחר.', code: 'META_TRIGGER_OCCUPIED' };
      if (body.available !== true) return { ok: true, status: 200, warning: 'משפט הטריגר תפוס כרגע אצל לקוח אחר. ניתן לשמור את הבוט כבוי, אך לא יהיה ניתן להפעיל אותו.', warningCode: 'META_TRIGGER_OCCUPIED_DRAFT' };
      return { ok: true, status: 200, warning: body.warning, warningCode: body.warningCode };
    } catch (err) {
      console.error('[META_TRIGGER_CHECK_FAILED]', err);
      return { ok: false, status: 503, error: 'לא ניתן לבדוק כרגע אם משפט הטריגר פנוי. נסה שוב בעוד רגע.', code: 'META_TRIGGER_CHECK_UNAVAILABLE' };
    }
  };

  const withMetaTriggerWarning = <T extends object>(value: T, verification: MetaTriggerVerification): T & {
    warning?: string;
    warningCode?: string;
  } => verification.warning
    ? { ...value, warning: verification.warning, warningCode: verification.warningCode }
    : value;

  app.post('/internal/meta/trigger-availability', async (req, res) => {
    const requester = managedClientForOwnerToken(req.get('x-owner-token'));
    if (!requester || requester.whatsappProvider !== 'META_CLOUD_API') {
      res.status(401).json({ error: 'Managed client token is invalid' });
      return;
    }
    if (requester.provisioningStatus === 'disabled') {
      res.status(409).json({ error: 'Managed client is disabled in the central gateway' });
      return;
    }
    const triggerPhrase = String(req.body?.triggerPhrase || '').trim();
    if (!triggerPhrase) {
      res.status(400).json({ error: 'Trigger phrase is required' });
      return;
    }
    try {
      const routeKind = req.body?.routeKind === 'service_bot' ? 'service_bot' : 'campaign';
      const routeId = String(req.body?.routeId || req.body?.campaignId || '').trim() || undefined;
      res.json(await inspectMetaTriggerAvailability(requester, triggerPhrase, routeId, routeKind));
    } catch (err) {
      console.error('[META_TRIGGER_REGISTRY_FAILED]', err);
      res.status(503).json({ error: 'Could not verify all managed Meta campaign triggers' });
    }
  });

  app.post('/internal/client-alerts', (req, res) => {
    const client = managedClientForOwnerToken(req.get('x-owner-token'));
    if (!client) {
      res.status(401).json({ error: 'Managed client token is invalid' });
      return;
    }
    notifySystemAlert(alertForClient(client, req.body));
    res.json({ ok: true });
  });

  app.get('/client/login', (_req, res) => {
    res.sendFile(path.join(publicDir, 'login.html'));
  });
  app.get('/login', (_req, res) => {
    res.redirect('/client/login');
  });
  app.get('/owner/login', (_req, res) => {
    res.sendFile(path.join(ownerPublicDir, 'login.html'));
  });
  // Cheap liveness probe for the container HEALTHCHECK / proxy. Deliberately
  // touches nothing — no storage, no getCampaigns()/queue stats/failed deliveries —
  // so it still answers 200 fast when the event loop is busy or storage is mid
  // migration. The heavy /health below stays for the dashboard.
  mountVcfLinkRoutes(app);

  app.get('/health/live', (_req, res) => {
    res.status(200).json({ ok: true, live: true });
  });

  app.get('/health', (_req, res) => {
    const campaigns = storage.getCampaigns();
    const activeCampaigns = campaigns.filter((campaign) => campaign.runtimeStatus === 'active');
    const queueStats = storage.getContactQueueStats();
    // Only the timestamp of the latest Twilio event is public: the events themselves carry participants' phone numbers and message text.
    const lastTwilioEventAt = getTwilioEvents(1)[0]?.at ?? null;
    const whatsappHealth = getWhatsAppHealth(storage.getClientProfile().whatsappPhone);
    res.json({
      ok: true,
      clientConfigured: Boolean(process.env.CLIENT_ACCESS_TOKEN?.trim()),
      whatsappProvider: config.WHATSAPP_PROVIDER,
      metaDedicatedNumber: config.WHATSAPP_PROVIDER === 'META_CLOUD_API' ? config.META_DEDICATED_NUMBER : undefined,
      twilioConfigured: twilioConfigured(),
      googleConnected: isGoogleConnected(),
      readonlyDashboard: config.CLIENT_READONLY_DASHBOARD,
      serviceExpiresAt: config.CLIENT_SERVICE_EXPIRES_AT || null,
      campaigns: {
        total: campaigns.length,
        active: activeCampaigns.length,
        scheduled: campaigns.filter((campaign) => campaign.runtimeStatus === 'scheduled').length,
        ended: campaigns.filter((campaign) => campaign.runtimeStatus === 'ended').length,
        disabled: campaigns.filter((campaign) => campaign.runtimeStatus === 'disabled').length,
      },
      contactQueue: queueStats,
      outbox: { ...storage.getOutboxHealth(), deliveryFailed: storage.getFailedDeliveries(100).length },
      storage: storage.getStorageHealth(),
      alerts: {
        emailConfigured: systemAlertEmailConfigured(),
      },
      // Surfaces a stuck inbox even though `ok` above stays true - `ok` is read by broader health/redeploy
      // checks that predate this and changing its meaning is a separate decision; this is additive.
      inboxInit: { ok: inboxInitOk, lastError: inboxInitLastError },
      conversations: {
        pending: conversationState.size(),
        durableTimers: storage.getDurableTimerHealth(),
        flowHealth: getFlowHealthSnapshot(),
        metaGatewayInbox: inboxHealth.gateway,
        metaClientInbox: inboxHealth.client,
        inboxOldestDueAgeMs: { gateway: inboxHealth.gatewayOldestMs, client: inboxHealth.clientOldestMs },
      },
      whatsapp: {
        ...whatsappHealth,
        shouldRun: storage.hasCampaignsNeedingBot(),
      },
      twilio: {
        configured: twilioConfigured(),
        lastEventAt: lastTwilioEventAt,
      },
      // Numbers only (no participant data): how long the Node event loop was blocked in the last ~10 minutes.
      eventLoop: getEventLoopLagSnapshot(),
    });
  });

  const twilioInboundMeta = (payload: any) => ({
    // Twilio's dynamically-created quick replies use numeric ButtonPayload ids;
    // the visible ButtonText is needed to distinguish navigation buttons from
    // numbered options in the current Service Bot node.
    body: String(payload?.ButtonText ?? payload?.ButtonPayload ?? payload?.ListId ?? payload?.Body ?? '').trim(),
    from: String(payload?.From ?? '').trim(),
    to: String(payload?.To ?? '').trim(),
    id: String(payload?.MessageSid ?? payload?.SmsMessageSid ?? (String(payload?.From ?? '') + ':' + Date.now())),
    profileName: String(payload?.ProfileName ?? '').trim(),
    media: Number(payload?.NumMedia || 0) > 0 ? {
      kind: String(payload?.MediaContentType0 || '').startsWith('image/') ? 'image'
        : String(payload?.MediaContentType0 || '').startsWith('video/') ? 'video'
          : String(payload?.MediaContentType0 || '').startsWith('audio/') ? 'audio'
            : 'document',
      mimeType: String(payload?.MediaContentType0 || '').trim() || undefined,
      providerUrl: String(payload?.MediaUrl0 || '').trim() || undefined,
    } as IncomingWhatsAppMessage['media'] : undefined,
  });

  const handleTwilioInboundForStorage = async (payload: any): Promise<void> => {
    const meta = twilioInboundMeta(payload);
    if (!meta.from) throw new Error('Missing From');
    recordTwilioEvent({
      direction: 'inbound',
      status: 'received',
      from: meta.from,
      to: meta.to,
      body: meta.body,
      messageSid: meta.id,
    });
    const provider = new TwilioProvider();
    await handleIncomingWhatsAppMessage({
      id: meta.id,
      from: meta.from,
      to: meta.to,
      body: meta.body,
      media: meta.media,
      hasUserSignal: Boolean(meta.body || meta.media),
      timestamp: Math.floor(Date.now() / 1000),
      async getDisplayName() {
        return meta.profileName;
      },
    }, storage, {
      sendMessage: (target, message) => provider.sendMessage(target, message),
      sendFile: (target, filePath, caption, options) => provider.sendFile(target, filePath, caption, options),
      sendContactCards: (target, contacts, displayName) => provider.sendContactCards(target, contacts, displayName),
      sendContentTemplate: (target, contentSid, contentVariables) => provider.sendContentTemplate(target, contentSid, contentVariables),
      sendInteractiveButtons: (target, text, buttons) => provider.sendInteractiveButtons(target, text, buttons),
      sendInteractiveList: (target, text, buttonText, items) => provider.sendInteractiveList(target, text, buttonText, items),
      resolvePhone: async (jid) => jid.replace(/^whatsapp:/, '').replace(/^\+/, ''),
    }, 'webhook');
  };

  // Delivery statuses arrive on the same webhook as inbound messages but under `statuses`.
  // They carry the wamid we stored as providerMessageId, so the client that sent the message
  // can record whether it was actually delivered/read or failed after the API accepted it.
  const handleMetaStatusesForStorage = (payload: any): boolean => {
    const value = payload?.entry?.[0]?.changes?.[0]?.value;
    const statuses = value?.statuses;
    if (!Array.isArray(statuses) || !statuses.length) return false;
    const phoneNumberId = String(value?.metadata?.phone_number_id || '').trim() || undefined;
    let changed = false;
    for (const status of statuses) {
      const wamid = String(status?.id || '').trim();
      const rawStatus = String(status?.status || '').trim();
      if (!wamid || !['sent', 'delivered', 'read', 'failed'].includes(rawStatus)) continue;
      const errorDetail = Array.isArray(status?.errors) && status.errors[0]
        ? `${status.errors[0].code ?? ''} ${status.errors[0].title ?? status.errors[0].message ?? ''}`.trim()
        : undefined;
      const recipient = String(status?.recipient_id || '').replace(/\D/g, '');
      // Exact matching only: our attempt id (biz_opaque_callback_data) when the send was tagged, else the provider message id.
      const outcome = storage.applyMetaStatus({
        wamid,
        status: rawStatus as 'sent' | 'delivered' | 'read' | 'failed',
        timestamp: Number(status?.timestamp) || undefined,
        recipientId: recipient || undefined,
        attemptId: typeof status?.biz_opaque_callback_data === 'string' ? status.biz_opaque_callback_data : undefined,
        phoneNumberId,
        error: errorDetail,
      }, { expectedPhoneNumberId: config.META_PHONE_NUMBER_ID || undefined });
      if (outcome.result === 'applied') changed = true;
      const updated = outcome.message;
      if (outcome.result === 'mismatch') {
        console.warn(`[META_STATUS_MISMATCH] wamid=${wamid} attempt=${outcome.attemptId ?? ''} status=${rawStatus} - matched an id but recipient/business number disagree; not applied`);
      } else if (updated) {
        if (rawStatus === 'failed' && outcome.result === 'applied') {
          console.error(`[META_DELIVERY_FAILED] to=${updated.to} wamid=${wamid} error=${errorDetail ?? ''}`);
          const firstError = Array.isArray(status?.errors) ? status.errors[0] : undefined;
          notifySystemAlert({
            key: `meta-delivery-failed:${firstError?.code ?? 'unknown'}`,
            severity: isMetaAuthError(Number(firstError?.code) === 190 ? 401 : 0, { error: firstError }) ? 'critical' : 'warning',
            title: 'Meta delivery failed',
            message: 'Meta reported a failed delivery for a WhatsApp message that this service sent.',
            details: {
              to: updated.to,
              wamid,
              error: errorDetail ?? '',
              provider: config.WHATSAPP_PROVIDER,
              clientName: config.CLIENT_NAME || undefined,
            },
          });
        }
        else console.log(`[META_DELIVERY] to=${updated.to} wamid=${wamid} status=${rawStatus} result=${outcome.result}`);
      } else if (outcome.result === 'foreign') {
        console.log(`[META_STATUS_FOREIGN] wamid=${wamid} status=${rawStatus} - tagged with an attempt id that is not ours`);
      } else {
        const label = rawStatus === 'failed' ? '[META_DELIVERY_UNTRACKED_FAILED]' : '[META_DELIVERY_UNTRACKED]';
        console.log(`${label} to=whatsapp:${recipient} wamid=${wamid} status=${rawStatus} error=${errorDetail ?? ''}`);
      }
    }
    return changed;
  };

  const clientButtonKeys = loadClientButtonKeys();
  const handleMetaInboundForStorage = async (payload: any): Promise<void> => {
    const value = payload?.entry?.[0]?.changes?.[0]?.value;
    if (Array.isArray(value?.statuses)) {
      handleMetaStatusesForStorage(payload);
      return;
    }
    const message = value?.messages?.[0];
    if (!message?.from || !message?.id) {
      console.log('[META_WEBHOOK_IGNORED] reason=no_messages');
      return;
    }
    const contact = value?.contacts?.[0];
    let body = getMetaInboundBody(message);
    const isButtonReply = isMetaButtonReply(message);
    const mediaPayload = message?.image || message?.video || message?.audio || message?.document || message?.sticker;
    const mediaKind = ['image', 'video', 'audio', 'document', 'sticker'].includes(String(message?.type || ''))
      ? String(message.type) as NonNullable<IncomingWhatsAppMessage['media']>['kind']
      : undefined;
    // Signed reply buttons (v1): verified and ownership-checked before anything else. A bad one is dropped (never treated as legacy). A
    // valid one is only reported for now: nothing issues v1 ids yet, and answering/jumping on them arrives in later stages.
    let signedJump: { resultId: string; stepId: string; optionId: string; rev: string } | undefined;
    const tapId = isButtonReply ? interactiveReplyId(message) : '';
    if (isV1ButtonId(tapId)) {
      const senderPhone = String(message.from).replace(/\D/g, '');
      const verdict = verifyClientButton(tapId, senderPhone, clientButtonKeys, {
        findResult: (resultId, phone) => storage.getResultsForPhoneKey(phone).find((result) => result.id === resultId),
        getCampaign: (campaignId) => storage.getCampaigns().find((campaign) => campaign.id === campaignId),
        getCurrentRun: (phone) => storage.getCurrentRun(phone),
      });
      if (verdict.kind === 'reject') console.warn('[META_V1_BUTTON_REJECTED]', `reason=${verdict.reason}`, message.id, senderPhone);
      else if (verdict.kind === 'verified') {
        // The question she is being asked right now: an ordinary answer, so the flow gets the option id exactly as with a legacy button.
        // Any other (older) button is not acted on yet (resume / jump come in later stages).
        const pending = conversationState.findByPhone(senderPhone);
        const onCurrentQuestion = pending?.kind === 'decision' && pending.stepId === verdict.claims.stepId && pending.campaignResultId === verdict.claims.resultId;
        // The question she stopped at (its time ran out; kept open for 24h): resumes exactly as the typed answer / the old button id does.
        const onStoppedQuestion = !onCurrentQuestion && isStoppedQuestion(senderPhone, verdict.claims.resultId, verdict.claims.stepId);
        if (onCurrentQuestion || onStoppedQuestion) {
          console.log(onStoppedQuestion ? '[META_V1_BUTTON_RESUME]' : '[META_V1_BUTTON_ANSWER]', message.id, senderPhone, `step=${verdict.claims.stepId}`);
          body = verdict.claims.optionId;
        } else if (process.env.META_BUTTON_JUMP === '1') {
          // An older question's button: the flow takes her back to that branch (only if the campaign allows it, checked again under the sender lock).
          console.log('[META_V1_BUTTON_JUMP]', message.id, senderPhone, `step=${verdict.claims.stepId}`);
          body = verdict.claims.optionId;
          signedJump = { resultId: verdict.claims.resultId, stepId: verdict.claims.stepId, optionId: verdict.claims.optionId, rev: verdict.claims.rev };
        } else {
          console.log('[META_V1_BUTTON_VERIFIED]', message.id, senderPhone, `step=${verdict.claims.stepId}`, 'no_action_yet');
        }
      }
      if (verdict.kind === 'reject' || (verdict.kind === 'verified' && body === tapId)) return;
    }
    const provider = new MetaCloudProvider();
    console.log('[META_INBOUND]', message.id, message.from, body.slice(0, 120), `type=${String(message?.type || 'unknown')}`);
    await handleIncomingWhatsAppMessage({
      id: String(message.id),
      from: 'whatsapp:' + String(message.from),
      to: 'whatsapp:' + normalizeSharePhone(config.META_DISPLAY_PHONE_NUMBER),
      // R5: the Meta webhook payload's `from` IS the sender's phone (Meta
      // sends it digits-only, no "whatsapp:" prefix) - populate it here
      // instead of leaving messageFlow.ts to resolve it later via
      // transport.resolvePhone. Without this, a needs_review block created
      // from this path had no senderPhone at all, so
      // conversationState.findByPhone() and localMetaPendingRoute()
      // (below) could never find it again for a follow-up reply (the
      // independent review's R5 repro).
      senderPhone: String(message.from).replace(/\D/g, ''),
      body,
      hasUserSignal: Boolean(body || isButtonReply || mediaPayload),
      isButtonReply,
      signedJump,
      replyToMessageId: String(message?.context?.id || '').trim() || undefined,
      media: mediaKind && mediaPayload ? {
        kind: mediaKind,
        mimeType: String(mediaPayload?.mime_type || '').trim() || undefined,
        fileName: String(mediaPayload?.filename || '').trim() || undefined,
        providerMediaId: String(mediaPayload?.id || '').trim() || undefined,
      } : undefined,
      timestamp: Number(message.timestamp) || Math.floor(Date.now() / 1000),
      async getDisplayName() { return String(contact?.profile?.name || '').trim(); },
    }, storage, provider, 'webhook');
  };

  app.get('/webhooks/meta/whatsapp', (req, res) => {
    const mode = String(req.query['hub.mode'] || '');
    const token = String(req.query['hub.verify_token'] || '');
    const challenge = String(req.query['hub.challenge'] || '');
    if (mode === 'subscribe' && config.META_VERIFY_TOKEN && token === config.META_VERIFY_TOKEN) { res.status(200).send(challenge); return; }
    res.status(403).send('Meta webhook verification failed');
  });

  // Campaign route lists for gateway routing are read through a short-lived
  // cache with stale-while-revalidate semantics. On a shared Meta number every
  // inbound message fans out to every managed client; without this, a burst of
  // traffic means tens of concurrent /owner-api/meta-routes calls landing on
  // each client exactly while it is busy running its own campaign flow, which
  // is how one loaded client drags routing down for every quiet client sharing
  // the number. A background refresh keeps entries warm so the hot path almost
  // never waits on the network; the existing fail-closed behaviour still
  // applies whenever no fresh value is available.
  const ROUTES_REFRESH_INTERVAL_MS = 2_000;
  const routesCache = new AsyncExpiringCache<MetaGatewayRoute[]>(META_CAMPAIGN_CACHE_TTL_MS);

  const fetchRoutesForClient = async (client: ManagedClient): Promise<MetaGatewayRoute[]> => {
    const result = await fetchClientAsOwner<MetaGatewayRoute[]>(client, '/owner-api/meta-routes', {
      signal: AbortSignal.timeout(3_000),
    });
    if (!result.ok || !Array.isArray(result.body)) {
      throw new Error('meta-routes fetch failed with status ' + result.status);
    }
    return result.body;
  };

  const getCachedRoutes = async (client: ManagedClient): Promise<MetaGatewayRoute[] | 'unavailable'> => {
    const cacheHit = routesCache.isFresh(client.id);
    try {
      const routes = await routesCache.get(client.id, () => fetchRoutesForClient(client));
      console.log(cacheHit ? '[META_ROUTES_CACHE_HIT]' : '[META_ROUTES_CACHE_MISS]', client.id);
      return routes;
    } catch {
      // Same fail-closed contract as a routing lookupFailure today: a client we
      // cannot get a fresh route list for must not be routed past.
      return 'unavailable';
    }
  };

  // Runs in the background, not inside routeMetaGatewayInbound, so route lists
  // are refreshed well before their TTL expires and the hot path keeps hitting
  // a fresh cache instead of a live fetch. A refresh failure here is logged and
  // otherwise ignored - the entry simply ages out and the hot path falls back
  // to the same fail-closed path it uses today.
  const refreshAllRoutesCaches = (): void => {
    const clients = ownerStorage.getClients().filter((client) =>
      client.whatsappProvider === 'META_CLOUD_API'
      && client.managementUrl
      && client.ownerAccessToken
      && client.provisioningStatus !== 'disabled');
    for (const client of clients) {
      void routesCache.get(client.id, () => fetchRoutesForClient(client)).catch((err) => {
        console.warn('[META_ROUTES_CACHE_REFRESH_FAILED]', client.id, err);
      });
    }
  };
  setInterval(refreshAllRoutesCaches, ROUTES_REFRESH_INTERVAL_MS);

  // Fired whenever some OTHER client's failure is the reason a message for a
  // different, healthy client on the same shared Meta number could not be
  // routed immediately (or, in the fallback-only case, could not be routed at
  // all). Keyed per blocking client so repeat failures from the same client
  // collapse under the existing 30-minute alert throttle instead of spamming,
  // while a second client failing independently still gets its own alert.
  const alertClientBlockingPeers = (client: ManagedClient, reason: string, extra?: Record<string, unknown>): void => {
    notifySystemAlert({
      key: `meta-gateway-client-blocking-peers-${client.id}`,
      severity: 'warning',
      title: 'A client is blocking Meta routing for other clients',
      message: `"${client.name}" (${client.id}) could not confirm ${reason} on the shared Meta number. Messages meant for other clients on this number may be delayed or retried until this client recovers.`,
      details: { clientId: client.id, clientName: client.name, reason, ...extra },
    });
  };

  const gatewayButtonKeys = loadGatewayButtonKeys();
  /** With signed buttons on, an option whose id cannot fit is a configuration error caught at save time, not a silent downgrade at send time. */
  const rejectOversizedButtonIds = (conversation: unknown, res: express.Response): boolean => {
    if (!buttonIssuanceEnabled()) return false;
    let oversized: ReturnType<typeof oversizedButtonOptions> = [];
    try { oversized = oversizedButtonOptions(conversation as any); } catch (err) { console.error('[BUTTON_V1_CONFIG_ERROR] save-time check', err); return false; }
    if (!oversized.length) return false;
    res.status(400).json({ error: `מזהי שלב/אפשרות ארוכים מדי לכפתור חתום: ${oversized.slice(0, 5).map((item) => `${item.stepId}/${item.optionId}`).join(', ')}. קצרו אותם.` });
    return true;
  };
  const routeMetaGatewayInbound = async (payload: any): Promise<{ handled: boolean; reason?: string }> => {
    const value = payload?.entry?.[0]?.changes?.[0]?.value;
    const message = value?.messages?.[0];
    if (!message?.from || !message?.id) {
      console.log('[META_WEBHOOK_IGNORED] reason=no_messages');
      return { handled: true };
    }

    const phoneNumberId = String(value?.metadata?.phone_number_id || '').trim();
    const displayPhoneNumber = normalizeGatewayPhone(String(value?.metadata?.display_phone_number || ''));
    const allMetaClients = ownerStorage.getClients()
      .filter((client) => client.whatsappProvider === 'META_CLOUD_API'
        && client.managementUrl
        && client.ownerAccessToken
        && client.provisioningStatus !== 'disabled');
    if (!allMetaClients.length) {
      return { handled: false, reason: 'No managed Meta clients configured for gateway routing' };
    }

    const exactPhoneIdClients = phoneNumberId
      ? allMetaClients.filter((client) => String(client.metaPhoneNumberId || '').trim() === phoneNumberId)
      : [];
    const exactDisplayClients = displayPhoneNumber
      ? allMetaClients.filter((client) => normalizeGatewayPhone(client.metaDisplayPhoneNumber || '') === displayPhoneNumber)
      : [];

    // 4.5: phone_number_id ALONE decides whether this envelope is for the shared admin number -
    // display_phone_number only breaks the tie when the id is missing (its existing fallback role
    // for exactDisplayClients above is unchanged). Before this, the two fields were OR'd together,
    // so a phone_number_id/display_phone_number pair that disagreed about which number this is
    // could route a dedicated-number message into the shared group once 4.2 below starts scoping
    // that group - the id is the stable identifier, so it wins; the mismatch is only logged.
    const sharedMetaPhoneNumberId = String(config.META_PHONE_NUMBER_ID || '').trim();
    const sharedMetaDisplayPhoneNumber = normalizeGatewayPhone(config.META_DISPLAY_PHONE_NUMBER || '');
    let sharedAdminNumber: boolean;
    if (phoneNumberId) {
      sharedAdminNumber = Boolean(sharedMetaPhoneNumberId) && phoneNumberId === sharedMetaPhoneNumberId;
      const displaySaysShared = Boolean(displayPhoneNumber) && Boolean(sharedMetaDisplayPhoneNumber) && displayPhoneNumber === sharedMetaDisplayPhoneNumber;
      if (displayPhoneNumber && sharedMetaDisplayPhoneNumber && displaySaysShared !== sharedAdminNumber) {
        notifySystemAlert({
          key: `meta-gateway-metadata-conflict-${phoneNumberId}`,
          severity: 'warning',
          title: 'מטא-דאטה סותרת בהודעה נכנסת מ-Meta',
          message: `הודעה נכנסת הגיעה עם phone_number_id=${phoneNumberId} ו-display_phone_number שלא עקבי איתו (אחד מהם מצביע על המספר המשותף, השני לא). נותב לפי phone_number_id, שהוא המזהה היציב.`,
          details: { phoneNumberId, displayPhoneNumber },
        });
      }
    } else {
      sharedAdminNumber = Boolean(displayPhoneNumber) && Boolean(sharedMetaDisplayPhoneNumber) && displayPhoneNumber === sharedMetaDisplayPhoneNumber;
    }

    // 4.2: a message to the shared number must never reach a client on a dedicated number - it
    // cannot be that client's real target, and removing it here only narrows the fail-closed scan
    // below to clients that could actually own this conversation; it never weakens fail-closed
    // itself. The dedicated-number branches above are untouched - they already resolve to exactly
    // that one client (or client-pair via the display fallback).
    const clients = sharedAdminNumber
      ? allMetaClients.filter((client) => metaPhoneScope(client) === 'shared')
      : exactPhoneIdClients.length
        ? exactPhoneIdClients
        : exactDisplayClients.length
          ? exactDisplayClients
          : [];

    if (!clients.length) {
      console.log('[META_GATEWAY_IGNORED] reason=no_matching_phone_number', phoneNumberId || displayPhoneNumber);
      return { handled: true };
    }

    const fromKey = normalizeGatewayPhone(String(message.from));
    const body = getMetaInboundBody(message);
    const normalizedBody = normalizeGatewayText(body);

    // Signed reply buttons (v1): a tap is not a trigger. A valid one goes straight to the client that issued it - no pending-route fan-out,
    // no handover. Anything that claims to be v1 and is not valid is dropped here and never falls back to the legacy path. Ids that are
    // not v1 take the existing path below, untouched. (Nothing issues v1 ids yet.)
    const tapId = isMetaButtonReply(message) ? interactiveReplyId(message) : '';
    if (isV1ButtonId(tapId)) {
      const decision = decideGatewayButton(tapId, gatewayButtonKeys, new Set(clients.map((client) => client.id)));
      if (decision.action === 'reject') {
        console.warn('[META_GATEWAY_V1_REJECTED]', `reason=${decision.reason}`, message.id, message.from);
        return { handled: true };
      }
      if (decision.action === 'route') {
        const v1Client = clients.find((client) => client.id === decision.clientId)!;
        const sent = await retryTransientMetaOperation(
          () => fetchClientAsOwner(v1Client, '/internal/meta/whatsapp', { method: 'POST', body: JSON.stringify(payload ?? {}) }),
          { onRetry: ({ attempt, result, error }) => console.warn('[META_GATEWAY_RETRY]', v1Client.id, 'attempt=' + attempt, result ? 'status=' + result.status : 'network_error', error ?? '') },
        );
        if (!sent.ok) {
          console.error('[META_GATEWAY_FAILED]', v1Client.id, sent.status, JSON.stringify(sent.body).slice(0, 300));
          throw new Error(`Meta gateway forward failed with status ${sent.status}`);
        }
        console.log('[META_GATEWAY_V1_ROUTED]', message.id, v1Client.id, `result=${decision.claims.resultId}`);
        return { handled: true };
      }
    }

    const campaignsByClient = new Map<string, MetaGatewayRoute[]>();
    const pendingByClient = new Map<string, MetaPendingRouteResponse>();
    // Clients whose LIVE pending-conversation check failed this message, even
    // though their (cached, rarely-failing) route list came back fine. Kept
    // separate from routeListFailures below: a client we simply could not ask
    // "do you own a conversation with this sender right now" still has a
    // known, complete set of active triggers, so it must not vanish from
    // ambiguity detection - only from pending-conversation resolution, where
    // its true state genuinely cannot be determined this message.
    const pendingCheckFailedClients = new Map<string, ManagedClient>();
    const routingStartedAt = Date.now();
    let routeListFailures = 0;
    const routeListFailedClients = new Map<string, ManagedClient>();
    const candidates: Array<{ client: ManagedClient; clientId: string; campaign: MetaGatewayRoute; triggerText: string }> = [];
    await Promise.all(clients.map(async (client) => {
      // Route lists come from the background-refreshed cache so a burst on a
      // shared Meta number does not fan out a live /owner-api/meta-routes call
      // to every client at once. A client we cannot get a fresh list for
      // leaves ambiguity detection genuinely unable to prove correctness (we
      // would not know its active triggers), so this must still block the
      // whole message, exactly as before.
      let campaigns: MetaGatewayRoute[] | 'unavailable';
      try {
        campaigns = await getCachedRoutes(client);
      } catch (err) {
        campaigns = 'unavailable';
      }
      if (campaigns === 'unavailable') {
        routeListFailures += 1;
        routeListFailedClients.set(client.id, client);
        console.error('[META_GATEWAY_CLIENT_SKIPPED]', client.id, new Error('Cached Meta routes unavailable'));
        return;
      }
      campaignsByClient.set(client.id, campaigns);
      for (const campaign of campaigns) {
        if (!campaign.active || (campaign.runtimeStatus && campaign.runtimeStatus !== 'active')) continue;
        const triggerText = normalizeGatewayText(campaign.triggerPhrase ?? '');
        if (triggerText && normalizedBody.includes(triggerText)) candidates.push({ client, clientId: client.id, campaign, triggerText });
      }

      // Pending-conversation state stays exactly as today: a live per-sender
      // lookup, never cached - it grows with the participant count and would
      // leak needless information to the gateway. A 404 just means this
      // client predates the endpoint. As with the old routing-snapshot call,
      // one immediate retry covers a client that was mid-write for a moment,
      // which is far cheaper than bouncing the whole message to the inbox.
      // A failure here does NOT remove this client's campaigns/candidates
      // (registered above) - it only means we do not yet know this client's
      // pending-conversation state for this sender.
      try {
        const fetchPendingRoute = () => fetchClientAsOwner<MetaPendingRouteResponse>(client, '/owner-api/meta-pending-route', {
          method: 'POST',
          body: JSON.stringify({ phone: fromKey }),
          signal: AbortSignal.timeout(3_000),
        });
        let pendingResult: Awaited<ReturnType<typeof fetchPendingRoute>>;
        try {
          pendingResult = await fetchPendingRoute();
        } catch (firstAttemptError) {
          console.warn('[META_GATEWAY_ROUTING_RETRY]', client.id, firstAttemptError);
          pendingResult = await fetchPendingRoute();
        }
        if (pendingResult.ok && pendingResult.body) {
          pendingByClient.set(client.id, pendingResult.body);
        } else if (pendingResult.status !== 404) {
          throw new Error('Meta pending-route lookup failed with status ' + pendingResult.status);
        }
      } catch (err) {
        pendingCheckFailedClients.set(client.id, client);
        console.error('[META_GATEWAY_PENDING_CHECK_FAILED]', client.id, err);
      }
    }));

    // With a shared Meta number, a client whose route list we could not read
    // makes the global routing picture incomplete - never let another
    // client's trigger win while we cannot prove there is no equally-valid
    // trigger on the unreadable one. A client whose LIVE pending-conversation
    // check merely failed does not block here; see pendingCheckFailedClients
    // handling below, at the two places that actually need that answer.
    if (routeListFailures > 0) {
      for (const failedClient of routeListFailedClients.values()) {
        alertClientBlockingPeers(failedClient, 'campaign route list (unavailable past its cache TTL)');
      }
      throw new Error(`Campaign routing incomplete for ${routeListFailures} client(s); refusing unsafe fallback`);
    }

    const eligibleCandidates = preferCampaignMetaRoutes(candidates);
    const { best, ambiguous } = selectMetaRouteCandidate(eligibleCandidates);
    if (ambiguous) {
      console.error('[META_GATEWAY_AMBIGUOUS] reason=ambiguous_trigger', message.id, message.from);
      throw new Error('Ambiguous Meta trigger ownership; refusing cross-client routing');
    }

    let targetClient: ManagedClient | null = best?.client ?? null;
    let routedCampaignId = best?.campaign.id ?? '';
    let routedTriggerText = best?.triggerText ?? '';

    // A fresh trigger match means this sender has moved on, even if some
    // other client (sharing this same Meta number) still thinks it has a
    // conversation open with them - possibly still well inside its own
    // timeout. Clear those before forwarding, so a stale pending
    // conversation on client A can never intercept a reply meant for the
    // brand-new conversation on client B.
    const resumableHandoverOn = process.env.META_RESUMABLE_HANDOVER === '1';
    if (targetClient) {
      // A fresh trigger moves the sender to another client. With the flag on that is only safe when EVERY client of the number can say that
      // it still holds a run of hers and can cancel it durably; otherwise an old run could stay eligible for resumption. Fail closed:
      // the trigger is not delivered (it is retried, like any handover that cannot be confirmed). Messages that are not a trigger do not
      // need the capability and are not held up.
      if (resumableHandoverOn) {
        const lacking = clientsLackingFleetCapabilities(clients, pendingByClient, pendingCheckFailedClients, targetClient.id);
        if (lacking.length) {
          logFleetLackingCapabilities(lacking, clients.length);
          for (const client of lacking) {
            alertClientBlockingPeers(client, 'resumable handover capabilities (upgrade this client before turning META_RESUMABLE_HANDOVER on)', {
              blockedTargetClientId: targetClient.id,
              blockedTargetClientName: targetClient.name,
            });
          }
          throw new Error(`Resumable handover needs every client of this number to report its capabilities; lacking: ${lacking.map((client) => client.id).join(',')}`);
        }
      }
      const knownStaleClients = clients.filter(
        // Only clients that report sender-owned work need an active handover.
        // During a mixed-version deploy, older idle clients still return 200
        // from meta-clear-pending without the new `cancelled` acknowledgement;
        // calling them here would block every fresh trigger even though their
        // own pending-route lookup already showed no sender state to clear.
        // META_RESUMABLE_HANDOVER=1 (default off): also clients that report a run of the sender still eligible for resumption - a finished
        // run or an expired question has no pending state, so before this it was never told that she moved on.
        (client) => client.id !== targetClient!.id
          && Boolean(pendingByClient.get(client.id)?.pending || pendingByClient.get(client.id)?.activeWork
            || (resumableHandoverOn && pendingByClient.get(client.id)?.resumable)),
      );
      // A client whose live pending check failed is an unknown, not a "no" -
      // treating it as "nothing to clear" would let it keep running a real
      // conversation (queued outbox sends, service-bot follow-ups) in
      // parallel with the brand-new one we are about to forward to. Send it
      // the same blind stop-and-confirm call; if it cannot confirm, this
      // falls through to the existing fail-closed retry below exactly as a
      // known-stale client's failure already does.
      const unknownClients = [...pendingCheckFailedClients.values()].filter((client) => client.id !== targetClient!.id);
      const clientsNeedingClear = [...knownStaleClients, ...unknownClients.filter((c) => !knownStaleClients.some((k) => k.id === c.id))];
      if (clientsNeedingClear.length) {
        await Promise.all(clientsNeedingClear.map(async (client) => {
          try {
            const result = await fetchClientAsOwner<{ removed?: number; cancelled?: boolean }>(client, '/owner-api/meta-clear-pending', {
              method: 'POST',
              body: JSON.stringify({ phone: fromKey, toClientId: targetClient!.id }),
              signal: AbortSignal.timeout(3_000),
            });
            if (result.ok && result.body?.cancelled === true) {
              console.log('[META_GATEWAY_CLEAR_PENDING]', client.id, `removed=${result.body?.removed ?? 0}`);
            } else {
              throw new Error(`Campaign cancellation not acknowledged (status=${result.status}); upgrade client before gateway.`);
            }
          } catch (err) {
            // Fail closed. A failed/old client cannot acknowledge that its
            // outgoing work stopped; retry the handover, not an unsafe send.
            console.warn('[META_GATEWAY_CLEAR_PENDING_FAILED]', client.id, err);
            alertClientBlockingPeers(client, 'campaign handover (meta-clear-pending)', {
              blockedTargetClientId: targetClient!.id,
              blockedTargetClientName: targetClient!.name,
            });
            throw err;
          }
        }));
      }
    }

    // META follow-ups are resolved from client-owned pending state, never from
    // the gateway's historical phone session. This prevents a conversation on
    // one customer from capturing a new or follow-up message for another.
    if (!targetClient && !best) {
      // Seeded from the discovery loop's real failures, not just whatever
      // this loop's own map reads happen to throw (they never do - reading a
      // Map cannot fail). Without this, a client that failed its live
      // pending check earlier would be silently treated as "no pending
      // conversation" here, and this fallback could route to a DIFFERENT
      // client while the real (unreachable) owner was never actually asked.
      let pendingLookupFailures = pendingCheckFailedClients.size;
      const pendingMatches = (await Promise.all(clients.map(async (client) => {
        try {
          // pendingByClient was populated by the live per-sender lookup in the
          // discovery loop above, for every client whose check succeeded. A
          // client in pendingCheckFailedClients already counted above and
          // simply has no entry here - not a "no pending conversation" answer.
          const pendingRoute = pendingByClient.get(client.id);
          if (!pendingRoute?.pending) return null;
          // R5: a needs_review hold must still route back to the owning
          // client even with no live campaign to match against - there is no
          // campaign step left to run, only a message to record into that
          // client's heldMessages queue, so campaign-activeness checks below
          // do not apply to it.
          if (pendingRoute.kind === 'needs_review') {
            return { client, campaign: { id: pendingRoute.campaignId || '', name: 'needs_review', triggerType: 1, triggerPhrase: '', suffix: '', active: true } as MetaGatewayRoute };
          }
          if (!pendingRoute.campaignId) return null;
          const routes = campaignsByClient.get(client.id) ?? [];
          const campaign = routes.find((route) => route.id === pendingRoute.campaignId);
          if (!campaign?.active || campaign.runtimeStatus !== 'active') return null;
          return { client, campaign };
        } catch (err) {
          pendingLookupFailures += 1;
          console.warn('[META_GATEWAY_PENDING_LOOKUP_FAILED]', client.id, err);
          return null;
        }
      }))).filter((match): match is { client: ManagedClient; campaign: MetaGatewayRoute } => Boolean(match));

      const fallbackDecision = decideMetaFallbackRoute({
        routeLookupFailures: routeListFailures,
        pendingLookupFailures,
        pendingClientIds: pendingMatches.map((match) => match.client.id),
      });
      if (fallbackDecision.action === 'retry') {
        for (const failedClient of pendingCheckFailedClients.values()) {
          alertClientBlockingPeers(failedClient, 'pending-conversation lookup (no fresh trigger to fall back on)');
        }
        throw new Error(`Pending Meta routing incomplete for ${pendingLookupFailures} client(s); refusing unsafe fallback`);
      }
      if (fallbackDecision.action === 'route') {
        const pendingMatch = pendingMatches.find((match) => match.client.id === fallbackDecision.clientId)!;
        targetClient = pendingMatch.client;
        routedCampaignId = pendingMatch.campaign.id;
        console.warn('[META_GATEWAY_PENDING_ROUTED]', message.id, message.from, targetClient.id, `campaign=${routedCampaignId}`);
      } else if (fallbackDecision.action === 'ambiguous') {
        console.error('[META_GATEWAY_AMBIGUOUS] reason=ambiguous_pending_conversation', message.id, message.from, `matches=${pendingMatches.length}`);
        throw new Error('Ambiguous pending Meta conversation ownership; refusing cross-client routing');
      }
    }

    // A button tap that matches no trigger and no open question can still be a participant using a repeatable button shortly after
    // her flow ended. Only a client that says so (repeatWindowCampaignId) can take it, and only when exactly one does.
    if (!targetClient && isMetaButtonReply(message)) {
      const windowClients = clients.filter((client) => Boolean(pendingByClient.get(client.id)?.repeatWindowCampaignId));
      if (windowClients.length === 1) {
        targetClient = windowClients[0];
        routedCampaignId = pendingByClient.get(targetClient.id)?.repeatWindowCampaignId ?? '';
        console.warn('[META_GATEWAY_REPEAT_WINDOW_ROUTED]', message.id, message.from, targetClient.id, `campaign=${routedCampaignId}`);
      } else if (windowClients.length > 1) {
        console.error('[META_GATEWAY_AMBIGUOUS] reason=ambiguous_repeat_window', message.id, message.from, `matches=${windowClients.length}`);
      }
    }

    if (!targetClient) {
      console.log('[META_GATEWAY_IGNORED] reason=no_trigger_or_pending_conversation', message.id, message.from);
      return { handled: true };
    }

    const selectedClient = targetClient;
    let forwarded: { ok: boolean; status: number; body: any };
    try {
      forwarded = await retryTransientMetaOperation(
        () => fetchClientAsOwner(selectedClient, '/internal/meta/whatsapp', {
          method: 'POST',
          body: JSON.stringify(payload ?? {}),
        }),
        {
          onRetry: ({ attempt, result, error }) => console.warn(
            '[META_GATEWAY_RETRY]',
            selectedClient.id,
            'attempt=' + attempt,
            result ? 'status=' + result.status : 'network_error',
            error ?? '',
          ),
        },
      );
    } catch (err) {
      console.error('[META_GATEWAY_FAILED]', selectedClient.id, 'network_error', err);
      throw err;
    }
    if (!forwarded.ok) {
      console.error('[META_GATEWAY_FAILED]', selectedClient.id, forwarded.status, JSON.stringify(forwarded.body).slice(0, 300));
      throw new Error(`Meta gateway forward failed with status ${forwarded.status}`);
    } else {
      console.log(
        '[META_GATEWAY_ROUTED]',
        message.id,
        targetClient.id,
        routedCampaignId ? `campaign=${routedCampaignId}` : 'campaign=unknown',
        routedTriggerText ? `trigger=${routedTriggerText}` : 'trigger=pending',
        `clients_checked=${clients.length}`,
        `candidates=${eligibleCandidates.length}`,
        `route_ms=${Date.now() - routingStartedAt}`,
      );
    }
    return { handled: true };
  };

  // A routing miss is usually a client that was busy for a moment, not one that
  // is down, so the first retries are near-instant and the curve tops out fast.
  // The old curve started at 5s and doubled to a 5min cap, which put the 7th
  // retry past MAX_TRIGGER_AGE_MS - messages came back only to be dropped for
  // being stale.
  const metaInboxRetryDelayMs = (attempts: number): number =>
    Math.min(500 * (2 ** Math.max(0, attempts - 1)), 5_000);
  /**
   * How many times a message may be retried before it is given up on as
   * failed. With the curve above, 10 attempts spanned only ~38 seconds - and
   * a client that goes down for an ordinary reason (a redeploy, a restart, an
   * OOM) takes longer than that to come back: a Swarm task needs roughly
   * 40-60s to return to healthy. Twice in production on 2026-09-16 a message
   * for a perfectly healthy campaign was therefore marked failed and lost a
   * second or two before the unrelated client it was waiting on recovered.
   *
   * On a shared Meta number every inbound message needs an answer from every
   * client, so one client's brief outage costs every campaign on that number.
   * Giving up after 38s converts a transient outage into permanent message
   * loss; being patient converts it into a delay.
   *
   * 60 attempts spans roughly 4.5 minutes, which covers a redeploy or a
   * crash-restart comfortably while staying well inside MAX_TRIGGER_AGE_MS
   * (10 minutes for Meta, messageFlow.ts) - past that the client discards the
   * trigger as stale anyway, so retrying beyond it would only waste work.
   * This changes nothing about WHEN a message is refused: routing still fails
   * closed and still requires a full cancellation acknowledgement before
   * forwarding. It only stops us abandoning the message too early.
   */
  const META_INBOX_MAX_ATTEMPTS = 60;
  const META_INBOX_DRAIN_MS = 500;
  // How many participants may be mid-flow at once. A campaign flow runs for
  // tens of seconds because each step waits for its delivery confirmation, so
  // without real concurrency the queue moves at one flow at a time. This is the
  // cap the old await-the-whole-batch loop provided implicitly, stated outright.
  //
  // Left at 50 deliberately. A 2026-09-17 load test appeared to show a
  // 100-participant peak queueing badly behind it, which is why raising this
  // was considered - but that measurement was an artefact of running 100
  // simulated flows on one JS thread, not anything real. Re-measured across
  // separate processes, and again against the real campaign engine, a client
  // under a 100-participant peak answered the gateway in 2-88ms with
  // event-loop lag under 140ms. There is no evidence this cap is a
  // bottleneck, so it stays where it is.
  //
  // MEASUREMENT KNOB: META_MAX_CONCURRENT_SENDERS overrides it (integer 1..1000). Unset or invalid = 50, exactly as before.
  const META_MAX_CONCURRENT_SENDERS_DEFAULT = 50;
  const metaMaxConcurrentSendersEnv = Number(process.env.META_MAX_CONCURRENT_SENDERS);
  const META_MAX_CONCURRENT_SENDERS = Number.isInteger(metaMaxConcurrentSendersEnv) && metaMaxConcurrentSendersEnv >= 1 && metaMaxConcurrentSendersEnv <= 1000
    ? metaMaxConcurrentSendersEnv : META_MAX_CONCURRENT_SENDERS_DEFAULT;
  if (META_MAX_CONCURRENT_SENDERS !== META_MAX_CONCURRENT_SENDERS_DEFAULT) console.log(`  Meta concurrent senders overridden by META_MAX_CONCURRENT_SENDERS=${META_MAX_CONCURRENT_SENDERS} (default ${META_MAX_CONCURRENT_SENDERS_DEFAULT})`);

  // ---- inbox worker plumbing (stage E) -------------------------------------------------------------------------------------------
  const inboxHealth: { gateway: Record<string, number> | null; client: Record<string, number> | null; gatewayOldestMs: number | null; clientOldestMs: number | null } =
    { gateway: null, client: null, gatewayOldestMs: null, clientOldestMs: null };
  // A store operation that FAILS is never a reason to rerun the business action: the item stays where it was (its lease will expire;
  // gateway = re-run is safe, client = review). It is logged and alerted, and the group stops.
  const storeOp = async <T>(label: string, itemId: string, fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> => {
    try { return { ok: true, value: await fn() }; } catch (err) {
      console.error(`[INBOX_STORE_FAILED] ${label} item=${itemId}`, err);
      if (inboxStopping) return { ok: false };   // shutdown deadline passed with work still running: expected, the lease decides what happens next
      notifySystemAlert({
        key: 'inbox-store-failed', severity: 'critical', title: 'Inbox could not record an outcome',
        message: 'A message was processed (or attempted) but its outcome could not be written to the inbox database. It is NOT re-run automatically.',
        details: { operation: label, itemId, error: err instanceof Error ? err.message : String(err) },
      });
      return { ok: false };
    }
  };
  const startLeaseRenewal = (store: InboxStore, cfg: { leaseMs: number }, item: StoredInboxItem): (() => void) => {
    if (store.backend !== 'postgres') return () => undefined;
    const timer = setInterval(() => {
      // async wrapper: a store that was closed (shutdown) must reject here, never throw out of a timer and take the process down
      void (async () => { if (!(await store.renew(item))) console.error('[INBOX_LEASE_LOST]', item.id); })().catch((err) => console.error('[INBOX_LEASE_RENEW_FAILED]', item.id, err instanceof Error ? err.message : err));
    }, Math.max(1_000, Math.floor(cfg.leaseMs / 3)));
    if (typeof (timer as any).unref === 'function') (timer as any).unref();
    return () => clearInterval(timer);
  };
  // An expired trigger is kept for review with its payload and an alert - never recorded as completed.
  const parkStaleTrigger = async (store: InboxStore, item: StoredInboxItem, outcome: { ageMs: number; campaignName?: string }): Promise<void> => {
    await store.review(item, 'stale_trigger', { ageMs: Math.round(outcome.ageMs), campaignName: outcome.campaignName ?? null, attempts: item.attempts });
    console.warn('[INBOX_STALE_TRIGGER_REVIEW]', item.id, `age=${Math.round(outcome.ageMs / 1000)}s`, outcome.campaignName ?? '');
    notifySystemAlert({
      key: 'inbox-stale-trigger', severity: 'critical', title: 'A trigger expired before it could be processed',
      message: 'A participant trigger arrived too late to be run (expiry policy unchanged). It is kept for review; the campaign was NOT run.',
      details: { itemId: item.id, ageSeconds: Math.round(outcome.ageMs / 1000), campaign: outcome.campaignName },
    });
  };
  const handleAmbiguousInbox = async (r: { id: string; senderPhone: string }): Promise<void> => {
    console.error('[INBOX_AMBIGUOUS_REVIEW]', r.id, 'processing was interrupted; NOT re-run');
    notifySystemAlert({
      key: `inbox-ambiguous-${r.id}`, severity: 'critical', title: 'A message was interrupted mid-processing',
      message: 'A worker stopped after processing may have started. The message was NOT run again (it could duplicate results, contacts or steps). The sender is held for review.',
      details: { itemId: r.id, senderPhone: r.senderPhone },
    });
    try { await holdSenderForAmbiguousInbox(storage, r.senderPhone, r.id); } catch (err) { console.error('[INBOX_AMBIGUOUS_HOLD_FAILED]', r.id, err); }
  };
  // The item that triggered handleAmbiguousInbox() above sometimes turns out to be truthful after all: the original worker's
  // send was merely slow, not dead, and it lands after the reclaim already parked the sender. The hold it created was a false
  // alarm for THIS item - release it (only if it is still the exact hold that item created; an admin decision or a newer hold
  // is never touched).
  const releaseLateCompletedAmbiguousHold = (senderPhone: string, itemId: string): void => {
    const digits = String(senderPhone || '').replace(/\D/g, '');
    if (!digits) return;
    const jid = `whatsapp:${digits}`;
    const hold = conversationState.getNeedsReview(jid);
    if (hold && hold.source === 'inbox' && hold.messageId === itemId) {
      conversationState.remove(jid);
      console.log(`[INBOX_AMBIGUOUS_HOLD_RELEASED_LATE_COMPLETION] item=${itemId} sender=${jid}`);
    }
  };
  // releaseLateCompletedAmbiguousHold() above is best-effort and NOT atomic with the SQL completion it reacts to: a
  // crash between the two leaves a completed item and a conversationState hold nobody will ever release (the item
  // cannot be reclaimed again - it is already 'completed'). This sweep asks the durable truth directly and is safe
  // to run any number of times: run once the inbox is ready (recovers whatever a crash stranded before this start),
  // and again on every drain tick (recovers the same window without a restart, and self-heals if a release attempt
  // itself failed for some other reason). The list is normally empty, so a quiet run costs nothing but a JS filter.
  const reconcileLateCompletedAmbiguousHolds = async (): Promise<void> => {
    for (const { jid, state } of conversationState.listNeedsReview()) {
      if (state.source !== 'inbox' || state.recovery || !state.messageId || !state.senderPhone) continue;
      try {
        if (await metaClientInbox.isItemCompleted(state.senderPhone, state.messageId)) releaseLateCompletedAmbiguousHold(state.senderPhone, state.messageId);
      } catch (err) { console.error('[INBOX_AMBIGUOUS_HOLD_RECONCILE_FAILED]', jid, err); }
    }
  };
  const failedExhaustedAlert = (kind: 'gateway' | 'client', item: StoredInboxItem, err: unknown): void => {
    notifySystemAlert(kind === 'gateway' ? {
      key: 'meta-gateway-inbox-failed', severity: 'critical', title: 'Meta gateway message failed',
      message: 'The central Meta gateway could not route or forward an inbound message after all retry attempts.',
      details: { itemId: item.id, attempts: item.attempts, error: err instanceof Error ? err.message : String(err) },
    } : {
      key: 'meta-client-inbox-failed', severity: 'critical', title: 'Meta client message failed',
      message: 'A Meta client could not process an inbound message after all retry attempts.',
      details: { itemId: item.id, attempts: item.attempts, error: err instanceof Error ? err.message : String(err), provider: config.WHATSAPP_PROVIDER, clientName: config.CLIENT_NAME || undefined },
    });
  };

  const metaGatewayDrainer = createSenderDrainer<StoredInboxItem>({
    claim: async (limit) => {
      if (inboxStopping) return [];
      pendingInboxClaims += 1;
      try {
        await inboxReady;
        const { claimed } = await metaGatewayInbox.claim(limit);
        return claimed;
      } finally { pendingInboxClaims -= 1; }
    },
    groupBySender: (items) => groupMetaItemsBySender(items),
    maxConcurrentSenders: META_MAX_CONCURRENT_SENDERS,
    batchSize: 20,
    onGroupError: (err) => console.error('[META_GATEWAY_INBOX_GROUP_FAILED]', err),
    runGroup: async (items) => {
          for (let itemIndex = 0; itemIndex < items.length; itemIndex += 1) {
            const item = items[itemIndex];
            const stopLease = startLeaseRenewal(metaGatewayInbox, gatewayInboxCfg, item);
            try {
              let handlerError: unknown;
              let outcome: Awaited<ReturnType<typeof runWithInboundOutcome>>['outcome'];
              try {
                ({ outcome } = await runWithInboundOutcome(async () => {
                  const gateway = await routeMetaGatewayInbound(item.payload);
                  if (!gateway.handled) await handleMetaInboundForStorage(item.payload);
                }));
              } catch (err) { handlerError = err; }

              if (!handlerError) {
                const settled = await storeOp('complete', item.id, async () => { if (outcome?.kind === 'stale_trigger') await parkStaleTrigger(metaGatewayInbox, item, outcome); else if (!(await metaGatewayInbox.complete(item, 'forwarded')).ok) console.warn('[INBOX_COMPLETE_FENCED]', item.id, 'the lease was lost; the result was not recorded'); });
                if (!settled.ok) break;
                continue;
              }
              const err = handlerError;
              if (err instanceof SenderHeldForReviewError) {
                // R1: the sender is already blocked. The message was durably recorded into heldMessages by messageFlow.ts itself before
                // this error was thrown - never completed (not processed), never failed, never burns a retry. 'held' does not block
                // the sender's next message (it is claimed and held in its own right) until an admin resolves it.
                if (!(await storeOp('hold', item.id, () => metaGatewayInbox.hold(item, err))).ok) break;
                console.warn('[META_GATEWAY_INBOX_HELD]', item.id, err.message);
                break;
              }
              if (item.attempts >= META_INBOX_MAX_ATTEMPTS) {
                if (!(await storeOp('fail', item.id, () => metaGatewayInbox.fail(item, err))).ok) break;
                console.error('[META_GATEWAY_INBOX_FAILED]', item.id, err);
                failedExhaustedAlert('gateway', item, err);
              } else {
                const retryDelayMs = metaInboxRetryDelayMs(item.attempts);
                const nextAttemptAt = new Date(Date.now() + retryDelayMs);
                if (!(await storeOp('retry', item.id, () => metaGatewayInbox.retry(item, err, nextAttemptAt))).ok) break;
                // The remaining items were already claimed as part of this batch. Put them back on the same retry boundary so a reply
                // can never overtake its trigger for the same sender.
                for (const deferred of items.slice(itemIndex + 1)) {
                  await storeOp('retry', deferred.id, () => metaGatewayInbox.retry(deferred, `Waiting for earlier Meta message ${item.id}`, nextAttemptAt));
                }
                console.warn('[META_GATEWAY_INBOX_RETRY]', item.id, `attempt=${item.attempts}`, err);
                break;
              }
            } finally {
              stopLease();
            }
          }
    },
  });
  const logInboxDrainFailure = (label: string) => (err: unknown): void => {
    console.error(`[${label}_DRAIN_FAILED]`, err);
    notifySystemAlert({
      key: 'inbox-db-unavailable', severity: 'critical', title: 'Inbox database unavailable',
      message: 'The inbox could not be read or claimed. Inbound messages are refused (503) and nothing is processed until it recovers; no file fallback is used.',
      details: { where: label, error: err instanceof Error ? err.message : String(err) },
    });
  };
  const processMetaGatewayInbox = (): Promise<void> => metaGatewayDrainer.drain().catch(logInboxDrainFailure('META_GATEWAY_INBOX'));
  // Printed at startup so a deploy can be confirmed from the log alone. These
  // are the numbers that decide how long a participant waits after a routing
  // miss, and there is otherwise nothing in the banner that identifies which
  // build is running.
  console.log(`  Gateway retry: base ${metaInboxRetryDelayMs(1)}ms, cap ${metaInboxRetryDelayMs(99)}ms, drain every ${META_INBOX_DRAIN_MS}ms`);
  const inboxTimers: NodeJS.Timeout[] = [];
  const trackTimer = (timer: NodeJS.Timeout, unref = false): void => { if (unref && typeof (timer as any).unref === 'function') (timer as any).unref(); inboxTimers.push(timer); };
  trackTimer(setInterval(() => { void processMetaGatewayInbox(); }, META_INBOX_DRAIN_MS));
  void processMetaGatewayInbox();

  const metaClientDrainer = createSenderDrainer<StoredInboxItem>({
    claim: async (limit) => {
      if (inboxStopping) return [];
      pendingInboxClaims += 1;
      try {
        await inboxReady;
        const { claimed, reviewed } = await metaClientInbox.claim(limit);
        // Client role: items whose worker died after effects may have started. They were NOT re-run (they are `review`); the sender is
        // held (D2) so the participant's next messages are captured as held instead of running on a state nobody can vouch for.
        for (const r of reviewed) void handleAmbiguousInbox(r);
        return claimed;
      } finally { pendingInboxClaims -= 1; }
    },
    groupBySender: (items) => groupMetaItemsBySender(items),
    maxConcurrentSenders: META_MAX_CONCURRENT_SENDERS,
    batchSize: 20,
    onGroupError: (err) => console.error('[META_CLIENT_INBOX_GROUP_FAILED]', err),
    runGroup: async (items) => {
          for (const item of items) {
            const stopLease = startLeaseRenewal(metaClientInbox, clientInboxCfg, item);
            try {
              let handlerError: unknown;
              let outcome: Awaited<ReturnType<typeof runWithInboundOutcome>>['outcome'];
              try {
                ({ outcome } = await runWithInboundOutcome(() => handleMetaInboundForStorage(item.payload)));
              } catch (err) { handlerError = err; }

              if (!handlerError) {
                const settled = await storeOp('complete', item.id, async () => {
                  if (outcome?.kind === 'stale_trigger') { await parkStaleTrigger(metaClientInbox, item, outcome); return; }
                  const result = await metaClientInbox.complete(item, 'processed');
                  if (!result.ok) { console.warn('[INBOX_COMPLETE_FENCED]', item.id, 'the lease was lost; the result was not recorded'); return; }
                  if (result.late) releaseLateCompletedAmbiguousHold(String(item.payload?.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.from || ''), item.id);
                });
                if (!settled.ok) break;
                continue;
              }
              const err = handlerError;
              if (err instanceof SenderHeldForReviewError) {
                // R1: see the matching comment in metaGatewayDrainer above - never completed, never failed, never burns a retry.
                if (!(await storeOp('hold', item.id, () => metaClientInbox.hold(item, err))).ok) break;
                console.warn('[META_CLIENT_INBOX_HELD]', item.id, err.message);
                continue;
              }
              if (item.attempts >= META_INBOX_MAX_ATTEMPTS) {
                if (!(await storeOp('fail', item.id, () => metaClientInbox.fail(item, err))).ok) break;
                console.error('[META_CLIENT_INBOX_FAILED]', item.id, err);
                failedExhaustedAlert('client', item, err);
              } else {
                const retryDelayMs = metaInboxRetryDelayMs(item.attempts);
                if (!(await storeOp('retry', item.id, () => metaClientInbox.retry(item, err, new Date(Date.now() + retryDelayMs)))).ok) break;
                console.warn('[META_CLIENT_INBOX_RETRY]', item.id, `attempt=${item.attempts}`, err);
              }
            } finally {
              stopLease();
            }
          }
    },
  });
  const processMetaClientInbox = (): Promise<void> => metaClientDrainer.drain()
    .then(() => reconcileLateCompletedAmbiguousHolds())
    .catch(logInboxDrainFailure('META_CLIENT_INBOX'));
  trackTimer(setInterval(() => { void processMetaClientInbox(); }, META_INBOX_DRAIN_MS));
  void processMetaClientInbox();

  // Health counters are refreshed on a slow timer (never a query per request / per message); the oldest-due age drives the alerts.
  const refreshInboxHealth = async (): Promise<void> => {
    try {
      await inboxReady;
      const [g, c, go, co] = await Promise.all([metaGatewayInbox.counts(), metaClientInbox.counts(), metaGatewayInbox.oldestDueAgeMs(), metaClientInbox.oldestDueAgeMs()]);
      inboxHealth.gateway = g as any; inboxHealth.client = c as any; inboxHealth.gatewayOldestMs = go; inboxHealth.clientOldestMs = co;
      for (const [role, age] of [['gateway', go], ['client', co]] as const) {
        if (age !== null && age >= 120_000) notifySystemAlert({ key: `inbox-oldest-due-critical-${role}`, severity: 'critical', title: 'Inbox message waiting too long', message: `The oldest actionable ${role} inbox message has waited over 120 seconds.`, details: { role, oldestDueAgeMs: Math.round(age) } });
        else if (age !== null && age >= 30_000) console.warn(`[INBOX_OLDEST_DUE_WARNING] role=${role} ageMs=${Math.round(age)}`);
      }
    } catch (err) { console.warn('[INBOX_HEALTH_REFRESH_FAILED]', err instanceof Error ? err.message : err); }
  };
  trackTimer(setInterval(() => { void refreshInboxHealth(); }, 5_000), true);
  void refreshInboxHealth();
  // Bounded cleanup of finished items (dedupe window / payload retention) - PostgreSQL only, slow timer.
  for (const store of [metaGatewayInbox, metaClientInbox]) {
    if (store instanceof PostgresInboxStore) {
      trackTimer(setInterval(() => { void store.cleanup().then((r) => { if (r.deleted || r.payloadsPurged) console.log('[INBOX_CLEANUP]', JSON.stringify(r)); }).catch((err) => console.warn('[INBOX_CLEANUP_FAILED]', err)); }, 10 * 60_000), true);
    }
  }
  // Shutdown (wired in index.ts): stop claiming, let in-flight items finish (bounded), then close the pools.
  adminInboxWorker = {
    stop: async () => {
      inboxStopping = true;
      for (const timer of inboxTimers) clearInterval(timer);
      const deadline = Date.now() + Math.max(clientInboxCfg.shutdownWaitMs, gatewayInboxCfg.shutdownWaitMs);
      while ((pendingInboxClaims > 0 || metaGatewayDrainer.inflight() > 0 || metaClientDrainer.inflight() > 0) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      const left = metaGatewayDrainer.inflight() + metaClientDrainer.inflight();
      if (left > 0) console.warn(`[INBOX_SHUTDOWN] ${left} item(s) still in flight; their leases expire (gateway re-runs, client goes to review)`);
      await Promise.allSettled([metaGatewayInbox.close(), metaClientInbox.close()]);
    },
  };

  // Delivery statuses are broadcast to every managed Meta client (each ignores what it does not own).
  // They are persisted BEFORE the webhook is acknowledged and delivered with retry (MetaStatusQueue):
  // once releasing an uncertain message depends on one specific status, a lost status no longer
  // corrects itself. Routing authority is not touched here.
  const META_STATUS_FORWARD_CONCURRENCY = 20;
  const META_STATUS_DRAIN_MS = 1_000;
  /**
   * EXPERIMENT (2026-10-05), default off: carry several statuses for the same client in ONE request
   * instead of one request each, and journal their completions in one append.
   *
   * Nothing about WHO receives a status changes - the same entries go to the same clients, the
   * durable queue stays the source of truth, and each entry keeps its own identity, retry and
   * completion. Only the transport is shared. The client endpoint already splits an incoming body
   * into every envelope it contains and flushes once, so this needs no client-side change.
   *
   *   off           current behaviour, one request and one journal append per status
   *   http          one request per client per round
   *   http+journal  the above, plus a single journal append for the whole batch
   */
  const META_STATUS_BATCH_MODE = (() => {
    const raw = String(process.env.META_STATUS_BATCH || 'off').trim().toLowerCase();
    return raw === 'http' || raw === 'http+journal' ? raw : 'off';
  })();
  const META_STATUS_BATCH_MAX = Math.max(1, Number(process.env.META_STATUS_BATCH_MAX) || 20);
  /** A batch must also stay small in bytes - a client blocked on one huge body is the risk here. */
  const META_STATUS_BATCH_MAX_BYTES = Math.max(16_384, Number(process.env.META_STATUS_BATCH_MAX_BYTES) || 512_000);
  /**
   * Builds one request body out of several queued envelopes. Each queued payload holds exactly one
   * `entry` (splitMetaWebhookStatuses produces them that way), and every entry carries its own
   * `value.metadata`, so concatenating entries keeps each status with its own business number -
   * statuses for different phone numbers may safely share a request.
   */
  const mergeStatusPayloads = (payloads: any[]): any => {
    if (payloads.length === 1) return payloads[0] ?? {};
    const entries: any[] = [];
    for (const payload of payloads) for (const entry of Array.isArray(payload?.entry) ? payload.entry : []) entries.push(entry);
    return { ...(payloads[0] ?? {}), entry: entries };
  };
  const statusTargetClients = () => ownerStorage.getClients().filter((client) =>
    client.whatsappProvider === 'META_CLOUD_API' && client.managementUrl && client.ownerAccessToken && client.provisioningStatus !== 'disabled');
  /**
   * 4.3/4.4 of docs/gateway-dedicated-number-scope-plan-2026-10-13.md: narrow the broadcast set by
   * the envelope's own phone_number_id, using the exact same metaPhoneScope() rule as inbound
   * routing - 'shared' when the id matches the shared admin number, `phone:<id>` otherwise. Two
   * cases fall back to broadcasting to every Meta client, exactly like before this change:
   * no phone_number_id at all (never guess), or one that matches no managed client's scope (the
   * queue silently accepts an empty id list - metaStatusQueue.ts:112 - which would ack the webhook
   * and lose the status; a client always rejects a status that is not its own, so broadcasting
   * wider than necessary costs load, never correctness). The unmatched case also raises a warning
   * so it does not go unnoticed.
   */
  const statusTargetClientIdsFor = (phoneNumberId: string | undefined): string[] => {
    const all = statusTargetClients();
    if (!phoneNumberId) return all.map((client) => client.id);
    const sharedMetaPhoneNumberId = String(config.META_PHONE_NUMBER_ID || '').trim();
    const scope = sharedMetaPhoneNumberId && phoneNumberId === sharedMetaPhoneNumberId ? 'shared' : `phone:${phoneNumberId}`;
    const matching = all.filter((client) => metaPhoneScope(client) === scope);
    if (matching.length) return matching.map((client) => client.id);
    notifySystemAlert({
      key: `meta-status-unknown-phone-number-${phoneNumberId}`,
      severity: 'warning',
      title: 'סטטוס מסירה עם phone_number_id שלא תואם אף לקוחה',
      message: `התקבל סטטוס מסירה מ-Meta עם phone_number_id=${phoneNumberId} שלא תואם אף לקוחה מנוהלת כיום. משודר לכל הלקוחות, כמו קודם, כדי לא לאבד את הסטטוס.`,
      details: { phoneNumberId },
    });
    return all.map((client) => client.id);
  };
  const enqueueMetaStatusForward = (payload: any): void => {
    const phoneNumberId = String(payload?.entry?.[0]?.changes?.[0]?.value?.metadata?.phone_number_id || '').trim() || undefined;
    metaStatusQueue.enqueue(statusDedupeKey(payload), payload, statusTargetClientIdsFor(phoneNumberId));
  };
  let statusDrainRunning = false;
  const drainMetaStatusQueue = async (): Promise<void> => {
    if (statusDrainRunning) return;
    statusDrainRunning = true;
    try {
      for (const expired of metaStatusQueue.expire()) {
        notifySystemAlert({
          key: `meta-status-forward-expired-${expired.clientId}`,
          severity: 'warning',
          title: 'Meta status could not be delivered to a client',
          message: 'A delivery status stayed undelivered to a client past its retention window and was dropped.',
          details: { clientId: expired.clientId, ageMs: Date.now() - expired.createdAt },
        });
      }
      /** One request carrying `items` (all for the same client). Each item keeps its own retry and
       * completion: a batch is acknowledged only as a whole, and the client's endpoint flushes
       * before answering, so a 2xx means every status in it is durable there. A failure - including
       * a partial one the client could not finish - fails every item in the batch, and they are
       * re-sent; applyMetaStatus() is idempotent, so re-delivering ones that did land is harmless. */
      const forwardBatch = async (client: ManagedClient, items: StatusQueueItem[]): Promise<void> => {
        for (const item of items) metaStatusQueue.begin(item.id);
        const body = JSON.stringify(mergeStatusPayloads(items.map((item) => item.payload ?? {})));
        try {
          const result = await fetchClientAsOwner(client, '/internal/meta/whatsapp', { method: 'POST', body, signal: AbortSignal.timeout(5_000) });
          if (!result.ok) { for (const item of items) metaStatusQueue.fail(item.id); return; }
          if (META_STATUS_BATCH_MODE === 'http+journal') metaStatusQueue.completeMany(items.map((item) => item.id));
          else for (const item of items) metaStatusQueue.complete(item.id);
        } catch (err) {
          for (const item of items) metaStatusQueue.fail(item.id);
          console.warn('[META_STATUS_FORWARD_RETRY]', client.id, items.length, err instanceof Error ? err.message : String(err));
        }
      };
      /** How many statuses an envelope carries. A queued payload normally holds one, but
       * splitMetaWebhookStatuses keeps a `statuses` ARRAY intact, so one envelope can hold several -
       * and the limit that matters to the receiving client is statuses, not envelopes. */
      const countStatuses = (payload: any): number => {
        let n = 0;
        for (const entry of Array.isArray(payload?.entry) ? payload.entry : []) {
          for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
            n += Array.isArray(change?.value?.statuses) ? change.value.statuses.length : 0;
          }
        }
        return Math.max(1, n);   // an envelope with no statuses still costs one slot
      };
      /**
       * Splits one client's due entries into batches bounded by STATUS COUNT and by UTF-8 BYTES.
       *
       * Bytes, not `String.length`: the payloads carry Hebrew, where a character is one UTF-16 unit
       * but two UTF-8 bytes, so measuring length would let a batch be about twice the intended size
       * on the wire.
       *
       * A single entry larger than the byte limit is sent on its own rather than dropped or split -
       * it cannot be made smaller, and refusing it would strand the status forever.
       */
      const splitIntoBatches = (items: StatusQueueItem[]): StatusQueueItem[][] => {
        const batches: StatusQueueItem[][] = [];
        let current: StatusQueueItem[] = [];
        let bytes = 0;
        let statuses = 0;
        for (const item of items) {
          const size = Buffer.byteLength(JSON.stringify(item.payload ?? {}), 'utf8');
          const count = countStatuses(item.payload);
          if (current.length && (statuses + count > META_STATUS_BATCH_MAX || bytes + size > META_STATUS_BATCH_MAX_BYTES)) {
            batches.push(current); current = []; bytes = 0; statuses = 0;
          }
          current.push(item); bytes += size; statuses += count;
        }
        if (current.length) batches.push(current);
        return batches;
      };
      for (;;) {
        // Claim a window big enough to fill one batch per client; `off` keeps the original window.
        const window = META_STATUS_BATCH_MODE === 'off'
          ? META_STATUS_FORWARD_CONCURRENCY
          : META_STATUS_FORWARD_CONCURRENCY * META_STATUS_BATCH_MAX;
        const batch = metaStatusQueue.due(window);
        if (!batch.length) break;
        const clients = new Map(statusTargetClients().map((client) => [client.id, client]));

        if (META_STATUS_BATCH_MODE === 'off') {
          await Promise.all(batch.map(async (item) => {
            const client = clients.get(item.clientId);
            if (!client) { metaStatusQueue.drop(item.id, 'client_not_a_target'); return; }
            await forwardBatch(client, [item]);
          }));
        } else {
          const byClient = new Map<string, StatusQueueItem[]>();
          for (const item of batch) {
            const client = clients.get(item.clientId);
            if (!client) { metaStatusQueue.drop(item.id, 'client_not_a_target'); continue; }
            const list = byClient.get(item.clientId);
            if (list) list.push(item); else byClient.set(item.clientId, [item]);
          }
          // One request per client at a time: HTTP concurrency stays at most the client count,
          // never above the per-status mode, and no client is handed more than one body at once.
          await Promise.all([...byClient.entries()].map(async ([clientId, items]) => {
            const client = clients.get(clientId)!;
            for (const part of splitIntoBatches(items)) await forwardBatch(client, part);
          }));
        }
        // Failed items back off; only loop again if something else is due right now.
      }
    } catch (err) {
      console.warn('[META_STATUS_DRAIN_FAILED]', err);
    } finally {
      statusDrainRunning = false;
    }
  };
  const statusDrainTimer = setInterval(() => { void drainMetaStatusQueue(); }, META_STATUS_DRAIN_MS);
  if (typeof (statusDrainTimer as any).unref === 'function') (statusDrainTimer as any).unref();
  void drainMetaStatusQueue();

  app.post('/webhooks/meta/whatsapp', verifyMetaSignature, async (req, res) => {
    const statusPayloads = splitMetaWebhookStatuses(req.body);
    const messagePayloads = splitMetaWebhookMessages(req.body);
    if (!statusPayloads.length && !messagePayloads.length) {
      res.sendStatus(200);
      return;
    }

    try {
      for (const statusPayload of statusPayloads) {
        handleMetaStatusesForStorage(statusPayload);
        enqueueMetaStatusForward(statusPayload);   // durable before the 200 below; a failure lands in the 503 catch
      }
      for (const item of messagePayloads) {
        const message = item.payload?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
        const body = getMetaInboundBody(message);
        console.log('[META_GATEWAY_INBOUND]', item.id, message?.from, `type=${String(message?.type || 'unknown')}`, body.slice(0, 120));
      }
      // No ACK before commit: the 200 below is sent only after EVERY message of this webhook is durable (one transaction), and a
      // failure - including an unreachable inbox database - lands in the 503 catch so Meta redelivers.
      if (messagePayloads.length) {
        await inboxReady;
        await metaGatewayInbox.enqueueMany(messagePayloads.map((item) => ({ id: item.id, payload: item.payload })));
      }
      res.sendStatus(200);
      if (statusPayloads.length) void drainMetaStatusQueue();
      if (messagePayloads.length) void processMetaGatewayInbox();
    } catch (err) {
      console.error('[META_GATEWAY_INBOX_PERSIST_FAILED]', messagePayloads.map((item) => item.id).join(','), err);
      notifySystemAlert({
        key: 'meta-gateway-inbox-persist-failed',
        severity: 'critical',
        title: 'Meta gateway could not persist inbound messages',
        message: 'The central Meta gateway received inbound webhook messages but could not queue them durably.',
        details: {
          messageIds: messagePayloads.map((item) => item.id).join(','),
          error: err instanceof Error ? err.message : String(err),
        },
      });
      res.sendStatus(503);
    }
  });
  const routeTwilioGatewayInbound = async (payload: any): Promise<{ handled: boolean; status?: number; reason?: string }> => {
    const meta = twilioInboundMeta(payload);
    const fromKey = normalizeGatewayPhone(meta.from);
    const toKey = normalizeGatewayPhone(meta.to);
    if (!fromKey) return { handled: false, status: 400, reason: 'Missing From' };
    const allClients = ownerStorage.getClients()
      .filter((client) => client.managementUrl && client.ownerAccessToken && client.provisioningStatus !== 'disabled');
    if (!allClients.length) return { handled: false, status: 409, reason: 'No managed clients configured for gateway routing' };
    const matchedToClients = toKey
      ? allClients.filter((client) => normalizeGatewayPhone(client.twilioFrom ?? '') === toKey)
      : [];
    const clients = matchedToClients.length ? matchedToClients : allClients;

    const sessionKey = toKey ? fromKey + ':' + toKey : fromKey;
    const normalizedBody = normalizeGatewayText(meta.body);
    const candidates: Array<{ client: ManagedClient; campaign: Campaign; triggerText: string }> = [];
    await Promise.all(clients.map(async (client) => {
      const result = await fetchClientAsOwner<Campaign[]>(client, '/owner-api/campaigns');
      if (!result.ok || !Array.isArray(result.body)) return;
      for (const campaign of result.body) {
        if (!campaign.active || (campaign.runtimeStatus && campaign.runtimeStatus !== 'active')) continue;
        const triggerText = normalizeGatewayText(campaign.triggerPhrase ?? '');
        if (triggerText && normalizedBody.includes(triggerText)) candidates.push({ client, campaign, triggerText });
      }
    }));

    candidates.sort((a, b) => b.triggerText.length - a.triggerText.length);
    const best = candidates[0];
    if (best && candidates[1] && candidates[1].triggerText.length === best.triggerText.length && candidates[1].client.id !== best.client.id) {
      recordTwilioEvent({
        direction: 'inbound',
        status: 'ignored',
        from: meta.from,
        to: meta.to,
        body: meta.body,
        messageSid: meta.id,
        details: 'Ambiguous gateway trigger matched more than one client campaign',
      });
      return { handled: true };
    }

    let targetClient: ManagedClient | null = best?.client ?? null;
    if (best) {
      twilioGatewaySessions.set({
        from: sessionKey,
        clientId: best.client.id,
        campaignId: best.campaign.id,
        updatedAt: new Date().toISOString(),
      });
    } else {
      const session = twilioGatewaySessions.get(sessionKey);
      targetClient = session ? clients.find((client) => client.id === session.clientId) ?? null : null;
    }

    if (!targetClient) {
      recordTwilioEvent({
        direction: 'inbound',
        status: 'ignored',
        from: meta.from,
        to: meta.to,
        body: meta.body,
        messageSid: meta.id,
        details: 'No gateway trigger or active session matched this sender',
      });
      return { handled: true };
    }

    const forwarded = await fetchClientAsOwner(targetClient, '/internal/twilio/whatsapp', {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    });
    recordTwilioEvent({
      direction: 'inbound',
      status: forwarded.ok ? 'received' : 'failed',
      from: meta.from,
      to: meta.to,
      body: meta.body,
      messageSid: meta.id,
      details: forwarded.ok
        ? 'Gateway routed to client ' + targetClient.id
        : 'Gateway route to client ' + targetClient.id + ' failed (' + forwarded.status + '): ' + JSON.stringify(forwarded.body).slice(0, 300),
    });
    return { handled: true };
  };

  app.post('/webhooks/twilio/whatsapp', async (req, res) => {
    const meta = twilioInboundMeta(req.body);
    if (config.TWILIO_WEBHOOK_TOKEN && req.query.token !== config.TWILIO_WEBHOOK_TOKEN) {
      recordTwilioEvent({
        direction: 'inbound',
        status: 'ignored',
        from: meta.from,
        to: meta.to,
        body: meta.body,
        messageSid: meta.id,
        details: 'Invalid webhook token',
      });
      res.status(401).send('Invalid webhook token');
      return;
    }
    const validTwilioSignature = validateTwilioSignature(req);
    if (!validTwilioSignature) {
      recordTwilioEvent({
        direction: 'inbound',
        status: 'ignored',
        from: meta.from,
        to: meta.to,
        body: meta.body,
        messageSid: meta.id,
        details: 'Invalid Twilio signature',
      });
      res.status(403).send('Invalid Twilio signature');
      return;
    }
    if (rememberTwilioMessage(meta.id)) {
      recordTwilioEvent({
        direction: 'inbound',
        status: 'ignored',
        from: meta.from,
        to: meta.to,
        body: meta.body,
        messageSid: meta.id,
        details: 'Duplicate Twilio webhook message ignored',
      });
      res.type('text/xml').send('<Response></Response>');
      return;
    }

    res.type('text/xml').send('<Response></Response>');
    void (async () => {
      try {
        const gateway = await routeTwilioGatewayInbound(req.body);
        if (gateway.handled) return;

        if (config.WHATSAPP_PROVIDER !== 'TWILIO_API') {
          recordTwilioEvent({
            direction: 'inbound',
            status: 'ignored',
            from: meta.from,
            to: meta.to,
            body: meta.body,
            messageSid: meta.id,
            details: gateway.reason || 'Twilio provider is not enabled for this client',
          });
          return;
        }

        await handleTwilioInboundForStorage(req.body);
      } catch (err) {
        console.error('Twilio webhook failed:', err);
        recordTwilioEvent({
          direction: 'inbound',
          status: 'failed',
          from: meta.from,
          to: meta.to,
          body: meta.body,
          messageSid: meta.id,
          details: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  });

  app.get('/twilio-media/:filename', (req, res) => {
    const filename = path.basename(String(req.params.filename ?? ''));
    if (!/^[a-z0-9.-]+$/i.test(filename)) {
      res.status(400).send('Invalid filename');
      return;
    }
    if (!twilioMediaTokenMatches(filename, req.query.token)) {
      res.status(403).send('Forbidden');
      return;
    }
    const fullPath = path.join(config.UPLOADS_PATH, filename);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=300');
    if (!filename || !fs.existsSync(fullPath)) {
      res.status(404).send('Not found');
      return;
    }
    const lowerFilename = filename.toLowerCase();
    if (lowerFilename.endsWith('.vcf')) {
      res.type('text/x-vcard');
    } else if (lowerFilename.endsWith('.jpg') || lowerFilename.endsWith('.jpeg') || lowerFilename.endsWith('.jfif')) {
      res.type('image/jpeg');
    } else if (lowerFilename.endsWith('.mp4')) {
      res.type('video/mp4');
    }
    res.sendFile(path.resolve(fullPath));
  });
  app.get('/public/client-name', (req, res) => {
    const origin = String(req.get('origin') ?? '').trim();
    if (!origin) {
      res.status(400).json({ error: 'Origin header is required.' });
      return;
    }
    let normalizedOrigin = '';
    try {
      normalizedOrigin = new URL(origin).origin;
    } catch {
      res.status(400).json({ error: 'Invalid origin.' });
      return;
    }
    const client = ownerStorage.getClients().find((item) => getClientBaseUrl(item) === normalizedOrigin);
    if (!client) {
      res.status(404).json({ error: 'Client is not registered for this origin.' });
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', normalizedOrigin);
    res.setHeader('Vary', 'Origin');
    res.json({ clientName: client.name });
  });

  app.post('/auth/client/login', access.clientLogin);
  app.post('/auth/client/logout', access.requireClient, access.clientLogout);
  app.post('/auth/owner/login', access.ownerLogin);
  app.post('/auth/owner/logout', access.requireOwner, access.ownerLogout);

  app.use('/owner/api', access.requireOwner);

  app.get('/owner/api/clients', (_req, res) => {
    res.json(ownerStorage.getClients().map(exposeOwnerClient));
  });

  app.get('/owner/api/client-summaries', async (_req, res) => {
    const clients = ownerStorage.getClients();
    const summaries = await Promise.all(clients.map(async (client) => {
      if (client.provisioningStatus === 'disabled') {
        return {
          id: client.id,
          summary: {
            reachable: false,
            error: 'הלקוחה מושבתת במערכת המרכזית. הנתונים והשירות לא נמחקו.',
            campaignCount: 0,
            activeCampaigns: 0,
            endedCampaigns: 0,
            savedContacts: 0,
            pendingContacts: 0,
            failedContacts: 0,
            whatsappReady: false,
            whatsappShouldRun: false,
            googleConnected: false,
            campaigns: [],
          } satisfies OwnerClientSummary,
        };
      }
      try {
        return { id: client.id, summary: await fetchClientSummary(client) };
      } catch (err: any) {
        return {
          id: client.id,
          summary: {
            reachable: false,
            error: err?.message ?? String(err),
            campaignCount: 0,
            activeCampaigns: 0,
            endedCampaigns: 0,
            savedContacts: 0,
            pendingContacts: 0,
            failedContacts: 0,
            whatsappReady: false,
            whatsappShouldRun: false,
            googleConnected: false,
            campaigns: [],
          } satisfies OwnerClientSummary,
        };
      }
    }));
    res.json({ summaries });
  });

  // What each client (and each of its campaigns / links) cost in Meta message charges. Read-only: asks every client for its counts.
  // `files=current`: each client is counted from its own latest cost-file checkpoint (see costFilePeriods) instead of one shared range.
  // `clientId`: only that client (used to open one of its earlier files, together with from/to).
  app.get('/owner/api/usage', async (req, res) => {
    const range = parseUsageRange(req.query.from, req.query.to);
    if ('error' in range) {
      res.status(400).json({ error: range.error });
      return;
    }
    const currentFileMode = String(req.query.files ?? '') === 'current';
    const onlyClientId = String(req.query.clientId ?? '').trim();
    const prices = readUsagePrices();
    const clients = ownerStorage.getClients()
      .filter((client) => client.managementUrl && client.ownerAccessToken)
      .filter((client) => !onlyClientId || client.id === onlyClientId);
    const inputs: ClientUsageInput[] = await Promise.all(clients.map(async (client): Promise<ClientUsageInput> => {
      const files = costFilePeriods(client.costCheckpoints);
      const base = {
        clientId: client.id,
        clientName: client.name,
        disabled: client.provisioningStatus === 'disabled',
        billed: client.whatsappProvider === 'META_CLOUD_API',
        files,
      };
      const query = new URLSearchParams();
      const from = currentFileMode ? (files[files.length - 1].fromIso ?? null) : (range.fromMs === null ? null : new Date(range.fromMs).toISOString());
      const to = currentFileMode ? null : (range.toMs === null ? null : new Date(range.toMs).toISOString());
      if (from) query.set('from', from);
      if (to) query.set('to', to);
      try {
        const result = await fetchClientAsOwner<{ usage?: MessageUsage }>(client, `/owner-api/message-usage?${query.toString()}`, { signal: AbortSignal.timeout(20_000) });
        if (!result.ok || !result.body?.usage) {
          return { ...base, usage: null, error: result.status === 404 ? 'הלקוחה עדיין לא תומכת בדוח (גרסה ישנה)' : `HTTP ${result.status}` };
        }
        return { ...base, usage: result.body.usage };
      } catch (err: any) {
        return { ...base, usage: null, error: err?.message ?? String(err) };
      }
    }));
    res.json({
      generatedAt: new Date().toISOString(),
      mode: currentFileMode ? 'currentFile' : 'range',
      from: range.fromMs === null ? null : new Date(range.fromMs).toISOString(),
      to: range.toMs === null ? null : new Date(range.toMs).toISOString(),
      ...buildCostReport(inputs, prices),
    });
  });

  // "Create a new file": closes the client's running cost count at this instant. The earlier file stays available (nothing is deleted);
  // counting restarts from now. A second press within a minute is refused so a double click cannot create an empty file.
  app.post('/owner/api/clients/:id/cost-file', (req, res) => {
    const client = ownerStorage.getClient(String(req.params.id));
    if (!client) {
      res.status(404).json({ error: 'לקוחה לא נמצאה' });
      return;
    }
    const files = costFilePeriods(client.costCheckpoints);
    const lastMark = files[files.length - 1].fromIso;
    if (lastMark && Date.now() - Date.parse(lastMark) < 60_000) {
      res.status(409).json({ error: 'נוצר קובץ חדש לפני פחות מדקה', files });
      return;
    }
    const updated = ownerStorage.addCostCheckpoint(client.id);
    res.json({ ok: true, files: costFilePeriods(updated?.costCheckpoints) });
  });

  app.get('/owner/api/provisioning-status', (_req, res) => {
    res.json({
      configured: !dokployProvisioner.configurationError,
      error: dokployProvisioner.configurationError,
    });
  });

  app.get('/owner/api/system-alerts/status', (_req, res) => {
    res.json({ emailConfigured: systemAlertEmailConfigured() });
  });

  app.post('/owner/api/system-alerts/test', (_req, res) => {
    testSystemAlertEmail('FlowsBiz alert test');
    res.status(202).json({ ok: true, emailConfigured: systemAlertEmailConfigured() });
  });

  const provisionClient = async (id: string) => {
    const client = ownerStorage.getClient(id);
    if (!client) throw new Error('לקוחה לא נמצאה');
    if (dokployProvisioner.configurationError) {
      throw new Error(dokployProvisioner.configurationError);
    }

    let current = ownerStorage.updateClient(id, {
      provisioningStatus: 'provisioning',
      provisioningError: undefined,
    })!;
    try {
      current = await dokployProvisioner.provision(current, (patch) => {
        return ownerStorage.updateClient(id, patch)!;
      });
      const updated = ownerStorage.updateClient(id, {
        provisioningStatus: 'deploying',
        provisioningError: undefined,
      })!;
      // The client's provider/URL/token may have just changed - drop any cached
      // route list so gateway routing re-reads it on the next inbound message.
      routesCache.invalidate(id);
      return updated;
    } catch (err: any) {
      const message = err?.message ?? String(err);
      console.error(`Dokploy provisioning failed for client ${id}: ${message}`);
      ownerStorage.updateClient(id, {
        provisioningStatus: 'failed',
        provisioningError: message,
      });
      routesCache.invalidate(id);
      throw new Error(message);
    }
  };

  type BulkRedeployResult = { id: string; name: string; ok: boolean; error?: string; skipped?: boolean; retried?: boolean; healthOk?: boolean };
  let bulkRedeployJob: {
    running: boolean;
    startedAt: string;
    finishedAt?: string;
    total: number;
    current?: string;
    results: BulkRedeployResult[];
  } | null = null;

  // Small gap between clients so a rate-limit / worker-load window is not hit by
  // every client back-to-back. The real protection is redeployExistingClient()
  // polling each build to a genuine terminal status, not this stagger.
  const BULK_REDEPLOY_STAGGER_MS = 8_000;
  const bulkRedeploySleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  const runBulkRedeploy = async () => {
    const clients = ownerStorage
      .getClients()
      .filter((client) => client.provisioningStatus !== 'disabled');
    bulkRedeployJob = {
      running: true,
      startedAt: new Date().toISOString(),
      total: clients.length,
      results: [],
    };

    for (let i = 0; i < clients.length; i += 1) {
      const client = clients[i];
      bulkRedeployJob.current = client.name;
      try {
        // NOTE: redeployExistingClient - NOT provisionClient. The bulk button
        // must never rewrite Git provider / environment / build type; it only
        // deploys the latest commit for what is already configured (using
        // application.deploy so it actually re-clones - see the comment on
        // redeployExistingClient) and waits for the real result.
        const result = await dokployProvisioner.redeployExistingClient(client);
        // A redeploy can swap the running build; drop the cached route list so
        // the gateway re-reads it rather than trusting a pre-redeploy snapshot.
        routesCache.invalidate(client.id);
        bulkRedeployJob.results.push({
          id: client.id,
          name: client.name,
          ok: result.ok,
          error: result.error,
          skipped: result.skipped,
          retried: result.retried,
          healthOk: result.healthOk,
        });
      } catch (err: any) {
        bulkRedeployJob.results.push({
          id: client.id,
          name: client.name,
          ok: false,
          error: err?.message ?? String(err),
        });
      }
      if (i < clients.length - 1) await bulkRedeploySleep(BULK_REDEPLOY_STAGGER_MS);
    }

    bulkRedeployJob.running = false;
    bulkRedeployJob.current = undefined;
    bulkRedeployJob.finishedAt = new Date().toISOString();
  };

  const exposeBulkRedeployJob = () => {
    const job = bulkRedeployJob;
    if (!job) {
      return {
        running: false,
        total: 0,
        succeeded: 0,
        failed: 0,
        results: [] as BulkRedeployResult[],
      };
    }
    return {
      ...job,
      succeeded: job.results.filter((item) => item.ok).length,
      failed: job.results.filter((item) => !item.ok && !item.skipped).length,
      skipped: job.results.filter((item) => item.skipped).length,
    };
  };

  const exposeOwnerClient = (client: ManagedClient) => ({
    ...client,
    metaAccessToken: undefined,
    metaVerifyToken: undefined,
    metaRegistrationPin: undefined,
    metaConnectLinkTokenHash: undefined,
    dokployPostgresDatabasePassword: undefined,
    postgresStorageEnabled: Boolean(client.dokployPostgresId),
    metaWebhookUrl: dokployProvisioner.getMetaWebhookUrl(client),
    twilioWebhookUrl: dokployProvisioner.getTwilioWebhookUrl(client),
  });

  // ── Embedded Signup for a customer-owned WhatsApp number (Coexistence) ──────
  // docs/embedded-signup-automation-plan-2026-09-28.md, sections 3.1-3.3, and the
  // owner-approved correction in docs/embedded-signup-coexistence-event-contract-finding-2026-09-29.md.
  const metaEmbeddedSignupConfigured = (): boolean =>
    Boolean(config.META_APP_ID && config.META_EMBEDDED_SIGNUP_CONFIG_ID && config.META_APP_SECRET);

  const saveMetaOnboardingState = (clientId: string, patch: { status: MetaOnboardingStatus; step: string; error?: string; completedAt?: string }) => {
    ownerStorage.updateClient(clientId, {
      metaOnboarding: {
        status: patch.status,
        step: patch.step,
        error: patch.error ? redactSecrets(patch.error) : undefined,
        completedAt: patch.completedAt,
        updatedAt: new Date().toISOString(),
      },
    });
  };

  /**
   * Steps 3.3.3-3.3.10: token verification through provisioning. Reused by both
   * the initial /connect/meta/:token/complete call (right after the code
   * exchange, step 3.3.2, already saved metaAccessToken + metaWabaId) and the
   * owner's "retry from failed step" action. Every Graph call here is
   * idempotent (plan section 3.3: "כל צעד חייב להיות אידמפוטנטי"), so a retry
   * simply re-runs the whole sequence instead of tracking a precise resume
   * point - it can never repeat the one-shot code exchange, because that
   * already happened and is not part of this function.
   */
  const runMetaEmbeddedSignupSteps = async (clientId: string): Promise<ManagedClient> => {
    const client = ownerStorage.getClient(clientId);
    if (!client || !client.metaAccessToken || !client.metaWabaId) {
      throw new Error('אין נתוני חיבור שמורים ללקוחה הזו - יש להתחיל מקישור חיבור חדש.');
    }
    const graphApiVersion = config.META_GRAPH_API_VERSION;
    const accessToken = client.metaAccessToken;
    const wabaId = client.metaWabaId;

    try {
      await verifyMetaEmbeddedSignupToken({ graphApiVersion, appId: config.META_APP_ID, appSecret: config.META_APP_SECRET, accessToken, wabaId });
      saveMetaOnboardingState(clientId, { status: 'in_progress', step: 'token_verified' });

      // Coexistence's FINISH event never gives us phone_number_id (see the finding doc) - the
      // server discovers it itself and, per the owner's decision there, refuses anything but
      // exactly one phone number under the WABA rather than guessing which one to use.
      const phoneNumberId = await discoverMetaDedicatedPhoneNumberId({ graphApiVersion, wabaId, accessToken });
      const details = await getMetaPhoneNumberDetails({ graphApiVersion, phoneNumberId, accessToken });
      saveMetaOnboardingState(clientId, { status: 'in_progress', step: 'phone_verified' });

      if (phoneNumberId === config.META_PHONE_NUMBER_ID) {
        throw new Error('המספר שהתקבל הוא המספר המשותף של המערכת - לא ניתן לחבר אותו כמספר ייעודי.');
      }
      const conflicting = ownerStorage.getClients().find((other) => other.id !== clientId && String(other.metaPhoneNumberId || '').trim() === phoneNumberId);
      if (conflicting) {
        throw new Error(`המספר הזה כבר מחובר ללקוחה אחרת (${conflicting.name}).`);
      }
      saveMetaOnboardingState(clientId, { status: 'in_progress', step: 'uniqueness_checked' });

      await subscribeMetaWabaApp({ graphApiVersion, wabaId, accessToken });
      saveMetaOnboardingState(clientId, { status: 'in_progress', step: 'subscribed_apps' });

      // Section 7.1 of docs/embedded-signup-first-live-test-2026-10-13.md: decide server-side,
      // never from the browser-reported FINISH event name, which of the two paths this number is
      // actually on. A detection failure is treated exactly like any other step above - it throws
      // into the catch below, leaving the client 'failed' rather than guessing and risking a
      // register() call against a number still active in the WhatsApp Business app.
      const onboardingPath = await detectMetaOnboardingPath({ graphApiVersion, phoneNumberId, accessToken });
      ownerStorage.updateClient(clientId, { metaOnboardingPath: onboardingPath });
      saveMetaOnboardingState(clientId, { status: 'in_progress', step: 'path_detected' });

      ownerStorage.updateClient(clientId, {
        metaPhoneNumberId: phoneNumberId,
        metaDisplayPhoneNumber: details.displayPhoneNumber,
        provisioningError: undefined,
      });

      const provisioned = await provisionClient(clientId);

      if (onboardingPath === 'coexistence') {
        // Coexistence never calls .../register (Meta: the number is already registered and doing so
        // risks disconnecting the WhatsApp Business app). These two syncs replace it, run immediately,
        // and are tracked separately from the steps above because - unlike them - a failure here must
        // not block the client from going live: the number is already usable, and Meta gives 24h
        // before it disconnects the business app over an unsynced number (plan section 3.3.7).
        // Each sync is attempted independently - contacts and history are unrelated operations, so a
        // failure in one must not skip the other (plan: "מבצעים את שניהם מיד").
        const smbSyncErrors: string[] = [];
        for (const syncType of ['smb_app_state_sync', 'history'] as const) {
          try {
            await syncMetaSmbAppData({ graphApiVersion, phoneNumberId, accessToken, syncType });
          } catch (err: any) {
            smbSyncErrors.push(`${syncType}: ${err?.message ?? String(err)}`);
          }
        }
        const smbSyncError = smbSyncErrors.length ? smbSyncErrors.join(' | ') : undefined;

        if (smbSyncError) {
          saveMetaOnboardingState(clientId, { status: 'in_progress', step: 'smb_sync_failed', error: smbSyncError });
          // First failure only - this is the anchor the 20h stale-sync sweep (below) measures against.
          if (!ownerStorage.getClient(clientId)?.metaSmbSyncFirstFailedAt) {
            ownerStorage.updateClient(clientId, { metaSmbSyncFirstFailedAt: new Date().toISOString() });
          }
          notifySystemAlert({
            key: `meta-embedded-signup-smb-sync-failed-${clientId}`,
            severity: 'warning',
            title: 'סנכרון היסטוריה/אנשי קשר נכשל בחיבור מספר ייעודי',
            message: 'המספר חובר ופרוס, אך סנכרון smb_app_data נכשל. יש ללחוץ "נסה שוב" בדשבורד הלקוחה - אם הסנכרון לא יצליח תוך 24 שעות מהחיבור, Meta תנתק את הלקוחה מהאפליקציה.',
            details: { clientId, error: smbSyncError },
          });
        } else {
          saveMetaOnboardingState(clientId, { status: 'connected', step: 'completed', completedAt: new Date().toISOString() });
          ownerStorage.updateClient(clientId, { metaSmbSyncFirstFailedAt: undefined });
        }

        notifySystemAlert({
          key: `meta-embedded-signup-connected-${clientId}`,
          severity: 'warning',
          title: 'לקוחה חיברה מספר WhatsApp ייעודי',
          message: `הלקוחה "${provisioned.name}" סיימה את תהליך ה-Embedded Signup (מסלול Coexistence)${smbSyncError ? ', עם כשל בסנכרון smb_app_data' : ''}.`,
          details: { clientId, phoneNumberId, displayPhoneNumber: details.displayPhoneNumber },
        });

        return ownerStorage.getClient(clientId)!;
      }

      // onboardingPath === 'cloud_api': register() is this path's equivalent of the syncs above -
      // there is no business app to sync with, and the number cannot send or receive anything on
      // Cloud API until this succeeds (section 7.2; production incident 2026-10-13, #133010).
      // There is no smb sync here, so metaSmbSyncFirstFailedAt must never be set on this path -
      // clear it defensively in case a client's path was ever misdetected before this code existed.
      let pin = ownerStorage.getClient(clientId)?.metaRegistrationPin;
      if (!pin) {
        // Generated and persisted BEFORE the register() call (section 7.2 requirement) so that a
        // later retry - after a register failure - resends the SAME pin rather than a new one,
        // which register() would otherwise reject as not matching the number's current pin.
        pin = generateMetaRegistrationPin();
        ownerStorage.updateClient(clientId, { metaRegistrationPin: pin });
      }
      try {
        await registerMetaPhoneNumber({ graphApiVersion, phoneNumberId, accessToken, pin });
      } catch (err: any) {
        const message = err?.message ?? String(err);
        // Mirrors the smb_sync_failed branch above: the client is already live on its number
        // (provisioned just above), just not yet able to send/receive - 'in_progress', not
        // 'failed', and no 'connected' status until register() actually succeeds.
        saveMetaOnboardingState(clientId, { status: 'in_progress', step: 'register_failed', error: message });
        notifySystemAlert({
          key: `meta-embedded-signup-register-failed-${clientId}`,
          severity: 'warning',
          title: 'רישום מספר WhatsApp ייעודי ל-Cloud API נכשל',
          message: 'המספר חובר ופרוס, אך הרישום שלו ל-Cloud API נכשל - הוא אינו שולח ואינו מקבל הודעות. יש ללחוץ "נסה שוב" בדשבורד הלקוחה.',
          details: { clientId, phoneNumberId, error: message },
        });
        return ownerStorage.getClient(clientId)!;
      }

      ownerStorage.updateClient(clientId, { metaSmbSyncFirstFailedAt: undefined });
      saveMetaOnboardingState(clientId, { status: 'connected', step: 'completed', completedAt: new Date().toISOString() });
      notifySystemAlert({
        key: `meta-embedded-signup-connected-${clientId}`,
        severity: 'warning',
        title: 'לקוחה חיברה מספר WhatsApp ייעודי',
        message: `הלקוחה "${provisioned.name}" סיימה את תהליך ה-Embedded Signup (מסלול מספר רגיל, נרשם ל-Cloud API).`,
        details: { clientId, phoneNumberId, displayPhoneNumber: details.displayPhoneNumber },
      });

      return ownerStorage.getClient(clientId)!;
    } catch (err: any) {
      const message = err?.message ?? String(err);
      const lastStep = ownerStorage.getClient(clientId)?.metaOnboarding?.step || 'token_verified';
      saveMetaOnboardingState(clientId, { status: 'failed', step: lastStep, error: message });
      throw new Error(message);
    }
  };

  // Section 3.3.7: Meta disconnects the WhatsApp Business app if smb_app_data sync has not
  // succeeded within ~24h of connecting. A critical alert at 20h gives the owner a window to
  // retry before that happens. notifySystemAlert's own 30-minute per-key throttle keeps this
  // from spamming on every sweep once a client is past the threshold.
  const META_SMB_SYNC_STALE_ALERT_MS = 20 * 60 * 60 * 1000;
  const META_SMB_SYNC_STALE_SWEEP_MS = 15 * 60 * 1000;
  const sweepStaleMetaSmbSyncs = () => {
    const now = Date.now();
    for (const client of ownerStorage.getClients()) {
      if (!client.metaSmbSyncFirstFailedAt) continue;
      const failedAt = new Date(client.metaSmbSyncFirstFailedAt).getTime();
      if (!Number.isFinite(failedAt) || now - failedAt < META_SMB_SYNC_STALE_ALERT_MS) continue;
      notifySystemAlert({
        key: `meta-embedded-signup-smb-sync-stale-${client.id}`,
        severity: 'critical',
        title: 'סנכרון smb_app_data תקוע מעל 20 שעות',
        message: `הלקוחה "${client.name}" מחוברת עם מספר ייעודי אך הסנכרון עם WhatsApp Business נכשל ולא הצליח מעל 20 שעות. Meta עלולה לנתק את האפליקציה בטלפון תוך כ-24 שעות מהחיבור. יש ללחוץ "נסה שוב" בדשבורד הלקוחה בהקדם.`,
        details: { clientId: client.id, firstFailedAt: client.metaSmbSyncFirstFailedAt },
      });
    }
  };
  const staleMetaSmbSyncTimer = setInterval(sweepStaleMetaSmbSyncs, META_SMB_SYNC_STALE_SWEEP_MS);
  if (typeof (staleMetaSmbSyncTimer as any).unref === 'function') (staleMetaSmbSyncTimer as any).unref();

  // Serializes concurrent requests for the SAME one-time link - a double-click must complete
  // exactly once (plan section 6, test 1: "לחיצה כפולה מקבילה שמשלימה פעם אחת בלבד").
  const metaConnectLinkInFlight = new Set<string>();

  // Section 5: rate limit on /connect/meta/* - these are the first PUBLIC, unauthenticated
  // routes on the admin/gateway service, and every request (even a wrong token) scans the
  // full client list. An in-memory per-IP sliding window is enough here - no new dependency,
  // and unlike the owner/client login limiter (accessControl.ts) this counts every request,
  // not just failures, since there is no notion of a "failed" GET.
  const CONNECT_LINK_RATE_LIMIT_WINDOW_MS = 60_000;
  const CONNECT_LINK_RATE_LIMIT_MAX = 20;
  const connectLinkRateLimitState = new Map<string, { count: number; windowStart: number }>();
  const connectLinkRateLimitKey = (req: express.Request): string => {
    const forwarded = String(req.get('x-forwarded-for') || '').split(',')[0]?.trim();
    return forwarded || req.ip || req.socket.remoteAddress || 'unknown';
  };
  const connectLinkRateLimit = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const key = connectLinkRateLimitKey(req);
    const now = Date.now();
    const entry = connectLinkRateLimitState.get(key);
    if (!entry || now - entry.windowStart >= CONNECT_LINK_RATE_LIMIT_WINDOW_MS) {
      connectLinkRateLimitState.set(key, { count: 1, windowStart: now });
      next();
      return;
    }
    entry.count += 1;
    if (entry.count > CONNECT_LINK_RATE_LIMIT_MAX) {
      res.setHeader('Retry-After', String(Math.ceil((CONNECT_LINK_RATE_LIMIT_WINDOW_MS - (now - entry.windowStart)) / 1000)));
      res.status(429).json({ error: 'יותר מדי בקשות. נא לנסות שוב בעוד דקה.' });
      return;
    }
    next();
  };
  // Bounds memory - without this, every unique IP that ever hit /connect/meta/* stays in the
  // map forever, even long after its window expired.
  const connectLinkRateLimitSweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of connectLinkRateLimitState) {
      if (now - entry.windowStart >= CONNECT_LINK_RATE_LIMIT_WINDOW_MS) connectLinkRateLimitState.delete(key);
    }
  }, CONNECT_LINK_RATE_LIMIT_WINDOW_MS);
  if (typeof (connectLinkRateLimitSweepTimer as any).unref === 'function') (connectLinkRateLimitSweepTimer as any).unref();
  // Scoped to this one path prefix - every other route (including /owner/api/*) is untouched.
  app.use('/connect/meta', connectLinkRateLimit);

  app.get('/connect/meta/:token', (_req, res) => {
    if (!metaEmbeddedSignupConfigured()) {
      res.status(404).send('Not found');
      return;
    }
    res.sendFile(path.join(ownerPublicDir, 'connect-meta.html'));
  });

  app.get('/connect/meta/:token/info', (req, res) => {
    if (!metaEmbeddedSignupConfigured()) {
      res.status(404).json({ valid: false });
      return;
    }
    const tokenHash = hashConnectLinkToken(req.params.token);
    const now = Date.now();
    const client = ownerStorage.getClients().find((candidate) => validateConnectLinkToken(candidate, tokenHash, now).ok);
    if (!client) {
      res.status(410).json({ valid: false });
      return;
    }
    res.json({ valid: true, appId: config.META_APP_ID, configId: config.META_EMBEDDED_SIGNUP_CONFIG_ID, graphApiVersion: config.META_GRAPH_API_VERSION });
  });

  app.post('/connect/meta/:token/complete', async (req, res) => {
    if (!metaEmbeddedSignupConfigured()) {
      res.status(404).json({ error: 'לא נמצא' });
      return;
    }
    const tokenHash = hashConnectLinkToken(req.params.token);
    if (metaConnectLinkInFlight.has(tokenHash)) {
      res.status(409).json({ error: 'הבקשה כבר בטיפול. נא להמתין.' });
      return;
    }
    metaConnectLinkInFlight.add(tokenHash);
    try {
      const now = Date.now();
      const client = ownerStorage.getClients().find((candidate) => validateConnectLinkToken(candidate, tokenHash, now).ok);
      if (!client) {
        res.status(410).json({ error: 'הקישור אינו תקף, פג תוקפו, או שכבר נעשה בו שימוש.' });
        return;
      }
      const code = String(req.body?.code || '').trim();
      const wabaId = String(req.body?.wabaId || '').trim();
      if (!code || !wabaId) {
        res.status(400).json({ error: 'חסרים נתונים מתהליך ההתחברות של Meta.' });
        return;
      }

      // Step 1 (3.3): mark the link used atomically, before anything else runs. Meta's `code` is
      // one-time-use regardless, so nothing is gained by delaying this, and it is what makes a
      // concurrent double-click land on "invalid link" instead of running the flow twice.
      ownerStorage.updateClient(client.id, { metaConnectLinkUsedAt: new Date().toISOString(), metaWabaId: wabaId });
      saveMetaOnboardingState(client.id, { status: 'in_progress', step: 'link_validated' });

      // Step 2 (3.3): exchange the code and persist the token immediately, before verification -
      // so a failure in any later step can be retried (via runMetaEmbeddedSignupSteps) without
      // ever repeating Embedded Signup itself.
      let accessToken: string;
      try {
        const exchanged = await exchangeMetaEmbeddedSignupCode({
          graphApiVersion: config.META_GRAPH_API_VERSION,
          appId: config.META_APP_ID,
          appSecret: config.META_APP_SECRET,
          code,
        });
        accessToken = exchanged.accessToken;
      } catch (err: any) {
        const message = err?.message ?? String(err);
        saveMetaOnboardingState(client.id, { status: 'failed', step: 'code_exchanged', error: message });
        res.status(502).json({ error: message });
        return;
      }
      ownerStorage.updateClient(client.id, { metaAccessToken: accessToken });
      saveMetaOnboardingState(client.id, { status: 'in_progress', step: 'code_exchanged' });

      try {
        const updated = await runMetaEmbeddedSignupSteps(client.id);
        res.json({ ok: true, client: exposeOwnerClient(updated) });
      } catch (err: any) {
        res.status(502).json({ error: err?.message ?? String(err) });
      }
    } finally {
      metaConnectLinkInFlight.delete(tokenHash);
    }
  });

  app.post('/owner/api/clients', async (req, res) => {
    const name = String(req.body?.name ?? '').trim();
    const accessCode = String(req.body?.accessCode ?? '').trim();
    const providerInput = String(req.body?.whatsappProvider ?? '').trim();
    if (providerInput && !['BAILEYS', 'META_CLOUD_API'].includes(providerInput)) {
      res.status(400).json({ error: 'New clients can be created only as Baileys or Meta Cloud API clients.' });
      return;
    }
    const requestedProvider = (providerInput || 'BAILEYS') as Extract<ManagedClient['whatsappProvider'], 'BAILEYS' | 'META_CLOUD_API'>;
    const plan: ManagedClient['plan'] = 'self_service';
    const maxCampaigns = Math.max(1, Math.min(Number(req.body?.maxCampaigns) || 7, 50));
    const serviceExpiresAt = typeof req.body?.serviceExpiresAt === 'string' && req.body.serviceExpiresAt.trim()
      ? req.body.serviceExpiresAt.trim()
      : undefined;
    const twilioFrom = normalizeTwilioFrom(req.body?.twilioFrom);
    const botReplyDelayMs = normalizeBotReplyDelayMs(req.body?.botReplyDelayMs);
    if (!name) {
      res.status(400).json({ error: 'שם לקוחה חסר' });
      return;
    }
    if (accessCode.length < 8) {
      res.status(400).json({ error: 'הסיסמה ללקוחה חייבת להכיל לפחות 8 תווים' });
      return;
    }
    if (accessCode.length > 128) {
      res.status(400).json({ error: 'הסיסמה ללקוחה ארוכה מדי' });
      return;
    }
    if (twilioFrom === null) {
      res.status(400).json({ error: 'מספר Twilio חייב להיות בפורמט מלא עם קידומת מדינה, למשל +16602902811' });
      return;
    }
    if (botReplyDelayMs === null) {
      res.status(400).json({ error: 'דיליי הודעות חייב להיות מספר בין 0 ל-60000 מילישניות' });
      return;
    }
    const client = ownerStorage.addClient(name, accessCode, {
      plan,
      readonlyDashboard: false,
      maxCampaigns,
      serviceExpiresAt,
      whatsappProvider: requestedProvider,
      twilioFrom: undefined,
      botReplyDelayMs,
    });
    if (dokployProvisioner.configurationError) {
      const localClient = ownerStorage.updateClient(client.id, {
        provisioningStatus: 'failed',
        provisioningError: dokployProvisioner.configurationError,
      })!;
      res.status(201).json({
        ...exposeOwnerClient(localClient),
        warning: dokployProvisioner.configurationError,
      });
      return;
    }
    try {
      res.status(201).json(exposeOwnerClient(await provisionClient(client.id)));
    } catch (err: any) {
      res.status(502).json({
        error: err?.message ?? String(err),
        client: ownerStorage.getClient(client.id) ? exposeOwnerClient(ownerStorage.getClient(client.id)!) : null,
      });
    }
  });

  app.patch('/owner/api/clients/:id', async (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) {
      res.status(404).json({ error: 'לקוחה לא נמצאה' });
      return;
    }
    const patch: Partial<ManagedClient> = {};
    if ('maxCampaigns' in req.body) {
      const maxCampaigns = normalizeCampaignLimit(req.body?.maxCampaigns);
      if (maxCampaigns === null) {
        res.status(400).json({ error: 'מגבלת הקמפיינים חייבת להיות מספר שלם בין 1 ל-50.' });
        return;
      }
      patch.maxCampaigns = maxCampaigns;
    }
    if ('twilioFrom' in req.body) {
      const twilioFrom = normalizeTwilioFrom(req.body?.twilioFrom);
      if (twilioFrom === null) {
        res.status(400).json({ error: 'מספר Twilio חייב להיות בפורמט מלא עם קידומת מדינה, למשל +16602902811' });
        return;
      }
      patch.twilioFrom = twilioFrom;
    }
    if ('botReplyDelayMs' in req.body) {
      const botReplyDelayMs = normalizeBotReplyDelayMs(req.body?.botReplyDelayMs);
      if (botReplyDelayMs === null) {
        res.status(400).json({ error: 'דיליי הודעות חייב להיות מספר בין 0 ל-60000 מילישניות' });
        return;
      }
      patch.botReplyDelayMs = botReplyDelayMs;
    }
    if ('metaPhoneNumberId' in req.body) {
      const metaPhoneNumberId = String(req.body?.metaPhoneNumberId ?? '').trim();
      if (metaPhoneNumberId && !/^\d{5,32}$/.test(metaPhoneNumberId)) {
        res.status(400).json({ error: 'Phone Number ID של Meta חייב להכיל ספרות בלבד.' });
        return;
      }
      patch.metaPhoneNumberId = metaPhoneNumberId || undefined;
    }
    if ('metaDisplayPhoneNumber' in req.body) {
      const metaDisplayPhoneNumber = String(req.body?.metaDisplayPhoneNumber ?? '').replace(/\D/g, '');
      if (metaDisplayPhoneNumber && !/^\d{8,18}$/.test(metaDisplayPhoneNumber)) {
        res.status(400).json({ error: 'מספר התצוגה של Meta חייב להיות בפורמט בינלאומי, ספרות בלבד.' });
        return;
      }
      patch.metaDisplayPhoneNumber = metaDisplayPhoneNumber || undefined;
    }
    if ('metaAccessToken' in req.body) {
      const metaAccessToken = String(req.body?.metaAccessToken ?? '').trim();
      if (metaAccessToken) patch.metaAccessToken = metaAccessToken;
    }
    if ('metaVerifyToken' in req.body) {
      const metaVerifyToken = String(req.body?.metaVerifyToken ?? '').trim();
      if (metaVerifyToken) patch.metaVerifyToken = metaVerifyToken;
    }
    if (patch.maxCampaigns !== undefined && client.managementUrl && client.provisioningStatus !== 'disabled') {
      try {
        const synced = await fetchClientAsOwner(client, '/owner-api/settings/campaign-limit', {
          method: 'PATCH',
          body: JSON.stringify({ maxCampaigns: patch.maxCampaigns }),
        });
        if (!synced.ok) {
          res.status(502).json({
            error: synced.body?.error || 'שמירת המגבלה ביחידת הלקוח נכשלה. יש לעדכן את היחידה לגרסה האחרונה ולנסות שוב.',
          });
          return;
        }
      } catch (err) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'לא ניתן לעדכן כרגע את יחידת הלקוח.',
        });
        return;
      }
    }
    const updated = ownerStorage.updateClient(client.id, patch);
    res.json(updated ? exposeOwnerClient(updated) : null);
  });

  app.post('/owner/api/clients/:id/disable', (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) {
      res.status(404).json({ error: 'לקוחה לא נמצאה' });
      return;
    }
    if (client.provisioningStatus === 'disabled') {
      res.json(exposeOwnerClient(client));
      return;
    }
    const updated = ownerStorage.updateClient(client.id, {
      provisioningStatus: 'disabled',
      disabledAt: new Date().toISOString(),
      disabledReason: String(req.body?.reason || 'הושבתה ידנית מדשבורד המנהלים').trim().slice(0, 240),
    });
    // A disabled client must drop out of gateway routing immediately, not only
    // once its cached route list ages out.
    routesCache.invalidate(client.id);
    console.log('[OWNER_CLIENT_DISABLED]', client.id, client.name);
    res.json(updated ? exposeOwnerClient(updated) : null);
  });

  app.post('/owner/api/clients/:id/enable', async (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) {
      res.status(404).json({ error: 'לקוחה לא נמצאה' });
      return;
    }
    if (client.provisioningStatus !== 'disabled') {
      res.json(exposeOwnerClient(client));
      return;
    }
    if (!client.managementUrl) {
      res.status(409).json({ error: 'לא ניתן להפעיל מחדש לקוחה ללא כתובת שירות.' });
      return;
    }
    try {
      const healthUrl = new URL('/health', client.managementUrl).toString();
      const response = await fetch(healthUrl, { signal: AbortSignal.timeout(8_000) });
      const health = await response.json().catch(() => null) as {
        clientConfigured?: boolean;
        storage?: { ready?: boolean };
      } | null;
      if (!response.ok || health?.clientConfigured !== true || health?.storage?.ready === false) {
        res.status(503).json({ error: 'השירות של הלקוחה עדיין אינו זמין או שהאחסון אינו מוכן. הלקוחה נשארה מושבתת.' });
        return;
      }
      if (client.whatsappProvider === 'META_CLOUD_API') {
        const routesResult = await fetchClientAsOwner<MetaGatewayRoute[]>(client, '/owner-api/meta-routes', {
          signal: AbortSignal.timeout(8_000),
        });
        if (!routesResult.ok || !Array.isArray(routesResult.body)) {
          res.status(503).json({ error: 'לא ניתן לקרוא את הטריגרים של הלקוחה. הלקוחה נשארה מושבתת ולא צורפה לניתוב.' });
          return;
        }
        const reservedRoutes = routesResult.body.filter(metaCampaignReservesTrigger);
        const checks = await Promise.all(reservedRoutes.map((route) =>
          inspectMetaTriggerAvailability(client, route.triggerPhrase, route.id, route.routeKind)));
        if (checks.some((check) => check.available !== true)) {
          res.status(409).json({ error: 'לא ניתן להפעיל מחדש: לפחות טריגר פעיל אחד של הלקוחה תפוס אצל לקוח Meta אחר.' });
          return;
        }
      }
      const updated = ownerStorage.updateClient(client.id, {
        provisioningStatus: 'ready',
        provisioningError: undefined,
        disabledAt: undefined,
        disabledReason: undefined,
      });
      // Re-enabled: force a fresh route read on the next inbound message rather
      // than serving whatever was cached before it was disabled.
      routesCache.invalidate(client.id);
      console.log('[OWNER_CLIENT_ENABLED]', client.id, client.name);
      res.json(updated ? exposeOwnerClient(updated) : null);
    } catch (err) {
      console.warn('[OWNER_CLIENT_ENABLE_FAILED]', client.id, err);
      res.status(503).json({ error: 'לא ניתן להשלים את בדיקות הבריאות והטריגרים. הלקוחה נשארה מושבתת ולא צורפה לניתוב.' });
    }
  });

  app.post('/owner/api/clients/:id/migrate-to-meta', async (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) {
      res.status(404).json({ error: 'Client not found' });
      return;
    }
    if (client.whatsappProvider === 'META_CLOUD_API') {
      res.json(exposeOwnerClient(client));
      return;
    }
    if (client.whatsappProvider !== 'TWILIO_API') {
      res.status(409).json({ error: 'Only Twilio clients can be migrated to Meta Cloud API.' });
      return;
    }

    const metaRouting = dokployProvisioner.getMetaRoutingConfig();
    if (!metaRouting) {
      res.status(409).json({ error: 'Meta provisioning is not fully configured in flowsbiz-admin.' });
      return;
    }

    const campaignsResult = await fetchClientAsOwner<any[]>(client, '/owner-api/campaigns');
    if (!campaignsResult.ok || !Array.isArray(campaignsResult.body)) {
      res.status(502).json({ error: 'Could not verify that all client campaigns are inactive.' });
      return;
    }
    const activeCampaigns = campaignsResult.body.filter((campaign: any) => campaign?.active === true && campaign?.runtimeStatus !== 'ended');
    if (activeCampaigns.length) {
      res.status(409).json({
        error: 'Disable all active or scheduled campaigns before migrating this client to Meta Cloud API.',
        campaigns: activeCampaigns.map((campaign: any) => ({ id: campaign.id, name: campaign.name, runtimeStatus: campaign.runtimeStatus })),
      });
      return;
    }

    ownerStorage.updateClient(client.id, {
      whatsappProvider: 'META_CLOUD_API',
      metaPhoneNumberId: metaRouting.phoneNumberId,
      metaDisplayPhoneNumber: metaRouting.displayPhoneNumber,
      provisioningError: undefined,
    });

    try {
      res.json(exposeOwnerClient(await provisionClient(client.id)));
    } catch (err: any) {
      res.status(502).json({
        error: err?.message ?? String(err),
        client: ownerStorage.getClient(client.id) ? exposeOwnerClient(ownerStorage.getClient(client.id)!) : null,
      });
    }
  });

  app.get('/owner/api/clients/:id', (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) {
      res.status(404).json({ error: 'לקוחה לא נמצאה' });
      return;
    }
    res.json(exposeOwnerClient(client));
  });

  // Section 3.1: creating a new link invalidates any previous one for this client - it simply
  // overwrites the stored hash/expiry, so the old token (which no longer matches any stored hash)
  // is rejected by validateConnectLinkToken() without any extra bookkeeping.
  // Readiness for turning on META_BUTTON_V1_ISSUE anywhere (spec 3.4 / Codex rule 5): the gateway itself must be set up, and EVERY client of
  // the shared number must answer with both capabilities. Read-only; asks each client the same question the routing asks (no sender data).
  type ButtonFleetReadiness = { ready: boolean; gateway: { resumableHandoverOn: boolean; routingKeys: number }; clients: Array<Record<string, unknown> & { id: string }> };
  const buttonFleetReadiness = async (): Promise<ButtonFleetReadiness & { clientObjects: ManagedClient[] }> => {
    const clients = ownerStorage.getClients().filter((client) => client.whatsappProvider === 'META_CLOUD_API'
      && client.managementUrl && client.ownerAccessToken && client.provisioningStatus !== 'disabled' && metaPhoneScope(client) === 'shared');
    const answered = new Map<string, MetaPendingRouteResponse>();
    const failed = new Map<string, ManagedClient>();
    await Promise.all(clients.map(async (client) => {
      try {
        const result = await fetchClientAsOwner<MetaPendingRouteResponse>(client, '/owner-api/meta-pending-route', {
          method: 'POST', body: JSON.stringify({ phone: '0' }), signal: AbortSignal.timeout(3_000),
        });
        if (result.ok && result.body) answered.set(client.id, result.body); else failed.set(client.id, client);
      } catch { failed.set(client.id, client); }
    }));
    const lacking = clientsLackingFleetCapabilities(clients, answered, new Map(), '');
    // The button setup of each reachable client: it must know its own id, be able to issue AND verify with the kid it signs with, and hold
    // exactly the routing key this gateway derives for it (else its buttons would be rejected here).
    const buttonStatus = new Map<string, ButtonReadinessReport>();
    await Promise.all(clients.map(async (client) => {
      if (failed.has(client.id)) return;
      try {
        const result = await fetchClientAsOwner<ButtonReadinessReport>(client, '/owner-api/button-v1/status', { method: 'GET', signal: AbortSignal.timeout(3_000) });
        if (result.ok && result.body && typeof result.body === 'object' && Array.isArray(result.body.kids)) buttonStatus.set(client.id, result.body);
      } catch { /* leaves the client without a status: not ready */ }
    }));
    const gateway = {
      resumableHandoverOn: process.env.META_RESUMABLE_HANDOVER === '1',
      routingKeys: gatewayButtonKeys.master.size,
    };
    const buttonProblem = (client: ManagedClient): string => {
      const status = buttonStatus.get(client.id);
      if (!status) return 'no_button_status';
      if (status.clientId !== client.id) return 'client_id_mismatch';
      if (!status.issueKid) return 'no_issue_kid';
      if (gatewayButtonKeys.revoked.has(status.issueKid)) return 'issue_kid_revoked_at_gateway';
      const master = gatewayButtonKeys.master.get(status.issueKid);
      if (!master) return 'issue_kid_unknown_at_gateway';
      const mine = status.kids.find((entry) => entry.kid === status.issueKid);
      if (!mine) return 'issue_kid_unusable_at_client';
      if (!mine.selfTest) return 'self_test_failed';
      if (mine.routeFingerprint !== routeKeyFingerprint(deriveRouteKey(master, client.id))) return 'route_key_mismatch';
      return '';
    };
    const clientRows = clients.map((client) => {
      const problem = failed.has(client.id) ? '' : buttonProblem(client);
      return {
        id: client.id, name: client.name,
        reachable: !failed.has(client.id),
        capabilitiesOk: answered.has(client.id) && !lacking.some((candidate) => candidate.id === client.id),
        buttonsOk: !failed.has(client.id) && !problem,
        ...(problem ? { buttonProblem: problem } : {}),
      };
    });
    const ready = gateway.resumableHandoverOn && gateway.routingKeys > 0 && clientRows.length > 0
      && clientRows.every((row) => row.reachable && row.capabilitiesOk && row.buttonsOk);
    return { ready, gateway, clients: clientRows, clientObjects: clients };
  };
  app.get('/owner/api/button-v1/readiness', async (_req, res) => {
    const { clientObjects: _clients, ...report } = await buttonFleetReadiness();
    res.json(report);
  });

  // Fleet lease (src/buttonLease.ts): while the whole fleet is ready, every client is told so for a short time; when it is not, nobody is
  // (their leases run out by themselves). A client that cannot be reached simply has no lease.
  let leaseWasReady = false;
  const pushButtonLeases = async (): Promise<void> => {
    if (process.env.META_RESUMABLE_HANDOVER !== '1' || gatewayButtonKeys.master.size === 0) return;
    const report = await buttonFleetReadiness();
    if (!report.ready) {
      const bad = report.clients.filter((row) => row.reachable !== true || row.capabilitiesOk !== true || row.buttonsOk !== true);
      console.warn('[BUTTON_V1_LEASE_WITHHELD]', bad.map((row) => `${row.id}:${String(row.buttonProblem ?? (row.reachable === true ? 'capabilities' : 'unreachable'))}`).join(',') || 'gateway');
      if (leaseWasReady) {
        notifySystemAlert({
          key: 'button-v1-fleet-not-ready',
          severity: 'warning',
          title: 'אישור צי לכפתורים חתומים הופסק',
          message: 'הצי כבר לא מוכן לכפתורים חתומים, ולכן השער לא מחדש את האישור. לקוחות ינפיקו כפתורים רגילים עד שיחזור.',
          details: { clients: bad.map((row) => row.id) },
        });
      }
      leaseWasReady = false;
      return;
    }
    leaseWasReady = true;
    const ttlMs = leaseTtlMs();
    await Promise.all(report.clientObjects.map(async (client) => {
      try {
        const result = await fetchClientAsOwner(client, '/owner-api/button-v1/lease', { method: 'POST', body: JSON.stringify({ ttlMs }), signal: AbortSignal.timeout(3_000) });
        if (!result.ok) console.warn('[BUTTON_V1_LEASE_PUSH_FAILED]', client.id, `status=${result.status}`);
      } catch (err) { console.warn('[BUTTON_V1_LEASE_PUSH_FAILED]', client.id, err instanceof Error ? err.message : String(err)); }
    }));
  };
  if (process.env.META_RESUMABLE_HANDOVER === '1' && gatewayButtonKeys.master.size > 0) {
    const leaseTimer = setInterval(() => { void pushButtonLeases().catch((err) => console.warn('[BUTTON_V1_LEASE_LOOP_FAILED]', err)); }, leasePushIntervalMs());
    trackTimer(leaseTimer, true);
    void pushButtonLeases().catch((err) => console.warn('[BUTTON_V1_LEASE_LOOP_FAILED]', err));
  }

  app.post('/owner/api/clients/:id/meta-connect-link', (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) {
      res.status(404).json({ error: 'לקוחה לא נמצאה' });
      return;
    }
    if (client.whatsappProvider !== 'META_CLOUD_API') {
      res.status(400).json({ error: 'קישור חיבור זמין רק ללקוחות Meta Cloud API.' });
      return;
    }
    if (!metaEmbeddedSignupConfigured()) {
      res.status(400).json({ error: 'META_APP_ID / META_EMBEDDED_SIGNUP_CONFIG_ID / META_APP_SECRET לא מוגדרים בשירות המנהל.' });
      return;
    }
    const { token, hash } = generateConnectLinkToken();
    const expiresAt = new Date(Date.now() + META_CONNECT_LINK_TTL_MS).toISOString();
    ownerStorage.updateClient(client.id, {
      metaConnectLinkTokenHash: hash,
      metaConnectLinkExpiresAt: expiresAt,
      metaConnectLinkUsedAt: undefined,
    });
    const url = new URL(`/connect/meta/${token}`, config.CLIENT_DIRECTORY_URL).toString();
    res.json({ url, expiresAt });
  });

  // Backend half of the dashboard's "נסה שוב מהשלב שנכשל" button (section 3.6) - resumes from the
  // already-stored metaAccessToken/metaWabaId, never touching the one-time link or the Meta `code`.
  app.post('/owner/api/clients/:id/meta-connect-retry', async (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) {
      res.status(404).json({ error: 'לקוחה לא נמצאה' });
      return;
    }
    if (!client.metaAccessToken || !client.metaWabaId) {
      res.status(409).json({ error: 'אין נתוני חיבור שמורים ללקוחה הזו - יש ליצור קישור חיבור חדש.' });
      return;
    }
    try {
      const updated = await runMetaEmbeddedSignupSteps(client.id);
      res.json(exposeOwnerClient(updated));
    } catch (err: any) {
      res.status(502).json({
        error: err?.message ?? String(err),
        client: ownerStorage.getClient(client.id) ? exposeOwnerClient(ownerStorage.getClient(client.id)!) : null,
      });
    }
  });

  app.post('/owner/api/clients/redeploy-all', async (_req, res) => {
    if (bulkRedeployJob?.running) {
      res.status(409).json(exposeBulkRedeployJob());
      return;
    }
    void runBulkRedeploy().catch((err) => {
      console.error('Bulk client redeploy failed:', err);
      if (bulkRedeployJob) {
        bulkRedeployJob.running = false;
        bulkRedeployJob.finishedAt = new Date().toISOString();
        bulkRedeployJob.results.push({
          id: 'bulk-redeploy',
          name: 'פריסה לכל הלקוחות',
          ok: false,
          error: err?.message ?? String(err),
        });
      }
    });
    res.status(202).json(exposeBulkRedeployJob());
  });

  app.get('/owner/api/clients/redeploy-all/status', (_req, res) => {
    res.json(exposeBulkRedeployJob());
  });

  // Single-client version of the bulk button above - added 2026-09-18 to test
  // the application.deploy fix (docs/load-testing-and-deploy-findings-2026-09-18.md)
  // against one client (e.g. פוקוס) before trusting it for the whole fleet.
  // Same guardrail as the bulk path: goes through redeployExistingClient()
  // only, never provisionClient().
  app.post('/owner/api/clients/:id/redeploy', async (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) {
      res.status(404).json({ error: 'לקוחה לא נמצאה' });
      return;
    }
    try {
      const result = await dokployProvisioner.redeployExistingClient(client);
      routesCache.invalidate(client.id);
      console.log('[OWNER_CLIENT_REDEPLOY]', client.id, client.name, JSON.stringify(result));
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message ?? String(err) });
    }
  });

  app.post('/owner/api/clients/:id/check-ready', async (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) {
      res.status(404).json({ error: 'לקוחה לא נמצאה' });
      return;
    }
    if (client.provisioningStatus === 'disabled') {
      res.status(409).json({ error: 'הלקוחה מושבתת. יש להשתמש בפעולת הפעלה מחדש.' });
      return;
    }
    if (!client.managementUrl) {
      res.json(exposeOwnerClient(client));
      return;
    }
    try {
      const healthUrl = new URL('/health', client.managementUrl).toString();
      const response = await fetch(healthUrl, { signal: AbortSignal.timeout(8_000) });
      const health = await response.json().catch(() => null) as { clientConfigured?: boolean } | null;
      if (response.ok && health?.clientConfigured === true) {
        const updated = ownerStorage.updateClient(client.id, { provisioningStatus: 'ready' });
        // Now live for routing - drop any stale cached route list.
        routesCache.invalidate(client.id);
        res.json(updated ? exposeOwnerClient(updated) : null);
        return;
      }
    } catch {
      // A deployment may still be building; retain the current state.
    }
    res.json(exposeOwnerClient(client));
  });

  app.post('/owner/api/clients/:id/provision', async (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) {
      res.status(404).json({ error: 'לקוחה לא נמצאה' });
      return;
    }
    if (client.provisioningStatus === 'disabled') {
      res.status(409).json({ error: 'הלקוחה מושבתת. יש להפעיל אותה מחדש לפני פריסה.' });
      return;
    }
    try {
      res.json(exposeOwnerClient(await provisionClient(client.id)));
    } catch (err: any) {
      res.status(502).json({
        error: err?.message ?? String(err),
        client: ownerStorage.getClient(client.id) ? exposeOwnerClient(ownerStorage.getClient(client.id)!) : null,
      });
    }
  });

  app.get('/owner/api/clients/:id/summary', async (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) {
      res.status(404).json({ error: 'Client not found' });
      return;
    }
    if (client.provisioningStatus === 'disabled') {
      res.json({
        reachable: false,
        error: 'הלקוחה מושבתת במערכת המרכזית. הנתונים והשירות לא נמחקו.',
        campaignCount: 0,
        activeCampaigns: 0,
        endedCampaigns: 0,
        savedContacts: 0,
        pendingContacts: 0,
        failedContacts: 0,
        whatsappReady: false,
        whatsappShouldRun: false,
        googleConnected: false,
        campaigns: [],
      } satisfies OwnerClientSummary);
      return;
    }
    try {
      res.json(await fetchClientSummary(client));
    } catch (err: any) {
      res.json({
        reachable: false,
        error: err?.message ?? String(err),
        activeCampaigns: 0,
        endedCampaigns: 0,
        savedContacts: 0,
        pendingContacts: 0,
        failedContacts: 0,
        whatsappReady: false,
        googleConnected: false,
        campaigns: [],
      });
    }
  });

  app.get('/owner/api/clients/:id/files', async (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) { res.status(404).json({ error: 'Client not found' }); return; }
    const result = await fetchClientAsOwner(client, '/owner-api/files');
    res.status(result.status).json(result.body);
  });

  app.delete('/owner/api/clients/:id/files/:fileId', async (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) { res.status(404).json({ error: 'Client not found' }); return; }
    const result = await fetchClientAsOwner(client, `/owner-api/files/${encodeURIComponent(String(req.params.fileId))}`, {
      method: 'DELETE',
    });
    res.status(result.status).json(result.body);
  });

  app.get('/owner/api/clients/:id/campaigns', async (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) { res.status(404).json({ error: 'Client not found' }); return; }
    const result = await fetchClientAsOwner<any[]>(client, '/owner-api/campaigns');
    res.status(result.status).json(result.body);
  });

  app.post('/owner/api/clients/:id/campaigns', async (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) { res.status(404).json({ error: 'Client not found' }); return; }
    const result = await fetchClientAsOwner(client, '/owner-api/campaigns', {
      method: 'POST',
      body: JSON.stringify(req.body ?? {}),
    });
    res.status(result.status).json(result.body);
  });

  app.patch('/owner/api/clients/:id/campaigns/:campaignId/toggle', async (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) { res.status(404).json({ error: 'Client not found' }); return; }
    const result = await fetchClientAsOwner(client, `/owner-api/campaigns/${encodeURIComponent(String(req.params.campaignId))}/toggle`, {
      method: 'PATCH',
    });
    res.status(result.status).json(result.body);
  });

  app.delete('/owner/api/clients/:id/campaigns/:campaignId', async (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) { res.status(404).json({ error: 'Client not found' }); return; }
    const result = await fetchClientAsOwner(client, `/owner-api/campaigns/${encodeURIComponent(String(req.params.campaignId))}`, {
      method: 'DELETE',
    });
    res.status(result.status).json(result.body);
  });

  app.delete('/owner/api/clients/:id', async (req, res) => {
    const client = ownerStorage.getClient(req.params.id);
    if (!client) {
      res.status(404).json({ error: 'Client not found' });
      return;
    }

    const warnings: string[] = [];
    let deletedResources: string[] = [];
    if (client.dokployApplicationId || client.dokployMountId || client.dokployDomainId) {
      try {
        const result = await dokployProvisioner.deleteClientResources(client);
        deletedResources = result.deleted;
        warnings.push(...result.warnings);
      } catch (err: any) {
        res.status(502).json({ error: err?.message ?? String(err) });
        return;
      }
    }

    const removed = ownerStorage.deleteClient(client.id);
    // Nothing must keep routing to a client that no longer exists.
    routesCache.invalidate(client.id);
    res.json({ ok: removed, deletedResources, warnings });
  });

  app.use('/owner', access.requireOwner, express.static(ownerPublicDir));
  app.use('/api', access.requireClient);

  const requireWritableClient = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const capabilities = getClientCapabilities(storage);
    if (capabilities.readonlyDashboard) {
      res.status(403).json({ error: 'המסלול הנוכחי מאפשר צפייה בלבד. שינוי קמפיינים מתבצע דרך מנהל המערכת.' });
      return;
    }
    if (capabilities.serviceExpired) {
      res.status(403).json({ error: 'תקופת הפעילות הסתיימה. ניתן לצפות בנתונים, אך לא לבצע שינויים.' });
      return;
    }
    next();
  };

  const requireOwnerApiToken = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!ownerTokenMatches(req.get('x-owner-token'))) {
      res.status(401).json({ error: 'Owner token is invalid' });
      return;
    }
    next();
  };

  app.post('/internal/meta/whatsapp', requireOwnerApiToken, async (req, res) => {
    if (config.WHATSAPP_PROVIDER !== 'META_CLOUD_API') {
      res.status(409).json({ error: 'Meta Cloud API provider is not enabled for this client' });
      return;
    }
    const statusPayloads = splitMetaWebhookStatuses(req.body);
    const messagePayloads = splitMetaWebhookMessages(req.body);
    if (!statusPayloads.length && !messagePayloads.length) {
      res.json({ ok: true, ignored: true });
      return;
    }
    try {
      let statusChanged = false;
      for (const statusPayload of statusPayloads) if (handleMetaStatusesForStorage(statusPayload)) statusChanged = true;
      // A status is acknowledged only once it is durable; otherwise the gateway keeps retrying it.
      //
      // Flushing only when THIS request changed something was not enough, and batching made it
      // matter: a first attempt could apply a status to memory, fail to flush, and answer 503; the
      // gateway's retry then saw the same status as a duplicate (no new change), so nothing was
      // flushed and it answered 200 while the first attempt's write was still only in memory. So
      // flush whenever the backend is holding anything, not only when this request is the cause.
      if (statusChanged || storage.getStorageHealth().pendingWrites > 0) await storage.flush();
      if (messagePayloads.length) {
        await inboxReady;
        // A fresh trigger must be able to reach its own unblock handler even while its sender is durably parked
        // behind an unresolved ambiguous-review item (stage-e-fix-followup-review-2026-09-22, P1): the parking in
        // recomputeHead() excludes EVERY outstanding item for that sender, including the trigger itself, so nothing
        // would ever get claimed to run supersedeInboxAmbiguousHoldForFreshTrigger() and release it. Detect the
        // trigger here, before it is enqueued, and release the block first so it lands as a normal, claimable head.
        const triggerSenders = new Set<string>();
        for (const item of messagePayloads) {
          const message = item.payload?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
          const from = String(message?.from || '').trim();
          if (from && detectTrigger(getMetaInboundBody(message), storage.getActiveCampaigns()).matched) triggerSenders.add(from);
        }
        for (const phone of triggerSenders) {
          await metaClientInbox.supersedeAmbiguousForPhone(phone).catch((err) => console.error('[INBOX_PRE_ENQUEUE_SUPERSEDE_FAILED]', phone, err));
        }
        await metaClientInbox.enqueueMany(messagePayloads.map((item) => ({ id: item.id, payload: item.payload })));   // 2xx only after commit
      }
      res.status(messagePayloads.length ? 202 : 200).json({
        ok: true,
        queued: messagePayloads.length,
        statuses: statusPayloads.length,
      });
      if (messagePayloads.length) void processMetaClientInbox();
    } catch (err) {
      console.error('[META_CLIENT_INBOX_PERSIST_FAILED]', messagePayloads.map((item) => item.id).join(','), err);
      notifySystemAlert({
        key: 'meta-client-inbox-persist-failed',
        severity: 'critical',
        title: 'Meta client could not persist inbound messages',
        message: 'A Meta client received forwarded inbound webhook messages but could not queue them durably.',
        details: {
          messageIds: messagePayloads.map((item) => item.id).join(','),
          error: err instanceof Error ? err.message : String(err),
          provider: config.WHATSAPP_PROVIDER,
          clientName: config.CLIENT_NAME || undefined,
        },
      });
      res.status(503).json({ error: 'Meta message could not be queued' });
    }
  });

  app.post('/internal/twilio/whatsapp', requireOwnerApiToken, async (req, res) => {
    if (config.WHATSAPP_PROVIDER !== 'TWILIO_API') {
      res.status(409).json({ error: 'Twilio provider is not enabled for this client' });
      return;
    }
    const meta = twilioInboundMeta(req.body);
    if (rememberTwilioMessage(meta.id)) {
      recordTwilioEvent({
        direction: 'inbound',
        status: 'ignored',
        from: meta.from,
        to: meta.to,
        body: meta.body,
        messageSid: meta.id,
        details: 'Duplicate internal Twilio message ignored',
      });
      res.json({ ok: true, duplicate: true });
      return;
    }
    res.json({ ok: true });
    void handleTwilioInboundForStorage(req.body).catch((err) => {
      console.error('Internal Twilio dispatch failed:', err);
      recordTwilioEvent({
        direction: 'inbound',
        status: 'failed',
        from: meta.from,
        to: meta.to,
        body: meta.body,
        messageSid: meta.id,
        details: err instanceof Error ? err.message : String(err),
      });
    });
  });

  app.use('/owner-api', requireOwnerApiToken);

  app.patch('/owner-api/settings/campaign-limit', (req, res) => {
    const maxCampaigns = normalizeCampaignLimit(req.body?.maxCampaigns);
    if (maxCampaigns === null) {
      res.status(400).json({ error: 'Campaign limit must be an integer between 1 and 50.' });
      return;
    }
    storage.updateAdminSettings({ maxCampaignsOverride: maxCampaigns });
    res.json({ ok: true, maxCampaigns });
  });

  app.get('/owner-api/files', (_req, res) => {
    res.json(storage.getUploadedFiles());
  });

  app.delete('/owner-api/files/:id', (req, res) => {
    const file = storage.deleteUploadedFile(String(req.params.id));
    if (!file) {
      res.status(404).json({ error: 'File not found' });
      return;
    }
    deleteUploadedFileFromDisk(file.filename);
    res.json({ ok: true, file });
  });

  app.get('/owner-api/campaigns', (_req, res) => {
    res.json(storage.getCampaigns().map((campaign) => ({
      ...campaign,
      conversation: storage.getCampaignConversationSettings(campaign),
    })));
  });

  // Message counts per campaign for the cost report (src/messageUsage.ts). Counts only - prices live on the admin.
  app.get('/owner-api/message-usage', (req, res) => {
    const range = parseUsageRange(req.query.from, req.query.to);
    if ('error' in range) {
      res.status(400).json({ error: range.error });
      return;
    }
    res.json({
      provider: config.WHATSAPP_PROVIDER,
      usage: computeMessageUsage(storage.getOutboxRowsForUsage(), storage.getCampaigns(), { fromMs: range.fromMs ?? undefined, toMs: range.toMs ?? undefined }),
    });
  });

  app.get('/owner-api/meta-routes', (_req, res) => {
    res.json(buildMetaGatewayRoutes(storage));
  });

  app.post('/owner-api/meta-routing-snapshot', (req, res) => {
    const phone = normalizeGatewayPhone(String(req.body?.phone || ''));
    if (!phone) {
      res.status(400).json({ error: 'Phone is required' });
      return;
    }
    res.json({
      routes: buildMetaGatewayRoutes(storage),
      pendingRoute: localMetaPendingRoute(storage, phone),
    } satisfies MetaRoutingSnapshotResponse);
  });

  // What this client says about its signed-button setup (no secrets): the gateway's readiness check compares it with its own keys.
  app.get('/owner-api/button-v1/status', (_req, res) => {
    res.json({ ...buttonReadinessReport(), leaseValidUntil: buttonLeaseValidUntil() });
  });
  // The gateway vouches for the whole fleet for ttlMs (see src/buttonLease.ts). Without it this client sends ordinary buttons.
  app.post('/owner-api/button-v1/lease', (req, res) => {
    const validUntil = grantButtonLease(Number(req.body?.ttlMs));
    res.json({ granted: validUntil > 0, validUntil });
  });

  app.post('/owner-api/meta-pending-route', (req, res) => {
    const phone = normalizeGatewayPhone(String(req.body?.phone || ''));
    if (!phone) {
      res.status(400).json({ error: 'Phone is required' });
      return;
    }
    res.json({
      ...localMetaPendingRoute(storage, phone),
      activeWork: hasCampaignWork(phone),
      repeatWindowCampaignId: repeatableWindowCampaignId(storage, phone),
      resumable: hasResumableRun(storage, phone),
      capabilities: [...CLIENT_FLEET_CAPABILITIES],
    });
  });

  // Called by the gateway right before forwarding a freshly-matched trigger
  // to its owning client, for every OTHER client that reported a pending
  // conversation for the same phone. A new trigger means the sender has
  // moved on, so any older pending conversation here - even one still well
  // inside its own timeout - must stop being a candidate immediately.
  app.post('/owner-api/meta-clear-pending', async (req, res) => {
    const phone = normalizeGatewayPhone(String(req.body?.phone || ''));
    if (!phone) {
      res.status(400).json({ error: 'Phone is required' });
      return;
    }
    if (conversationState.isHeldForReview(phone)) {
      res.status(409).json({ error: 'Sender requires review before switching campaigns.' });
      return;
    }
    // Clear timers first, then interrupt sleeping flows and join provider calls
    // already in flight. A second clear removes state created while those calls
    // settled. Do not let the new client start before this boundary is durable.
    let removed = conversationState.removeByPhone(phone);
    try {
    await stopCampaignWork(phone, async () => {
      removed += conversationState.removeByPhone(phone);
      // Her runs here are replaced by the one that is starting elsewhere. Marked inside the same lock and saved by the flush below,
      // before `cancelled` is answered: a late tap on an old button of this client can then be refused.
      storage.supersedeRunsFromOutsideNow(String(phone).replace(/\D/g, ''), `to-${String(req.body?.toClientId ?? 'other').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'other'}`);
      storage.cancelOutboxForRecipient(phone);
      await metaClientInbox.cancelForPhone(phone);
      storage.cancelServiceBotFollowUps(phone);
      storage.clearServiceBotSessionForPhone(phone);
      await storage.flush();
    });
    } catch (err) {
      // The boundary is not durable: never answer `cancelled`. The gateway keeps the trigger back and retries.
      console.error('[META_CLEAR_PENDING_FAILED]', phone, err);
      res.status(500).json({ error: 'Could not make the cancellation durable', cancelled: false });
      return;
    }
    res.json({ removed, cancelled: true });
  });

  app.post('/owner-api/campaigns', async (req, res) => {
    const { name, triggerType, triggerPhrase, basePhrase, referrerName, startAt, endAt, conversation, twilio } =
      req.body as Partial<Campaign>;
    const contactNameSuffix = req.body?.contactNameSuffix;
    const capabilities = getClientCapabilities(storage);
    const explicitNoEnd = req.body?.endAt === null;
    const resolvedEndAt = explicitNoEnd
      ? undefined
      : (typeof endAt === 'string' && endAt.trim()
        ? endAt.trim()
        : (config.WHATSAPP_PROVIDER === 'META_CLOUD_API' ? defaultMetaCampaignEndAt(typeof startAt === 'string' ? startAt : undefined) : undefined));

    if (!name?.trim()) { res.status(400).json({ error: 'שם הקמפיין חסר' }); return; }
    if (rejectOversizedButtonIds(conversation, res)) return;
    if (storage.getCampaigns().length >= capabilities.maxCampaigns) {
      res.status(403).json({ error: `המסלול מאפשר עד ${capabilities.maxCampaigns} קמפיינים.` });
      return;
    }
    if (triggerType !== 1 && triggerType !== 2) { res.status(400).json({ error: 'סוג טריגר לא תקין' }); return; }
    if (startAt && resolvedEndAt && new Date(startAt).getTime() >= new Date(resolvedEndAt).getTime()) {
      res.status(400).json({ error: 'שעת הסיום חייבת להיות אחרי שעת ההתחלה' });
      return;
    }
    if (capabilities.serviceExpiresAt) {
      const expiry = new Date(capabilities.serviceExpiresAt).getTime();
      const campaignEnd = resolvedEndAt ? new Date(resolvedEndAt).getTime() : expiry;
      if (!Number.isNaN(expiry) && campaignEnd > expiry) {
        res.status(400).json({ error: 'זמן סיום הקמפיין חייב להיות בתוך תקופת הפעילות של הלקוח.' });
        return;
      }
    }

    let phrase: string;
    let suffix: string;
    let basePhraseVal: string | undefined;
    let refName: string | undefined;
    if (triggerType === 1) {
      if (!triggerPhrase?.trim()) { res.status(400).json({ error: 'משפט הטריגר חסר' }); return; }
      phrase = triggerPhrase.trim();
      suffix = campaignContactSuffix(contactNameSuffix, storage.getAdminSettings().botSuffix);
    } else {
      if (!basePhrase?.trim()) { res.status(400).json({ error: 'משפט הטריגר חסר' }); return; }
      if (!referrerName?.trim()) { res.status(400).json({ error: 'שם הממליץ חובה לטיפוס 2' }); return; }
      basePhraseVal = basePhrase.trim();
      refName = referrerName.trim();
      phrase = `${basePhraseVal} ${storage.getAdminSettings().referralPrefix}${refName}`;
      suffix = ` - (${refName})`;
    }

    const triggerAvailability = await verifyMetaTriggerBeforeActivation(phrase);
    if (!triggerAvailability.ok) {
      res.status(triggerAvailability.status).json({ error: triggerAvailability.error, code: triggerAvailability.code });
      return;
    }

    const cycleError = autoAdvanceCycleError(conversationSettings(conversation, storage.getAdminSettings()));
    if (cycleError) { res.status(400).json({ error: cycleError }); return; }
    const campaign = storage.addCampaign({
      name: name.trim(),
      triggerType,
      triggerPhrase: phrase,
      basePhrase: basePhraseVal,
      referrerName: refName,
      suffix,
      active: true,
      startAt: typeof startAt === 'string' && startAt ? startAt : undefined,
      endAt: resolvedEndAt,
      conversation: conversationSettings(conversation, storage.getAdminSettings()),
      twilio: campaignTwilioSettings(twilio),
    });
    res.status(201).json(withMetaTriggerWarning(campaign, triggerAvailability));
  });

  app.patch('/owner-api/campaigns/:id/toggle', async (req, res) => {
    const current = storage.getCampaigns().find((campaign) => campaign.id === String(req.params.id));
    if (!current) {
      res.status(404).json({ error: 'קמפיין לא נמצא' });
      return;
    }
    let triggerAvailability: MetaTriggerVerification = { ok: true, status: 200 };
    if (!current.active && campaignWouldReserveTrigger(true, current.endAt)) {
      triggerAvailability = await verifyMetaTriggerBeforeActivation(current.triggerPhrase, current.id);
      if (!triggerAvailability.ok) {
        res.status(triggerAvailability.status).json({ error: triggerAvailability.error, code: triggerAvailability.code });
        return;
      }
    }
    const updated = storage.toggleCampaign(String(req.params.id));
    if (!updated) {
      res.status(404).json({ error: 'קמפיין לא נמצא' });
      return;
    }
    res.json(withMetaTriggerWarning(updated, triggerAvailability));
  });

  app.delete('/owner-api/campaigns/:id', (req, res) => {
    res.json({ ok: storage.deleteCampaign(String(req.params.id)) });
  });

  // ── QR code status ────────────────────────────────────────────────────────

  app.get('/api/qr', (_req, res) => {
    const profile = storage.getClientProfile();
    if (config.WHATSAPP_PROVIDER === 'META_CLOUD_API' || config.WHATSAPP_PROVIDER === 'TWILIO_API') {
      res.json({
        qr: null,
        pairingCode: null,
        pairingError: null,
        ...getWhatsAppHealth(profile.whatsappPhone),
        shouldRun: storage.hasCampaignsNeedingBot(),
      });
      return;
    }
    res.json({
      qr: botState.qrDataUrl,
      authenticated: botState.authenticated,
      ready: botState.ready,
      pairingCode: botState.pairingCode,
      pairingError: botState.pairingError,
      connectedPhone: botState.connectedPhone ?? profile.whatsappPhone,
      lifecycle: botState.lifecycle,
      listeningReason: botState.listeningReason,
      requestedProvider: botState.requestedProvider,
      actualProvider: botState.actualProvider,
      providerFallbackReason: botState.providerFallbackReason,
      shouldRun: storage.hasCampaignsNeedingBot(),
    });
  });

  // ── Pairing code ──────────────────────────────────────────────────────────

  app.post('/api/pair', async (req, res) => {
    if (config.WHATSAPP_PROVIDER === 'META_CLOUD_API' || config.WHATSAPP_PROVIDER === 'TWILIO_API') {
      res.status(409).json({ error: 'קוד התחברות זמין רק בחיבור WhatsApp Web/Baileys, לא בחיבור API רשמי.' });
      return;
    }

    let phone = String(req.body.phone ?? '').replace(/\D/g, '');
    if (phone.startsWith('0')) phone = '972' + phone.slice(1);
    if (!phone) { res.status(400).json({ error: 'מספר טלפון חסר' }); return; }
    const blockedUntil = botState.pairingCodeBlockedUntil ?? getPairingCodeBlockedUntil();
    if (blockedUntil && blockedUntil > Date.now()) {
      botState.pairingCodeBlockedUntil = blockedUntil;
      const message = pairingCodeRateLimitMessage(blockedUntil);
      botState.pairingError = message;
      res.status(429).json({ error: message });
      return;
    }

    try {
      // Reset and start in a single lifecycle transition. This prevents the
      // keep-connected scheduler from starting a second Baileys socket between
      // the session cleanup and the manual pairing-code startup.
      await resetAndStartWhatsAppBot(storage, 'pairing code request', phone);
    } catch (err: any) {
      botState.intentionalRestart = false;
      botState.pairingError = err?.message ?? 'שגיאה בהפעלת הבוט';
      res.status(500).json({ error: err?.message ?? 'שגיאה בהפעלת הבוט' });
      return;
    }

    res.json({ waiting: true });
  });

  app.post('/api/whatsapp/start', async (_req, res) => {
    try {
      await startWhatsAppBot(storage, 'manual dashboard start');
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err?.message ?? 'שגיאה בהפעלת הבוט' });
    }
  });

  app.post('/api/whatsapp/stop', async (_req, res) => {
    try {
      await stopWhatsAppBot('manual dashboard stop');
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err?.message ?? 'שגיאה בכיבוי הבוט' });
    }
  });

  app.post('/api/whatsapp/reset-session', async (_req, res) => {
    try {
      await resetAndStartWhatsAppBot(storage, 'manual dashboard QR reset');
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err?.message ?? 'שגיאה באיפוס חיבור WhatsApp' });
    }
  });

  // ── WhatsApp logout ──────────────────────────────────────────────────────

  app.post('/api/whatsapp/logout', async (_req, res) => {
    if (!botState.client) { res.status(503).json({ error: 'הבוט לא מוכן' }); return; }
    try {
      await botState.client.logout();
      botState.authenticated = false;
      botState.ready = false;
      botState.qrDataUrl = null;
      console.log('🔓 WhatsApp logged out – session cleared.');
      res.json({ ok: true });
    } catch (err: any) {
      console.error('❌ logout error:', err);
      res.status(500).json({ error: err?.message ?? 'שגיאה בניתוק' });
    }
  });

  // ── Google Contacts OAuth ─────────────────────────────────────────────────

  app.get('/api/google/status', (_req, res) => {
    res.json({ connected: isGoogleConnected() });
  });

  app.delete('/api/google/disconnect', (_req, res) => {
    disconnectGoogle();
    res.json({ ok: true });
  });

  app.get('/api/google/auth-url', (req, res) => {
    try {
      const baseUrl = `${req.protocol}://${req.get('host')}`;
      res.json({ url: getGoogleAuthUrl(baseUrl) });
    } catch (err: any) {
      res.status(500).json({ error: err?.message ?? 'שגיאה' });
    }
  });

  const completeGoogleCallback = async (req: express.Request, res: express.Response) => {
    const code  = String(req.query.code  ?? '');
    const error = String(req.query.error ?? '');
    if (error || !code) {
      res.send('<h2>שגיאה בהתחברות. סגור חלון זה ונסה שוב.</h2>');
      return;
    }
    try {
      const baseUrl = `${req.protocol}://${req.get('host')}`;
      await handleGoogleCallback(code, baseUrl);
      res.send(`
        <html><head><meta charset="UTF-8"></head><body style="font-family:sans-serif;text-align:center;padding:60px">
          <h2>✅ Google Contacts מחובר בהצלחה!</h2>
          <p>ניתן לסגור חלון זה.</p>
          <script>setTimeout(() => window.close(), 2000);</script>
        </body></html>
      `);
    } catch (err: any) {
      res.send(`<h2>שגיאה: ${err?.message}</h2>`);
    }
  };

  app.get('/oauth2callback', (req, res, next) => {
    const state = String(req.query.state ?? '');
    if (!state) {
      access.requireClient(req, res, () => { void completeGoogleCallback(req, res); });
      return;
    }
    try {
      const code = String(req.query.code ?? '');
      const error = String(req.query.error ?? '');
      res.redirect(getGoogleRelayReturnUrl(state, code, error));
    } catch (err: any) {
      res.status(400).send(`<h2>Google connection failed: ${err?.message ?? 'Invalid request'}</h2>`);
    }
  });

  app.get('/google-oauth-return', access.requireClient, completeGoogleCallback);

  // ── Public config (phone number for wa.me links) ─────────────────────────

  // Public short campaign links. Opens WhatsApp with the campaign trigger phrase.
  app.get('/c/:campaignId', (req, res) => {
    const campaignId = String(req.params.campaignId ?? '').trim();
    const campaign = storage.getCampaigns().find((item) => item.id === campaignId);
    if (!campaign) {
      res.status(404).send('Campaign not found');
      return;
    }
    const phone = getCampaignSharePhone(storage);
    if (!phone) {
      res.status(409).send('WhatsApp phone is not configured');
      return;
    }
    res.redirect(302, 'https://wa.me/' + phone + '?text=' + encodeURIComponent(campaign.triggerPhrase));
  });

  app.get('/api/config', (_req, res) => {
    const profile = storage.getClientProfile();
    if (config.WHATSAPP_PROVIDER === 'TWILIO_API') {
      const twilioPhone = normalizeSharePhone(config.TWILIO_FROM);
      const fallbackPhone = normalizeSharePhone(profile.whatsappPhone || config.MY_CONTACT.phone);
      const phone = getCampaignSharePhone(storage);
      res.json({
        clientName: config.CLIENT_NAME || undefined,
        clientDirectoryUrl: config.CLIENT_DIRECTORY_URL || undefined,
        phone,
        phoneSource: twilioPhone ? 'twilio' : (fallbackPhone ? 'profile' : 'missing'),
        missingPhoneReason: phone ? undefined : 'לא הוגדר מספר לקמפיין הפרסומי.',
      });
      return;
    }
    const connectedPhone = normalizeSharePhone(botState.connectedPhone);
    const savedPhone = normalizeSharePhone(profile.whatsappPhone);
    const fallbackPhone = normalizeSharePhone(config.MY_CONTACT.phone);
    const phone = getCampaignSharePhone(storage);
    res.json({
      clientName: config.CLIENT_NAME || undefined,
      clientDirectoryUrl: config.CLIENT_DIRECTORY_URL || undefined,
      phone,
      phoneSource: connectedPhone ? 'connected' : (savedPhone ? 'profile' : (fallbackPhone ? 'environment' : 'missing')),
      missingPhoneReason: phone ? undefined : 'אין עדיין מספר WhatsApp מחובר ללקוחה.',
    });
  });

  app.get('/api/capabilities', (_req, res) => {
    res.json(getClientCapabilities(storage));
  });

  app.get('/api/twilio/status', (_req, res) => {
    res.json({
      enabled: config.WHATSAPP_PROVIDER === 'TWILIO_API',
      configured: twilioConfigured(),
      from: config.TWILIO_FROM,
      messagingServiceSid: config.TWILIO_MESSAGING_SERVICE_SID,
      webhookSignatureRequired: config.TWILIO_REQUIRE_SIGNATURE,
      quickReplyContentSidConfigured: Boolean(config.TWILIO_QUICK_REPLY_CONTENT_SID),
      listPickerContentSidConfigured: Boolean(config.TWILIO_LIST_PICKER_CONTENT_SID),
      mediaBaseUrlConfigured: Boolean(config.TWILIO_MEDIA_BASE_URL),
      recentEvents: getTwilioEvents(10),
    });
  });

  app.get('/api/twilio/logs', (req, res) => {
    res.json({ items: getTwilioEvents(Number(req.query.limit) || 50) });
  });

  app.get('/api/twilio/onboarding', (_req, res) => {
    res.json(storage.getTwilioOnboarding());
  });

  app.put('/api/twilio/onboarding', requireWritableClient, (req, res) => {
    const allowed = ['businessName', 'brandName', 'businessWebsite', 'businessCategory', 'businessDescription', 'supportEmail', 'supportPhone', 'country', 'optInDescription', 'firstCampaignUseCase', 'notes'];
    const patch: Record<string, string> = {};
    for (const key of allowed) {
      if (typeof req.body?.[key] === 'string') patch[key] = req.body[key].trim();
    }
    res.json(storage.updateTwilioOnboarding(patch));
  });

  app.get('/api/twilio/templates', (_req, res) => {
    res.json(storage.getTwilioTemplates());
  });

  app.post('/api/twilio/templates', requireWritableClient, (req, res) => {
    const input = cleanTwilioTemplateInput(req.body);
    if (!input.friendlyName) { res.status(400).json({ error: 'friendlyName is required' }); return; }
    if (!input.templateName) { res.status(400).json({ error: 'templateName must contain lowercase letters, numbers or underscores' }); return; }
    if (!input.body) { res.status(400).json({ error: 'Template body is required' }); return; }
    res.status(201).json(storage.addTwilioTemplate(input));
  });

  app.put('/api/twilio/templates/:id', requireWritableClient, (req, res) => {
    const current = storage.getTwilioTemplate(String(req.params.id));
    if (!current) { res.status(404).json({ error: 'Template not found' }); return; }
    if (current.contentSid) {
      res.status(409).json({ error: 'Template was already created in Twilio and cannot be edited here. Duplicate it as a new draft.' });
      return;
    }
    const input = cleanTwilioTemplateInput(req.body);
    if (!input.friendlyName || !input.templateName || !input.body) {
      res.status(400).json({ error: 'friendlyName, templateName and body are required' });
      return;
    }
    res.json(storage.updateTwilioTemplate(current.id, input));
  });

  app.post('/api/twilio/templates/:id/create-content', requireWritableClient, async (req, res) => {
    const template = storage.getTwilioTemplate(String(req.params.id));
    if (!template) { res.status(404).json({ error: 'Template not found' }); return; }
    if (template.contentSid) { res.json(template); return; }
    try {
      const created = await twilioContentRequest('/Content', {
        method: 'POST',
        body: JSON.stringify({
          friendly_name: template.friendlyName,
          language: template.language,
          variables: template.variables,
          types: { 'twilio/text': { body: template.body } },
        }),
      });
      res.json(storage.updateTwilioTemplate(template.id, { contentSid: created.sid, status: 'created', lastError: undefined }));
    } catch (err: any) {
      const updated = storage.updateTwilioTemplate(template.id, { status: 'failed', lastError: err?.message ?? String(err) });
      res.status(502).json({ error: err?.message ?? String(err), template: updated });
    }
  });

  app.post('/api/twilio/templates/:id/submit-approval', requireWritableClient, async (req, res) => {
    let template = storage.getTwilioTemplate(String(req.params.id));
    if (!template) { res.status(404).json({ error: 'Template not found' }); return; }
    try {
      if (!template.contentSid) {
        const created = await twilioContentRequest('/Content', {
          method: 'POST',
          body: JSON.stringify({
            friendly_name: template.friendlyName,
            language: template.language,
            variables: template.variables,
            types: { 'twilio/text': { body: template.body } },
          }),
        });
        template = storage.updateTwilioTemplate(template.id, { contentSid: created.sid, status: 'created', lastError: undefined })!;
      }
      const approval = await twilioContentRequest(`/Content/${encodeURIComponent(template.contentSid!)}/ApprovalRequests/whatsapp`, {
        method: 'POST',
        body: JSON.stringify({ name: template.templateName, category: template.category }),
      });
      const status = String(approval.status ?? 'submitted').toLowerCase() as TwilioTemplateDraft['status'];
      res.json(storage.updateTwilioTemplate(template.id, {
        status: ['received', 'pending', 'approved', 'rejected', 'paused', 'disabled'].includes(status) ? status : 'submitted',
        approvalStatus: String(approval.status ?? ''),
        rejectionReason: String(approval.rejection_reason ?? ''),
        lastError: undefined,
      }));
    } catch (err: any) {
      const updated = storage.updateTwilioTemplate(template.id, { status: 'failed', lastError: err?.message ?? String(err) });
      res.status(502).json({ error: err?.message ?? String(err), template: updated });
    }
  });

  app.post('/api/twilio/templates/:id/sync-approval', requireWritableClient, async (req, res) => {
    const template = storage.getTwilioTemplate(String(req.params.id));
    if (!template) { res.status(404).json({ error: 'Template not found' }); return; }
    if (!template.contentSid) { res.status(409).json({ error: 'Template was not created in Twilio yet' }); return; }
    try {
      const approval = await twilioContentRequest(`/Content/${encodeURIComponent(template.contentSid)}/ApprovalRequests`, { method: 'GET' });
      const whatsapp = approval.whatsapp ?? {};
      const status = String(whatsapp.status ?? template.status).toLowerCase() as TwilioTemplateDraft['status'];
      res.json(storage.updateTwilioTemplate(template.id, {
        status: ['received', 'pending', 'approved', 'rejected', 'paused', 'disabled'].includes(status) ? status : template.status,
        approvalStatus: String(whatsapp.status ?? ''),
        rejectionReason: String(whatsapp.rejection_reason ?? ''),
        lastError: undefined,
      }));
    } catch (err: any) {
      const updated = storage.updateTwilioTemplate(template.id, { status: 'failed', lastError: err?.message ?? String(err) });
      res.status(502).json({ error: err?.message ?? String(err), template: updated });
    }
  });

  // ── Settings ──────────────────────────────────────────────────────────────

  app.get('/api/service-bot', (_req, res) => {
    res.json({
      featureEnabled: config.CLIENT_SERVICE_BOT_ENABLED,
      serviceBot: storage.getServiceBot(),
      serviceBots: storage.getServiceBots(),
    });
  });

  app.get('/api/service-bots', (_req, res) => {
    res.json({ featureEnabled: config.CLIENT_SERVICE_BOT_ENABLED, serviceBots: storage.getServiceBots() });
  });

  app.post('/api/service-bot/validate', (req, res) => {
    const result = validateServiceBotConfig(req.body);
    res.status(result.ok ? 200 : 400).json(result);
  });

  const saveServiceBotCandidate = async (candidate: ServiceBotConfig, botId?: string) => {
    const validation = validateServiceBotConfig(candidate);
    if (!validation.ok) return { ok: false as const, status: 400, body: validation };
    const routeId = botId ? serviceBotMetaRouteId(botId) : undefined;
    const verification = await verifyMetaTriggerBeforeActivation(candidate.triggerText, routeId, 'service_bot', candidate.enabled);
    if (!verification.ok) return { ok: false as const, status: verification.status, body: { error: verification.error, code: verification.code } };
    const serviceBot = botId ? storage.updateServiceBot({ ...candidate, id: botId }, botId) : storage.createServiceBot(candidate);
    return { ok: true as const, status: botId ? 200 : 201, body: withMetaTriggerWarning({ ok: true, featureEnabled: config.CLIENT_SERVICE_BOT_ENABLED, serviceBot, serviceBots: storage.getServiceBots() }, verification) };
  };

  app.post('/api/service-bots', requireWritableClient, async (req, res) => {
    const result = await saveServiceBotCandidate(req.body as ServiceBotConfig);
    res.status(result.status).json(result.body);
  });

  app.put('/api/service-bots/:id', requireWritableClient, async (req, res) => {
    const botId = String(req.params.id);
    if (!storage.getServiceBots().some((bot) => bot.id === botId)) { res.status(404).json({ error: 'בוט השירות לא נמצא.' }); return; }
    const result = await saveServiceBotCandidate(req.body as ServiceBotConfig, botId);
    res.status(result.status).json(result.body);
  });

  app.post('/api/service-bots/:id/duplicate', requireWritableClient, (req, res) => {
    const serviceBot = storage.duplicateServiceBot(String(req.params.id));
    if (!serviceBot) { res.status(404).json({ error: 'בוט השירות לא נמצא.' }); return; }
    res.status(201).json({ ok: true, serviceBot, serviceBots: storage.getServiceBots() });
  });

  app.delete('/api/service-bots/:id', requireWritableClient, (req, res) => {
    const deleted = storage.deleteServiceBot(String(req.params.id));
    res.status(deleted ? 200 : 404).json(deleted ? { ok: true, serviceBots: storage.getServiceBots() } : { error: 'בוט השירות לא נמצא.' });
  });

  app.put('/api/service-bot', requireWritableClient, async (req, res) => {
    const candidate = req.body as ServiceBotConfig;
    const validation = validateServiceBotConfig(candidate);
    if (!validation.ok) {
      res.status(400).json(validation);
      return;
    }
    const existing = storage.getServiceBots()[0];
    const result = await saveServiceBotCandidate(candidate, existing?.id);
    res.status(result.status).json(result.body);
  });

  app.get('/api/service-bot/records', (req, res) => {
    res.json({ records: storage.getServiceBotRecords(100, String(req.query.botId || '').trim() || undefined) });
  });

  app.delete('/api/service-bot/sessions', requireWritableClient, (req, res) => {
    const deleted = storage.clearServiceBotSessions(String(req.query.botId || '').trim() || undefined);
    res.json({ ok: true, deleted });
  });

  app.get('/api/settings', (_req, res) => {
    res.json(storage.getAdminSettings());
  });

  app.post('/api/settings', requireWritableClient, (req, res) => {
    const body = req.body as Partial<AdminSettings>;
    const patch: Partial<AdminSettings> = {};

    if (typeof body.askNameEnabled === 'boolean')
      patch.askNameEnabled = body.askNameEnabled;
    if (typeof body.nameTimeoutMinutes === 'number' && body.nameTimeoutMinutes > 0)
      patch.nameTimeoutMinutes = body.nameTimeoutMinutes;
    if (body.contactsProvider === 'google' || body.contactsProvider === 'manual')
      patch.contactsProvider = body.contactsProvider;
    if (typeof body.readReceiptsEnabled === 'boolean')
      patch.readReceiptsEnabled = config.WHATSAPP_PROVIDER === 'TWILIO_API' ? false : body.readReceiptsEnabled;
    if (typeof body.askNameText === 'string')    patch.askNameText    = body.askNameText;
    if (typeof body.replyText === 'string')      patch.replyText      = body.replyText;
    if (Array.isArray(body.followupMessages))
      patch.followupMessages = body.followupMessages.filter((message): message is string => typeof message === 'string');
    if (typeof body.referralPrefix === 'string') patch.referralPrefix = body.referralPrefix;
    if (typeof body.botSuffix === 'string')      patch.botSuffix      = body.botSuffix;

    const updated = storage.updateAdminSettings(patch);
    const retriedFailedContacts = patch.contactsProvider
      ? storage.retryFailedContactSaves(patch.contactsProvider)
      : 0;
    res.json({ ok: true, settings: updated, retriedFailedContacts });
  });

  // ── Contacts CSV export ───────────────────────────────────────────────────

  app.get('/api/contacts/export', (req, res) => {
    const contacts = storage.getAllContacts();
    const rows = ['שם,טלפון,תאריך', ...contacts.map(c =>
      `"${c.name.replace(/"/g, '""')}","${c.phone}","${c.savedAt.slice(0, 10)}"`,
    )];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="contacts.csv"');
    res.send('﻿' + rows.join('\n'));
  });

  app.get('/api/contacts/export.vcf', (_req, res) => {
    const vcard = buildContactsVCard(storage.getAllContacts());
    res.setHeader('Content-Type', 'text/vcard; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="contacts.vcf"');
    res.send(vcard);
  });

  // ── Campaigns ─────────────────────────────────────────────────────────────

  app.get('/api/contacts/queue', (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    res.json({
      stats: storage.getContactQueueStats(),
      items: storage.getContactQueue(limit),
    });
  });

  // ── needs_review (finding 01/R1/R2/R6: senders held after an unverifiable failure) ──

  // ── inbox review (stage E): items that need attention (held / failed / review) are visible and resolvable ──
  const inboxStoreFor = (role: unknown): InboxStore | null => (role === 'gateway' ? metaGatewayInbox : role === 'client' ? metaClientInbox : null);
  const listInboxReview = (allowedRoles: string[]) => async (req: express.Request, res: express.Response): Promise<void> => {
    const role = String(req.query.role || allowedRoles[0]);
    const store = allowedRoles.includes(role) ? inboxStoreFor(role) : null;
    if (!store) { res.status(400).json({ error: `role must be one of: ${allowedRoles.join(', ')}` }); return; }
    const wanted = String(req.query.status || 'held,failed,review').split(',').map((v) => v.trim()).filter((v) => v === 'held' || v === 'failed' || v === 'review') as Array<'held' | 'failed' | 'review'>;
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const after = req.query.afterUpdatedAt && req.query.afterId ? { updatedAt: String(req.query.afterUpdatedAt), id: String(req.query.afterId) } : undefined;
    try {
      await inboxReady;
      const items = await store.listReview({ statuses: wanted.length ? wanted : undefined, limit, after });
      res.json({
        role, backend: store.backend,
        items: items.map((i) => ({ ...i, lastError: i.lastError === null ? null : redactSecrets(i.lastError), bodyPreview: redactSecrets(i.bodyPreview) })),
        next: items.length === limit ? items[items.length - 1].cursor : null,
        note: store.backend === 'json' ? 'legacy JSON inbox: an item that needs review is recorded as failed with a [REVIEW:...] reason' : undefined,
      });
    } catch (err) {
      res.status(503).json({ error: redactSecrets(`inbox unavailable: ${err instanceof Error ? err.message : String(err)}`) });
    }
  };
  const resolveInboxReview = (allowedRoles: string[]) => async (req: express.Request, res: express.Response): Promise<void> => {
    const role = String(req.body?.role || allowedRoles[0]);
    const store = allowedRoles.includes(role) ? inboxStoreFor(role) : null;
    const phone = String(req.body?.phone || '').replace(/\D/g, '');
    const action = String(req.body?.action || '');
    const statuses = (Array.isArray(req.body?.statuses) ? req.body.statuses : ['held']).filter((v: unknown) => v === 'held' || v === 'failed' || v === 'review');
    if (!store || !phone || (action !== 'requeue' && action !== 'discard') || !statuses.length) {
      res.status(400).json({ error: 'role, phone, action ("requeue" | "discard") and statuses (held/failed/review) are required; there is no default action.' });
      return;
    }
    try {
      await inboxReady;
      const resolved = await store.resolveForPhone(phone, action, String(req.body?.actor || 'admin').slice(0, 60), { statuses, acknowledgeDuplicateRisk: req.body?.acknowledgeDuplicateRisk === true });
      if (resolved) void (role === 'gateway' ? processMetaGatewayInbox() : processMetaClientInbox());
      res.json({ ok: true, role, action, resolved, note: 'an interrupted (ambiguous) item is only replayed with acknowledgeDuplicateRisk=true' });
    } catch (err) {
      res.status(503).json({ error: redactSecrets(`inbox unavailable: ${err instanceof Error ? err.message : String(err)}`) });
    }
  };
  app.get('/owner/api/inbox/review', listInboxReview(['gateway', 'client']));
  app.post('/owner/api/inbox/review/resolve', resolveInboxReview(['gateway', 'client']));
  app.get('/api/inbox/review', listInboxReview(['client']));
  app.post('/api/inbox/review/resolve', requireWritableClient, resolveInboxReview(['client']));

  app.get('/api/needs-review', (_req, res) => {
    res.json({
      items: conversationState.listNeedsReview().map(({ jid, state }) => ({
        jid,
        senderPhone: state.senderPhone,
        campaignId: state.campaignId,
        campaignResultId: state.campaignResultId,
        messageId: state.messageId,
        source: state.source,
        // redactSecrets: finding 11 point 3 - reason is derived from a raw
        // Error.message upstream and must never leak a credential-shaped
        // substring over the admin API, even though messageFlow.ts already
        // redacts at the source - defense in depth for any older/other
        // caller of conversationState.set that predates that redaction.
        reason: redactSecrets(state.reason),
        heldSince: new Date(state.timestamp).toISOString(),
        heldMessageCount: state.heldMessages?.length ?? 0,
        heldMessages: (state.heldMessages ?? []).map((entry) => ({
          messageId: entry.messageId,
          source: entry.source,
          bodyPreview: redactSecrets(entry.bodyPreview),
          timestamp: new Date(entry.timestamp).toISOString(),
        })),
      })),
    });
  });

  // Explicit, authenticated, audited admin action - there is no automatic
  // "retry everything" (review doc, finding 01, point 5). Resolving simply
  // lifts the block; it does not resend anything and does not undo whatever
  // side effect may already have happened before the original failure.
  //
  // R2: this holds up its HTTP response until the removal is actually
  // committed (await storage.flush()), fails (not 200) if that commit
  // fails, and restores the in-memory block too in that case - a caller must
  // never be told the sender is unblocked while the durable record still
  // shows it held.
  //
  // R1 point 5: the caller must explicitly say what happens to any messages
  // that arrived while this sender was blocked (heldMessagesAction) - there
  // is no default, and no automatic replay against a fresh conversation.
  app.post('/api/needs-review/:jid/resolve', requireWritableClient, async (req, res) => {
    const jid = String(req.params.jid || '');
    const heldMessagesAction = String(req.body?.heldMessagesAction || '');
    if (heldMessagesAction !== 'requeue' && heldMessagesAction !== 'discard') {
      res.status(400).json({ error: 'heldMessagesAction must be "requeue" (re-process the held messages as new inbound) or "discard" (drop them, keeping them recorded for audit).' });
      return;
    }
    const current = conversationState.get(jid);
    if (!current || current.kind !== 'needs_review') {
      res.status(404).json({ error: 'No needs_review hold found for this conversation.' });
      return;
    }
    conversationState.remove(jid);
    try {
      await storage.flush();
    } catch (err) {
      // The removal did not durably commit - restore the in-memory block
      // (best-effort; if THIS write also fails, the block already surfaced
      // via the failed flush above and the next storage recovery/restart
      // still has the original durable copy, since conversationState.remove
      // never got the chance to commit either) and fail the request instead
      // of reporting success.
      try { conversationState.set(jid, current); } catch (restoreErr) {
        console.error(`[NEEDS_REVIEW_RESOLVE_RESTORE_FAILED] jid=${jid}`, restoreErr);
      }
      console.error(`[NEEDS_REVIEW_RESOLVE_COMMIT_FAILED] jid=${jid}`, err);
      res.status(503).json({ error: redactSecrets(`Could not durably commit the unblock: ${err instanceof Error ? err.message : String(err)}`) });
      return;
    }

    const phoneDigits = String(current.senderPhone || jid).replace(/\D/g, '');
    const inboxAction = heldMessagesAction === 'requeue' ? 'requeue' : 'discard';
    // Baileys held messages live only in the hold: "requeue" processes them again, "discard" is an explicit, logged drop.
    const baileysHeld = (current.heldMessages ?? []).filter((entry) => entry.source === 'baileys');
    if (baileysHeld.length) {
      if (heldMessagesAction === 'requeue') deliveryRecoveryBus.emit('replayHeld', baileysHeld);
      else console.warn(`[HELD_MESSAGES_DISCARDED_BY_ADMIN] jid=${jid} count=${baileysHeld.length} previews=${JSON.stringify(baileysHeld.map((entry) => entry.bodyPreview ?? ''))}`);
    }
    // Held items follow heldMessagesAction (as before). Review items (an interrupted / expired message) are resolved only when the admin
    // says so explicitly: reviewItemsAction 'requeue' (needs acknowledgeDuplicateRisk for an interrupted one) or 'discard'; default 'keep'.
    const reviewItemsAction = String(req.body?.reviewItemsAction || 'keep');
    let gatewayResolved = 0;
    let clientResolved = 0;
    try {
      await inboxReady;
      const actor = 'admin';
      gatewayResolved = await metaGatewayInbox.resolveForPhone(phoneDigits, inboxAction, actor);
      clientResolved = await metaClientInbox.resolveForPhone(phoneDigits, inboxAction, actor);
      if (reviewItemsAction === 'requeue' || reviewItemsAction === 'discard') {
        const opts = { statuses: ['review' as const], acknowledgeDuplicateRisk: req.body?.acknowledgeDuplicateRisk === true };
        clientResolved += await metaClientInbox.resolveForPhone(phoneDigits, reviewItemsAction, actor, opts);
        gatewayResolved += await metaGatewayInbox.resolveForPhone(phoneDigits, reviewItemsAction, actor, opts);
      }
    } catch (err) {
      console.error('[NEEDS_REVIEW_INBOX_RESOLVE_FAILED]', err);
      res.status(503).json({ error: redactSecrets(`The hold was removed but the inbox could not be updated: ${err instanceof Error ? err.message : String(err)}`) });
      return;
    }
    if (gatewayResolved) void processMetaGatewayInbox();
    if (clientResolved) void processMetaClientInbox();

    console.log(`[NEEDS_REVIEW_RESOLVED] jid=${jid} reason="${current.reason.slice(0, 200)}" resolvedBy=admin heldMessagesAction=${heldMessagesAction} heldMessageCount=${current.heldMessages?.length ?? 0} inboxItemsResolved=${gatewayResolved + clientResolved}`);
    res.json({
      ok: true,
      jid,
      heldMessagesAction,
      heldMessageCount: current.heldMessages?.length ?? 0,
      inboxItemsResolved: gatewayResolved + clientResolved,
    });
  });

  // Delivery recovery released a hold that existed because of one unresolved message: the inbound messages that were
  // held meanwhile go back to the inbox exactly like the admin "requeue" action does (same matcher, same inboxes).
  const onDeliveryRecoveryReleased = (event: DeliveryRecoveryRelease): void => {
    const phoneDigits = String(event.phone || event.jid).replace(/\D/g, '');
    if (!phoneDigits) return;
    void (async () => {
      await inboxReady;
      const gatewayResolved = await metaGatewayInbox.resolveForPhone(phoneDigits, 'requeue', 'delivery-recovery');
      const clientResolved = await metaClientInbox.resolveForPhone(phoneDigits, 'requeue', 'delivery-recovery');
      if (gatewayResolved + clientResolved) console.log(`[DELIVERY_RECOVERY_REQUEUED] outbox=${event.outboxId} inboxItems=${gatewayResolved + clientResolved}`);
      if (gatewayResolved) void processMetaGatewayInbox();
      if (clientResolved) void processMetaClientInbox();
    })().catch((err) => console.error('[DELIVERY_RECOVERY_REQUEUE_FAILED]', event.outboxId, err));
  };
  deliveryRecoveryBus.on('released', onDeliveryRecoveryReleased);
  // The participant started a new run: inbox items held for the abandoned one are discarded (recorded, not replayed into the new run).
  const onDeliveryRecoverySuperseded = (event: DeliveryRecoveryRelease): void => {
    const phoneDigits = String(event.phone || event.jid).replace(/\D/g, '');
    if (!phoneDigits) return;
    void (async () => {
      await inboxReady;
      const resolved = (await metaGatewayInbox.resolveForPhone(phoneDigits, 'discard', 'delivery-recovery')) + (await metaClientInbox.resolveForPhone(phoneDigits, 'discard', 'delivery-recovery'));
      if (resolved) console.log(`[DELIVERY_RECOVERY_SUPERSEDED_DISCARDED] outbox=${event.outboxId} inboxItems=${resolved}`);
    })().catch((err) => console.error('[DELIVERY_RECOVERY_SUPERSEDE_DISCARD_FAILED]', event.outboxId, err));
  };
  deliveryRecoveryBus.on('superseded', onDeliveryRecoverySuperseded);
  // A fresh trigger superseded an inbox-ambiguous hold (messageFlow.ts): release the durable block that item
  // placed on the sender at the DB layer, so the trigger's own message - queued behind it - becomes claimable.
  const onInboxAmbiguousSuperseded = (event: { jid: string; phone?: string }): void => {
    const phoneDigits = String(event.phone || event.jid).replace(/\D/g, '');
    if (!phoneDigits) return;
    void (async () => {
      await inboxReady;
      const resolved = await metaClientInbox.supersedeAmbiguousForPhone(phoneDigits);
      if (resolved) { console.log(`[INBOX_AMBIGUOUS_SUPERSEDE_RELEASED] sender=${event.jid} items=${resolved}`); void processMetaClientInbox(); }
    })().catch((err) => console.error('[INBOX_AMBIGUOUS_SUPERSEDE_RELEASE_FAILED]', event.jid, err));
  };
  deliveryRecoveryBus.on('inboxAmbiguousSuperseded', onInboxAmbiguousSuperseded);

  app.get('/api/files', (_req, res) => {
    res.json(storage.getUploadedFiles());
  });

  app.delete('/api/files/:id', requireWritableClient, (req, res) => {
    const file = storage.deleteUploadedFile(String(req.params.id));
    if (!file) {
      res.status(404).json({ error: 'File not found' });
      return;
    }
    deleteUploadedFileFromDisk(file.filename);
    res.json({ ok: true, file });
  });

  app.post('/api/files', requireWritableClient, (req, res) => {
    const originalName = String(req.body?.name ?? '').trim();
    const mimeType = String(req.body?.mimeType ?? 'application/octet-stream').trim();
    const dataUrl = String(req.body?.dataUrl ?? '');
    const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!originalName || !match) {
      res.status(400).json({ error: 'קובץ לא תקין' });
      return;
    }

    // Audio is here so a campaign step can play a clip (e.g. "name this song"). The provider already
    // sends anything audio/* as a WhatsApp voice/audio message rather than a document; these are the
    // types Meta accepts for it. Browsers label the same file inconsistently, hence the aliases:
    // Chrome reports audio/mp3 and audio/x-m4a where Firefox reports audio/mpeg and audio/mp4.
    const allowedTypes = new Set([
      'application/pdf',
      'image/jpeg',
      'image/png',
      'image/webp',
      'video/mp4',
      'audio/mpeg', 'audio/mp3',
      'audio/mp4', 'audio/x-m4a', 'audio/m4a',
      'audio/aac',
      'audio/amr',
      'audio/ogg',
    ]);
    const detectedMimeType = match[1] || mimeType;
    if (!allowedTypes.has(detectedMimeType)) {
      res.status(400).json({ error: 'סוג קובץ לא נתמך. ניתן להעלות PDF, תמונה, MP4 או קובץ שמע.' });
      return;
    }

    const buffer = Buffer.from(match[2], 'base64');
    // A clip, not a whole track: 2MB is roughly two minutes of 128kbps MP3, far more than a quiz
    // snippet needs, and it keeps the step from stalling on an upload nobody meant to make.
    if (detectedMimeType.startsWith('audio/') && buffer.length > 2 * 1024 * 1024) {
      res.status(400).json({ error: 'קובץ השמע גדול מדי. ניתן להעלות שמע עד 2MB (קטע קצר, לא שיר מלא).' });
      return;
    }
    if (detectedMimeType.startsWith('image/') && buffer.length > 5 * 1024 * 1024) {
      res.status(400).json({ error: '\u05d4\u05ea\u05de\u05d5\u05e0\u05d4 \u05d2\u05d3\u05d5\u05dc\u05d4 \u05de\u05d3\u05d9. \u05e0\u05d9\u05ea\u05df \u05dc\u05d4\u05e2\u05dc\u05d5\u05ea \u05ea\u05de\u05d5\u05e0\u05d4 \u05e2\u05d3 5MB.' });
      return;
    }
    const maxBytes = 18 * 1024 * 1024;
    if (buffer.length > maxBytes) {
      res.status(400).json({ error: 'הקובץ גדול מדי. המגבלה כרגע היא 18MB.' });
      return;
    }

    fs.mkdirSync(config.UPLOADS_PATH, { recursive: true });
    const filename = safeUploadName(originalName);
    fs.writeFileSync(path.join(config.UPLOADS_PATH, filename), buffer);
    const file = storage.addUploadedFile({
      originalName,
      filename,
      mimeType: detectedMimeType,
      size: buffer.length,
    });
    res.status(201).json(file);
    // Upload to Meta right away, in the background, so the campaign's first participant does not wait on it.
    if (config.WHATSAPP_PROVIDER === 'META_CLOUD_API' && config.META_ACCESS_TOKEN && config.META_PHONE_NUMBER_ID) {
      void prewarmMetaMedia([path.join(config.UPLOADS_PATH, filename)], 'upload');
    }
  });

  app.get('/api/campaigns', (_req, res) => {
    res.json(storage.getCampaigns().map((campaign) => ({
      ...campaign,
      conversation: storage.getCampaignConversationSettings(campaign),
    })));
  });

  // Read-only recovery aid: app_state is the immutable import checkpoint, not the live delta store.
  app.get('/api/campaigns/:id/checkpoint', requireWritableClient, async (req, res) => {
    if (!config.DATABASE_URL) { res.status(404).json({ error: 'No PostgreSQL checkpoint is configured for this client.' }); return; }
    const pool = new Pool({ connectionString: config.DATABASE_URL });
    pool.on('error', (err) => console.error('[PG_POOL_ERROR]', err.message));
    pool.on('connect', (client) => { client.on('error', (err) => console.error('[PG_CLIENT_ERROR]', err.message)); });
    try {
      const result = await pool.query<{ data: { campaigns?: Campaign[] } }>('select data from app_state where key = $1', ['storage']);
      const campaign = result.rows[0]?.data?.campaigns?.find((item) => item.id === req.params.id) ?? null;
      res.json({ campaign, available: Boolean(campaign) });
    } catch (err) {
      console.error('[CAMPAIGN_CHECKPOINT_READ_FAILED]', err);
      res.status(502).json({ error: 'Could not read the PostgreSQL checkpoint.' });
    } finally {
      await pool.end();
    }
  });

  // Preflight: catch the misconfigurations that otherwise fail silently at runtime.
  const preflightCampaign = (campaign: Campaign) => {
    const settings = storage.getCampaignConversationSettings(campaign);
    const flow = settings.decisionFlow ?? [];
    const errors: string[] = [];
    const warnings: string[] = [];
    const stepIds = new Set(flow.map((step) => step.id));
    const referenced = new Set<string>();
    let usesGroupJoin = false;
    for (const step of flow) {
      for (const option of step.options ?? []) {
        if (option.nextStepId && option.nextStepId !== '__NEXT__') referenced.add(option.nextStepId);
        if (option.action === 'request_group_join') usesGroupJoin = true;
        if (option.fileId && !storage.getUploadedFile(option.fileId)) errors.push(`שלב "${step.text?.slice(0, 30) || step.id}": קובץ מצורף לא קיים.`);
      }
      if (step.nextStepId && step.nextStepId !== '__NEXT__') referenced.add(step.nextStepId);
      for (const option of step.options ?? []) {
        if (option.nextStepId && option.nextStepId !== '__NEXT__' && !stepIds.has(option.nextStepId)) {
          errors.push(`שלב "${step.text?.slice(0, 30) || step.id}": מפנה ליעד שלא קיים.`);
        }
      }
    }
    // Steps nobody reaches (besides the first sendable step) are usually mistakes.
    const firstSendable = flow.find((step) => (step.text?.trim() || step.kind === 'contact_card' || (step.kind === 'message' && step.fileId)));
    for (const step of flow) {
      if (step === firstSendable) continue;
      if (!referenced.has(step.id)) warnings.push(`שלב "${step.text?.slice(0, 30) || step.id}": אף שלב לא מוביל אליו.`);
    }
    if (usesGroupJoin) {
      if (!String(settings.groupJoinManagerPhone || '').trim()) errors.push('יש כפתור "בקשת צירוף לקבוצה" אבל לא הוגדר מספר WhatsApp של המנהלת.');
      if (config.WHATSAPP_PROVIDER === 'META_CLOUD_API' && !String(settings.groupJoinMetaTemplateName || '').trim()) {
        warnings.push('בקשת צירוף ללא תבנית Meta מאושרת תיכשל אם המנהלת לא כתבה לבוט ב-24 השעות האחרונות.');
      }
      if (!String(settings.groupJoinParticipantFailureText || '').trim()) warnings.push('לא הוגדרה הודעת כשל למשתתפת בבקשת צירוף; תישלח הודעת ברירת מחדל.');
    }
    if (!String(settings.flowRecoveryText || '').trim()) warnings.push('לא הוגדר טקסט התאוששות ממצב אבוד; ייעשה שימוש בברירת מחדל.');
    return { ok: errors.length === 0, errors, warnings };
  };

  app.get('/api/campaigns/:id/preflight', (req, res) => {
    const campaign = storage.getCampaigns().find((item) => item.id === req.params.id);
    if (!campaign) { res.status(404).json({ error: 'Campaign not found' }); return; }
    res.json(preflightCampaign(campaign));
  });

  // Send-test: exercise the group-join manager notification once, surfacing the provider's answer.
  app.post('/api/campaigns/:id/group-join/test', requireWritableClient, async (req, res) => {
    const campaign = storage.getCampaigns().find((item) => item.id === req.params.id);
    if (!campaign) { res.status(404).json({ error: 'Campaign not found' }); return; }
    if (config.WHATSAPP_PROVIDER !== 'META_CLOUD_API') { res.status(409).json({ error: 'זמין רק ללקוח Meta Cloud API.' }); return; }
    const settings = conversationSettings(req.body?.conversation, storage.getCampaignConversationSettings(campaign));
    const managerPhone = String(settings.groupJoinManagerPhone || '').replace(/\D/g, '');
    if (!managerPhone) { res.status(400).json({ error: 'לא הוגדר מספר WhatsApp של המנהלת.' }); return; }
    const templateName = String(settings.groupJoinMetaTemplateName || '').trim();
    const params = (settings.groupJoinMetaTemplateParams ?? []).length
      ? settings.groupJoinMetaTemplateParams!.map((value) => String(value ?? '').split('{phone}').join('972500000000').split('{campaign}').join(campaign.name).split('{name}').join('בדיקה').trim())
      : ['972500000000', campaign.name];
    try {
      const provider = new MetaCloudProvider();
      if (templateName) {
        const result = await provider.sendTemplateMessage(`whatsapp:${managerPhone}`, templateName, String(settings.groupJoinMetaTemplateLanguage || 'he'), params);
        res.json({ ok: true, mode: 'template', providerMessageId: result.messageId || null, note: 'Meta קיבלה את הבקשה. מסירה בפועל תופיע בסטטוס המסירה.' });
      } else {
        const result = await provider.sendMessage(`whatsapp:${managerPhone}`, `בדיקת בקשת צירוף מקמפיין ${campaign.name}.`);
        res.json({ ok: true, mode: 'text', providerMessageId: result.messageId || null, note: 'נשלחה הודעת טקסט (עובדת רק בתוך חלון 24 השעות).' });
      }
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/delivery-failures', (_req, res) => {
    res.json({ failures: storage.getFailedDeliveries(30).map((message) => ({
      to: message.to, error: message.deliveryError, at: message.deliveryUpdatedAt, label: message.label || message.kind,
    })) });
  });

  app.get('/api/campaign-results', (_req, res) => {
    const summaries = storage.getCampaigns().map((campaign) => ({
      campaignId: campaign.id,
      campaignName: campaign.name,
      referrerName: campaign.referrerName,
      runtimeStatus: campaign.runtimeStatus,
      currentResultBatchId: storage.getCurrentCampaignResultBatchId(campaign.id),
      resultBatches: storage.getCampaignResultBatches(campaign.id),
      ...storage.getCampaignResultSummary(campaign.id, storage.getCurrentCampaignResultBatchId(campaign.id)),
    }));
    res.json({ summaries });
  });

  app.get('/api/campaign-results/:id/referrals', (req, res) => {
    const campaign = storage.getCampaigns().find((item) => item.id === req.params.id);
    if (!campaign) {
      res.status(404).json({ error: 'Campaign not found' });
      return;
    }
    res.json({ campaignId: campaign.id, referrals: storage.getCampaignReferralLeaderboard(campaign.id) });
  });

  app.post('/api/campaign-results/:id/referrals/demo', requireWritableClient, (req, res) => {
    const campaign = storage.getCampaigns().find((item) => item.id === req.params.id);
    if (!campaign) { res.status(404).json({ error: 'Campaign not found' }); return; }
    const result = storage.seedCampaignReferralDemo(campaign.id);
    res.json({ ok: true, campaignId: campaign.id, ...result, referrals: storage.getCampaignReferralLeaderboard(campaign.id) });
  });

  app.delete('/api/campaign-results/:id/referrals/demo', requireWritableClient, (req, res) => {
    const campaign = storage.getCampaigns().find((item) => item.id === req.params.id);
    if (!campaign) { res.status(404).json({ error: 'Campaign not found' }); return; }
    const removed = storage.clearCampaignReferralDemo(campaign.id);
    res.json({ ok: true, campaignId: campaign.id, removed, referrals: storage.getCampaignReferralLeaderboard(campaign.id) });
  });
  app.get('/api/campaign-results/:id/referrals/export.xls', async (req, res) => {
    const campaign = storage.getCampaigns().find((item) => item.id === req.params.id);
    if (!campaign) { res.status(404).json({ error: 'Campaign not found' }); return; }
    const rows = storage.getCampaignReferralLeaderboard(campaign.id);
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'FlowsBiz';
    workbook.created = new Date();
    const sheet = workbook.addWorksheet('Referrals', { views: [{ rightToLeft: true, state: 'frozen', ySplit: 1 }] });
    const headers = ['#', 'שם', 'טלפון', 'כניסות מהשיתוף', 'נשמרו'];
    const tableRows = rows.map((referral, index) => [index + 1, referral.name ?? '', referral.phone ?? '', referral.invited, referral.saved]);
    sheet.addRow(headers);
    tableRows.forEach((row) => sheet.addRow(row));
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF274E13' } };
    sheet.getRow(1).alignment = { horizontal: 'center', vertical: 'middle' };
    sheet.columns = [{ width: 8 }, { width: 30 }, { width: 20 }, { width: 16 }, { width: 16 }];
    if (sheet.rowCount > 1) {
      sheet.addTable({ name: 'CampaignReferrals', ref: `A1:E${sheet.rowCount}`, headerRow: true, totalsRow: false, style: { theme: 'TableStyleMedium4', showRowStripes: true }, columns: headers.map((name) => ({ name })), rows: tableRows });
    }
    const xlsx = await workbook.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`referrals-${campaign.name}.xlsx`)}`);
    res.send(Buffer.from(xlsx));
  });
  app.get('/api/campaign-results/:id/export', (req, res) => {
    const campaign = storage.getCampaigns().find((item) => item.id === req.params.id);
    if (!campaign) {
      res.status(404).json({ error: 'קמפיין לא נמצא' });
      return;
    }

    const resultBatchId = typeof req.query.batch === 'string' ? req.query.batch : storage.getCurrentCampaignResultBatchId(campaign.id);
    const csvValue = (value: string) => `"${value.replace(/"/g, '""')}"`;
    const rows = [
      'campaign,phone,email,emailCollectedAt,whatsappName,fallbackName,lastStage,lastEventAt,status,triggeredAt,updatedAt',
      ...storage.getCampaignResults(campaign.id, resultBatchId).map((result) => [
        csvValue(campaign.name),
        csvValue(result.phone),
        csvValue(result.email ?? ''),
        csvValue(result.emailCollectedAt ?? ''),
        csvValue(result.whatsappName ?? ''),
        csvValue(result.fallbackName ?? ''),
        csvValue(result.lastStage ?? ''),
        csvValue(result.lastEventAt ?? ''),
        csvValue(result.status),
        csvValue(result.triggeredAt),
        csvValue(result.updatedAt),
      ].join(',')),
    ];
    const csvBatch = storage.getCampaignResultBatches(campaign.id).find((batch) => batch.id === resultBatchId);
    const csvStamp = downloadDateStamp(csvBatch?.startedAt || campaign.currentResultBatchStartedAt);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', attachmentDisposition(`campaign-${campaign.id}-results.csv`, `${safeDownloadBaseName(campaign.name)} - תוצאות - ${csvStamp}.csv`));
    res.send('\uFEFF' + rows.join('\n'));
  });

  type ResultsWorkbookInput = { campaign: Campaign; campaignsById: Map<string, Campaign>; results: CampaignResult[]; events: CampaignEvent[]; note?: string };
  // One results workbook, for a single campaign or for several merged ones (the caller decides which results/events go in).
  const buildResultsWorkbook = async ({ campaign, campaignsById, results, events, note }: ResultsWorkbookInput): Promise<Buffer> => {
    const eventsByResult = new Map<string, CampaignEvent[]>();
    for (const event of events) {
      const key = event.campaignResultId || '';
      if (!key) continue;
      const group = eventsByResult.get(key) ?? [];
      group.push(event);
      eventsByResult.set(key, group);
    }
    const contactNames = new Map(storage.getAllContacts().map((contact) => [contact.phone, contact.name]));
    // A person who came in through several links (campaigns) is ONE participant, like in the friendly report: key = phone.
    const personOfResult = new Map(results.map((result) => [result.id, result.phone || result.id]));
    const summary = { total: new Set(results.map((result) => result.phone || result.id)).size };

    const excelText = (value: unknown): string => {
      const textValue = String(value ?? '');
      return /^[=+\-@\t\r]/.test(textValue) ? `'${textValue}` : textValue;
    };
    const statusLabels: Record<string, string> = {
      awaiting_name: 'ממתין לשם',
      pending: 'ממתין לשמירה',
      saved: 'נשמר',
      failed: 'שמירה נכשלה',
    };
    const eventTypeLabels: Record<string, string> = {
      step_sent: 'הגיעו לשלב',
      step_answered: 'לחצו או ענו',
      score_answered: 'ענו על שאלת ניקוד',
      email_captured: 'כתובת מייל נקלטה',
      raffle_entry: '\u05d6\u05db\u05d0\u05d5\u05ea \u05dc\u05d4\u05d2\u05e8\u05dc\u05d4',
      share_repeated: 'לחצו שוב על כפתור פעיל',
      contact_card_confirmed: 'אישרו שמירת איש קשר',
      completion_sent: 'הודעת סיום נשלחה',
      completion_link_sent: 'קישור סיום נשלח',
      completed: 'השלימו את התהליך',
      human_handoff: 'עברו למענה אנושי',
      referral_link_sent: 'קישור הפניה נשלח',
      referral_attributed: 'כניסה יוחסה להפניה',
    };
    Object.assign(eventTypeLabels, {
      pre_name_prompt_sent: 'נשלחה הודעת פתיחה לפני שם',
      pre_name_prompt_failed: 'הודעת פתיחה לפני שם נכשלה',
      pre_name_replied: 'ענו לפתיחה לפני שם',
      pre_name_auto_continue: 'המשיכו אוטומטית אחרי פתיחה',
      ask_name_sent: 'נשלחה שאלת שם',
      group_join_request: 'בקשת צירוף נשלחה למנהלת',
      timeout_flow_started: 'המשיכו אוטומטית אחרי אי מענה',
      decision_timeout_sent: 'נשלחה הודעת אי מענה',
      file_sent: 'קובץ נשלח',
      file_failed: 'שליחת קובץ נכשלה',
      completion_file_sent: 'קובץ סיום נשלח',
      completion_file_failed: 'שליחת קובץ סיום נכשלה',
      referral_leaderboard_viewed: 'צפו בטבלת מפנות',
      referral_rank_viewed: 'בדקו דירוג אישי',
    });
    const reportableEventTypes = new Set(Object.keys(eventTypeLabels));
    const eventDisplayLabel = (event: { type: string; label?: string }): string => {
      const typeLabel = eventTypeLabels[event.type] ?? event.type;
      if (event.type === 'completed' || event.type === 'human_handoff') return typeLabel;
      return event.label ? `${typeLabel}: ${event.label}` : typeLabel;
    };
    const personDisplayName = (result: typeof results[number]): string =>
      contactNames.get(result.phone) || result.fallbackName || result.whatsappName || result.phone;
    const reportableEvents = events.filter((event) => reportableEventTypes.has(event.type));
    const participantTotal = summary.total || results.length;
    const eventPersonKey = (event: typeof events[number]): string => (event.campaignResultId && personOfResult.get(event.campaignResultId)) || event.phone || '';
    const eventCount = (type: string): number => events.filter((event) => event.type === type).length;
    const uniqueEventPeople = (predicate: (event: typeof events[number]) => boolean): number => {
      const people = new Set<string>();
      events.forEach((event) => {
        if (!predicate(event)) return;
        const key = eventPersonKey(event);
        if (key) people.add(key);
      });
      return people.size;
    };
    const percentText = (count: number): string => participantTotal ? `${Math.round((count / participantTotal) * 1000) / 10}%` : '0%';
    const cleanActionLabel = (event: { type: string; label?: string }): string => {
      const label = String(event.label ?? eventTypeLabels[event.type] ?? event.type).trim();
      if (event.type === 'group_join_request' && label.includes(':')) {
        return label.split(':').slice(1).join(':').trim() || label;
      }
      return label;
    };
    const maxEventsPerPerson = Math.max(0, ...results.map((result) => (eventsByResult.get(result.id) ?? []).length));
    const eventHeaders = Array.from({ length: maxEventsPerPerson }, (_, index) => [`אירוע ${index + 1} – סוג`, `אירוע ${index + 1} – פירוט`]).flat();
    const detailHeaders = ['קמפיין', 'שם', 'טלפון', 'מייל', 'מועד קליטת המייל', 'שם WhatsApp', 'שם שנשמר/שם חלופי', 'סטטוס', 'שלב אחרון', 'מועד כניסה', 'מועד עדכון', 'כל השלבים והפעולות', 'מספר אירועים', ...eventHeaders, 'ניקוד כולל', 'תשובות ניקוד'];
    const detailRows: Array<Array<string | number>> = results.map((result) => {
      const personEvents = eventsByResult.get(result.id) ?? [];
      const stepLabels = personEvents.map((event) => eventDisplayLabel(event)).join(' | ');
      const scoreAnswers = (result.scoreAnswers ?? []).map((answer) => `${answer.question}: ${answer.answerText} (${answer.score})`).join(' | ');
      const eventCells = personEvents.flatMap((event) => [event.type, event.label ?? '']);
      while (eventCells.length < maxEventsPerPerson * 2) eventCells.push('');
      return [campaignsById.get(result.campaignId)?.name ?? campaign.name, personDisplayName(result), result.phone, result.email ?? '', result.emailCollectedAt ?? '', result.whatsappName ?? '', result.fallbackName ?? '', statusLabels[result.status] ?? result.status, eventTypeLabels[result.lastStage ?? ''] ?? result.lastStage ?? '', result.triggeredAt, result.updatedAt, stepLabels, personEvents.length, ...eventCells, result.scoreTotal ?? '', scoreAnswers];
    });

    const metricsHeaders = ['מדד', 'משתתפים ייחודיים', 'מספר אירועים', 'אחוז מכל המשתתפים', 'פירוט'];
    const metricDefinitions: Array<{ label: string; types: string[]; note: string }> = [
      { label: 'התחילו קמפיין', types: [], note: 'כל מי שמופיע בתוצאות הקמפיין' },
      { label: 'קיבלו שלב או הודעה', types: ['step_sent'], note: 'כל שלב שנשלח מתוך זרימת הקמפיין' },
      { label: 'לחצו או ענו לשאלה', types: ['step_answered', 'score_answered'], note: 'תשובות רגילות ותשובות ניקוד' },
      { label: 'מסרו כתובת מייל', types: ['email_captured'], note: 'כתובות שעברו בדיקת תקינות ונשמרו' },
      { label: 'ביקשו צירוף דרך כפתור', types: ['group_join_request'], note: 'למשל הכפתור תצרפי אותי' },
      { label: 'נכנסו להגרלה', types: ['raffle_entry'], note: 'סומן באפשרות התשובה ככניסה להגרלה' },
      { label: 'קיבלו קובץ באמצע התהליך', types: ['file_sent'], note: 'קובץ שנשלח כתוצאה מבחירה או שלב' },
      { label: 'קיבלו קובץ סיום', types: ['completion_file_sent'], note: 'קובצי סיום שנשלחו' },
      { label: 'המשיכו אוטומטית אחרי אי מענה', types: ['timeout_flow_started'], note: 'המשך זרימה לאחר timeout' },
      { label: 'קיבלו הודעת אי מענה', types: ['decision_timeout_sent'], note: 'הודעת timeout בלי המשך אוטומטי' },
      { label: 'עברו למענה אנושי', types: ['human_handoff'], note: 'שאלה חופשית או בקשה לנציג' },
      { label: 'השלימו עד סוף הזרימה', types: ['completed'], note: 'רק מי הגיע לשלב סופי ללא המשך' },
    ];
    const metricsRows: Array<Array<string | number>> = metricDefinitions.map((metric) => {
      if (!metric.types.length) return [metric.label, participantTotal, participantTotal, '100%', metric.note];
      const typeSet = new Set(metric.types);
      const people = uniqueEventPeople((event) => typeSet.has(event.type));
      const count = events.filter((event) => typeSet.has(event.type)).length;
      return [metric.label, people, count, percentText(people), metric.note];
    });
    const eventTypeRows: Array<Array<string | number>> = Array.from(reportableEventTypes).map((type) => {
      const people = uniqueEventPeople((event) => event.type === type);
      return [eventTypeLabels[type] ?? type, type, people, eventCount(type), percentText(people)];
    }).filter((row) => Number(row[2]) > 0 || Number(row[3]) > 0);
    const actionCounts = new Map<string, { type: string; label: string; people: Set<string>; count: number }>();
    events
      .filter((event) => ['step_answered', 'score_answered', 'group_join_request', 'raffle_entry', 'contact_card_confirmed'].includes(event.type))
      .forEach((event) => {
        const label = cleanActionLabel(event);
        const key = `${event.type}\u0000${label}`;
        const item = actionCounts.get(key) ?? { type: event.type, label, people: new Set<string>(), count: 0 };
        const personKey = eventPersonKey(event);
        if (personKey) item.people.add(personKey);
        item.count += 1;
        actionCounts.set(key, item);
      });
    const actionRows: Array<Array<string | number>> = Array.from(actionCounts.values())
      .sort((a, b) => b.people.size - a.people.size || b.count - a.count || a.label.localeCompare(b.label))
      .map((item) => [item.label, eventTypeLabels[item.type] ?? item.type, item.people.size, item.count, percentText(item.people.size)]);

    const styleDataSheet = (sheet: ExcelJS.Worksheet, widths: number[], wrappedColumns: number[] = []): void => {
      sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF274E13' } };
      sheet.getRow(1).alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      sheet.getRow(1).height = 32;
      sheet.columns = widths.map((width) => ({ width }));
      sheet.eachRow((row, rowNumber) => {
        if (rowNumber === 1) return;
        row.height = 26;
        row.eachCell((cell, columnNumber) => {
          cell.alignment = { vertical: 'middle', wrapText: wrappedColumns.includes(columnNumber) };
        });
      });
      sheet.views = [{ rightToLeft: true, state: 'frozen', ySplit: 1 }];
    };
    const addDataTable = (sheet: ExcelJS.Worksheet, name: string, headers: string[], rows: Array<Array<string | number>>): void => {
      const safeRows = rows.map((values) => values.map((value) => typeof value === 'number' ? value : excelText(value)));
      if (safeRows.length) {
        sheet.addTable({ name, ref: 'A1', headerRow: true, totalsRow: false, style: { theme: 'TableStyleMedium4', showRowStripes: true }, columns: headers.map((header) => ({ name: header })), rows: safeRows });
      } else {
        sheet.addRow(headers);
      }
    };

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'FlowsBiz';
    workbook.created = new Date();
    workbook.modified = new Date();

    addFriendlyReportSheets(workbook, { campaign, results, events, displayName: personDisplayName, note, campaignsById });

    const metricsSheet = workbook.addWorksheet('טכני - מדדים');
    addDataTable(metricsSheet, 'CampaignClearMetrics', metricsHeaders, metricsRows);
    styleDataSheet(metricsSheet, [36, 18, 16, 18, 46], [1, 5]);

    const actionSheet = workbook.addWorksheet('טכני - לחיצות');
    addDataTable(actionSheet, 'CampaignButtonClicks', ['כפתור או תשובה', 'סוג פעולה', 'משתתפים ייחודיים', 'מספר אירועים', 'אחוז מכל המשתתפים'], actionRows);
    styleDataSheet(actionSheet, [48, 28, 18, 16, 18], [1, 2]);

    const eventTypeSheet = workbook.addWorksheet('טכני - לפי סוג אירוע');
    addDataTable(eventTypeSheet, 'CampaignEventTypeMetrics', ['סוג אירוע', 'מזהה טכני', 'משתתפים ייחודיים', 'מספר אירועים', 'אחוז מכל המשתתפים'], eventTypeRows);
    styleDataSheet(eventTypeSheet, [34, 28, 18, 16, 18], [1]);

    const historySheet = workbook.addWorksheet('טכני - היסטוריית שלבים');
    const historyHeaders = ['שם', 'טלפון', 'סוג הפעולה', 'שלב או פעולה', 'תאריך ושעה'];
    const resultsById = new Map(results.map((result) => [result.id, result]));
    const historyRows: Array<Array<string | number>> = reportableEvents.map((event) => {
      const result = event.campaignResultId ? resultsById.get(event.campaignResultId) : undefined;
      return [result ? personDisplayName(result) : '', result?.phone ?? event.phone ?? '', eventTypeLabels[event.type] ?? event.type, event.label ?? eventTypeLabels[event.type] ?? '', event.createdAt];
    });
    addDataTable(historySheet, 'CampaignStageHistory', historyHeaders, historyRows);
    styleDataSheet(historySheet, [24, 18, 28, 58, 22], [4]);

    const detailsSheet = workbook.addWorksheet('טכני - נתונים מלאים');
    addDataTable(detailsSheet, 'CampaignFullDetails', detailHeaders, detailRows);
    styleDataSheet(detailsSheet, detailHeaders.map((header) => /פירוט|תשובות|פעולות/.test(header) ? 42 : Math.min(Math.max(header.length + 3, 14), 28)), [10]);

    const eventsSheet = workbook.addWorksheet('טכני - אירועים מלאים');
    const normalizedEventHeaders = ['קמפיין', 'מזהה קמפיין', 'מזהה תוצאה', 'טלפון', 'סוג אירוע', 'פירוט', 'תאריך ושעה', 'נתונים גולמיים'];
    const normalizedEventRows = events.map((event) => {
      const result = results.find((item) => item.id === event.campaignResultId);
      return [campaignsById.get(event.campaignId)?.name ?? campaign.name, event.campaignId ?? campaign.id, event.campaignResultId ?? '', result?.phone ?? event.phone ?? '', event.type, event.label ?? '', event.createdAt, JSON.stringify(event)];
    });
    addDataTable(eventsSheet, 'CampaignEvents', normalizedEventHeaders, normalizedEventRows);
    styleDataSheet(eventsSheet, [24, 24, 28, 18, 26, 42, 22, 65], [6, 8]);

    return Buffer.from(await workbook.xlsx.writeBuffer());
  };

  // ---- Combined export: several campaigns (links) of the same client in one workbook / one contacts file.
  // Registered BEFORE the per-campaign routes so that "combined" is never read as a campaign id.
  const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const combinedLabel = (count: number): string => `קמפיינים מאוחדים (${count})`;
  const campaignsFromIds = (raw: unknown): { campaigns: Campaign[] } | { error: string; status: number } => {
    const ids = [...new Set(String(raw ?? '').split(',').map((id) => id.trim()).filter(Boolean))];
    if (ids.length < 2) return { status: 400, error: 'יש לבחור לפחות שני קמפיינים לאיחוד.' };
    if (ids.length > 30) return { status: 400, error: 'ניתן לאחד עד 30 קמפיינים.' };
    const all = storage.getCampaigns();
    const found = ids.map((id) => all.find((item) => item.id === id));
    const missing = ids.filter((_id, index) => !found[index]);
    if (missing.length) return { status: 404, error: `קמפיין לא נמצא: ${missing.join(', ')}` };
    return { campaigns: found as Campaign[] };
  };
  const currentBatchResults = (campaign: Campaign): CampaignResult[] => storage.getCampaignResults(campaign.id, storage.getCurrentCampaignResultBatchId(campaign.id));
  const flowSignature = (campaign: Campaign): string => JSON.stringify((campaign.conversation?.decisionFlow ?? []).map((step) => [step.kind, String(step.text ?? '').trim()]));

  app.get('/api/campaign-results/combined/export.xls', async (req, res) => {
    const picked = campaignsFromIds(req.query.ids);
    if ('error' in picked) { res.status(picked.status).json({ error: picked.error }); return; }
    const { campaigns } = picked;
    const results = campaigns.flatMap(currentBatchResults);
    const events = campaigns
      .flatMap((item) => storage.getCampaignEvents(item.id, storage.getCurrentCampaignResultBatchId(item.id)))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const reference = campaigns[0];
    const sameFlow = campaigns.every((item) => flowSignature(item) === flowSignature(reference));
    // Steps of another campaign that have no counterpart (same kind + text) in the reference flow cannot be placed on the funnel.
    const refSteps = (reference.conversation?.decisionFlow ?? []).map((step) => `${step.kind}|${String(step.text ?? '').trim()}`);
    const unplaced = campaigns.slice(1).reduce((sum, item) => {
      const pool = [...refSteps];
      return sum + (item.conversation?.decisionFlow ?? []).filter((step) => {
        const at = pool.indexOf(`${step.kind}|${String(step.text ?? '').trim()}`);
        if (at >= 0) { pool.splice(at, 1); return false; }
        return step.kind === 'question' || step.kind === 'score_question' || step.kind === 'message';
      }).length;
    }, 0);
    const note = `אוחדו ${campaigns.length} קמפיינים (${campaigns.map((item) => item.name).join(', ')}). השלבים והמשפך לפי "${reference.name}"${sameFlow ? '' : ` (הזרימות אינן זהות: שלבים זהים במלל מחוברים זה לזה${unplaced ? `, ${unplaced} שלבים שאין להם מקביל בקמפיין זה לא מופיעים במשפך` : ''})`}.`;
    const buffer = await buildResultsWorkbook({
      campaign: { ...reference, id: 'combined', name: combinedLabel(campaigns.length) },
      campaignsById: new Map(campaigns.map((item) => [item.id, item])),
      results,
      events,
      note,
    });
    const stamp = downloadDateStamp();
    res.setHeader('Content-Type', XLSX_TYPE);
    res.setHeader('Content-Disposition', attachmentDisposition(`campaign-combined-${stamp}.xlsx`, `${combinedLabel(campaigns.length)} - ${stamp}.xlsx`));
    res.send(buffer);
  });

  app.get('/api/campaign-results/combined/export.vcf', (req, res) => {
    const picked = campaignsFromIds(req.query.ids);
    if ('error' in picked) { res.status(picked.status).json({ error: picked.error }); return; }
    const { campaigns } = picked;
    const contactNames = new Map(storage.getAllContacts().map((contact) => [normalizeCampaignContactPhone(contact.phone), contact.name]));
    const seen = new Set<string>();
    const contacts: Array<{ phone: string; name: string }> = [];
    for (const item of campaigns) {
      for (const result of currentBatchResults(item)) {
        const normalizedPhone = normalizeCampaignContactPhone(result.phone);
        if (!normalizedPhone || seen.has(normalizedPhone)) continue;   // one contact per phone, even when she entered through several links
        seen.add(normalizedPhone);
        contacts.push({ phone: result.phone, name: resolveCampaignContactName(result, contactNames) });
      }
    }
    const stamp = downloadDateStamp();
    res.setHeader('Content-Type', 'text/vcard; charset=utf-8');
    res.setHeader('Content-Disposition', attachmentDisposition(`campaign-combined-${stamp}-contacts.vcf`, `${combinedLabel(campaigns.length)} - אנשי קשר - ${stamp}.vcf`));
    res.send(buildContactsVCard(contacts));
  });

  app.get('/api/campaign-results/:id/export.xls', async (req, res) => {
    const campaign = storage.getCampaigns().find((item) => item.id === req.params.id);
    if (!campaign) {
      res.status(404).json({ error: 'Campaign not found' });
      return;
    }
    const resultBatchId = typeof req.query.batch === 'string' ? req.query.batch : storage.getCurrentCampaignResultBatchId(campaign.id);
    const results = storage.getCampaignResults(campaign.id, resultBatchId);
    const events = storage.getCampaignEvents(campaign.id, resultBatchId).slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const buffer = await buildResultsWorkbook({ campaign, campaignsById: new Map([[campaign.id, campaign]]), results, events });
    const resultBatch = storage.getCampaignResultBatches(campaign.id).find((batch) => batch.id === resultBatchId);
    const dateStamp = downloadDateStamp(resultBatch?.startedAt || campaign.currentResultBatchStartedAt);
    const downloadName = `${safeDownloadBaseName(campaign.name)} - ${dateStamp}.xlsx`;
    res.setHeader('Content-Type', XLSX_TYPE);
    res.setHeader('Content-Disposition', attachmentDisposition(`campaign-${dateStamp}.xlsx`, downloadName));
    res.send(buffer);
  });
  app.post('/api/campaign-results/:id/reset', requireWritableClient, (req, res) => {
    const campaign = storage.getCampaigns().find((item) => item.id === req.params.id);
    if (!campaign) {
      res.status(404).json({ error: 'Campaign not found' });
      return;
    }
    const reset = storage.resetCampaignData(campaign.id);
    const conversations = conversationState.removeByCampaign(campaign.id);
    res.json({ ok: true, campaignId: campaign.id, ...reset, conversations });
  });
  app.post('/api/campaign-results/:id/new-batch', requireWritableClient, (req, res) => {
    const campaign = storage.getCampaigns().find((item) => item.id === req.params.id);
    if (!campaign) {
      res.status(404).json({ error: 'Campaign not found' });
      return;
    }
    const batch = storage.startNewCampaignResultBatch(campaign.id);
    res.json({
      ok: true,
      campaignId: campaign.id,
      currentResultBatchId: batch?.id,
      resultBatches: storage.getCampaignResultBatches(campaign.id),
      summary: storage.getCampaignResultSummary(campaign.id, batch?.id),
    });
  });
  app.post('/api/campaign-results/:id/queue-awaiting-name', requireWritableClient, (req, res) => {
    const campaign = storage.getCampaigns().find((item) => item.id === req.params.id);
    if (!campaign) {
      res.status(404).json({ error: 'קמפיין לא נמצא' });
      return;
    }
    const resultBatchId = storage.getCurrentCampaignResultBatchId(campaign.id);
    const result = storage.queueAwaitingNameCampaignResults(campaign.id, resultBatchId);
    res.json({
      ok: true,
      campaignId: campaign.id,
      ...result,
      summary: storage.getCampaignResultSummary(campaign.id, resultBatchId),
    });
  });
  app.post('/api/campaign-results/:id/queue-unsaved', requireWritableClient, (req, res) => {
    const campaign = storage.getCampaigns().find((item) => item.id === req.params.id);
    if (!campaign) {
      res.status(404).json({ error: 'Campaign not found' });
      return;
    }
    const resultBatchId = storage.getCurrentCampaignResultBatchId(campaign.id);
    const result = storage.queueUnsavedCampaignResults(campaign.id, resultBatchId);
    res.json({
      ok: true,
      campaignId: campaign.id,
      ...result,
      summary: storage.getCampaignResultSummary(campaign.id, resultBatchId),
    });
  });
  app.get('/api/campaign-results/:id/export.vcf', (req, res) => {
    const campaign = storage.getCampaigns().find((item) => item.id === req.params.id);
    if (!campaign) {
      res.status(404).json({ error: 'קמפיין לא נמצא' });
      return;
    }

    const contactNames = new Map(storage.getAllContacts().map((contact) => [
      normalizeCampaignContactPhone(contact.phone),
      contact.name,
    ]));
    const seen = new Set<string>();
    const resultBatchId = typeof req.query.batch === 'string' ? req.query.batch : storage.getCurrentCampaignResultBatchId(campaign.id);
    const contacts = storage.getCampaignResults(campaign.id, resultBatchId)
      .filter((result) => {
        const normalizedPhone = normalizeCampaignContactPhone(result.phone);
        if (!normalizedPhone || seen.has(normalizedPhone)) return false;
        seen.add(normalizedPhone);
        return true;
      })
      .map((result) => ({
        phone: result.phone,
        name: resolveCampaignContactName(result, contactNames),
      }));
    const vcard = buildContactsVCard(contacts);
    const vcfBatch = storage.getCampaignResultBatches(campaign.id).find((batch) => batch.id === resultBatchId);
    const vcfStamp = downloadDateStamp(vcfBatch?.startedAt || campaign.currentResultBatchStartedAt);
    res.setHeader('Content-Type', 'text/vcard; charset=utf-8');
    res.setHeader('Content-Disposition', attachmentDisposition(`campaign-${campaign.id}-contacts.vcf`, `${safeDownloadBaseName(campaign.name)} - אנשי קשר - ${vcfStamp}.vcf`));
    res.send(vcard);
  });

  app.post('/api/campaigns', requireWritableClient, async (req, res) => {
    const { name, triggerType, triggerPhrase, basePhrase, referrerName, startAt, endAt, conversation, twilio } =
      req.body as Partial<Campaign>;
    const contactNameSuffix = req.body?.contactNameSuffix;
    const capabilities = getClientCapabilities(storage);
    const explicitNoEnd = req.body?.endAt === null;
    const resolvedEndAt = explicitNoEnd
      ? undefined
      : (typeof endAt === 'string' && endAt.trim()
        ? endAt.trim()
        : (config.WHATSAPP_PROVIDER === 'META_CLOUD_API' ? defaultMetaCampaignEndAt(typeof startAt === 'string' ? startAt : undefined) : undefined));

    if (!name?.trim()) { res.status(400).json({ error: 'שם הקמפיין חסר' }); return; }
    if (rejectOversizedButtonIds(conversation, res)) return;
    if (storage.getCampaigns().length >= capabilities.maxCampaigns) {
      res.status(403).json({ error: `המסלול מאפשר עד ${capabilities.maxCampaigns} קמפיינים.` });
      return;
    }
    if (triggerType !== 1 && triggerType !== 2) { res.status(400).json({ error: 'סוג טריגר לא תקין' }); return; }
    if (startAt && resolvedEndAt && new Date(startAt).getTime() >= new Date(resolvedEndAt).getTime()) {
      res.status(400).json({ error: 'שעת הסיום חייבת להיות אחרי שעת ההתחלה' });
      return;
    }
    if (capabilities.serviceExpiresAt) {
      const expiry = new Date(capabilities.serviceExpiresAt).getTime();
      const campaignEnd = resolvedEndAt ? new Date(resolvedEndAt).getTime() : expiry;
      if (!Number.isNaN(expiry) && campaignEnd > expiry) {
        res.status(400).json({ error: 'זמן סיום הקמפיין חייב להיות בתוך תקופת הפעילות של הלקוח.' });
        return;
      }
    }

    let phrase: string;
    let suffix: string;
    let basePhraseVal: string | undefined;
    let refName: string | undefined;

    if (triggerType === 1) {
      if (!triggerPhrase?.trim()) { res.status(400).json({ error: 'משפט הטריגר חסר' }); return; }
      phrase = triggerPhrase.trim();
      suffix = campaignContactSuffix(contactNameSuffix, storage.getAdminSettings().botSuffix);
    } else {
      if (!basePhrase?.trim()) { res.status(400).json({ error: 'משפט הטריגר חסר' }); return; }
      if (!referrerName?.trim()) { res.status(400).json({ error: 'שם הממליץ חובה לטיפוס 2' }); return; }
      basePhraseVal = basePhrase.trim();
      refName = referrerName.trim();
      // Full trigger: "[base phrase] הגעתי דרך [referrer name]"
      phrase = `${basePhraseVal} ${storage.getAdminSettings().referralPrefix}${refName}`;
      suffix = ` - (${refName})`;
    }

    const triggerAvailability = await verifyMetaTriggerBeforeActivation(phrase);
    if (!triggerAvailability.ok) {
      res.status(triggerAvailability.status).json({ error: triggerAvailability.error, code: triggerAvailability.code });
      return;
    }

    const cycleError = autoAdvanceCycleError(conversationSettings(conversation, storage.getAdminSettings()));
    if (cycleError) { res.status(400).json({ error: cycleError }); return; }
    const campaign = storage.addCampaign({
      name: name.trim(),
      triggerType,
      triggerPhrase: phrase,
      basePhrase: basePhraseVal,
      referrerName: refName,
      suffix,
      active: true,
      startAt: typeof startAt === 'string' && startAt ? startAt : undefined,
      endAt: resolvedEndAt,
      conversation: conversationSettings(conversation, storage.getAdminSettings()),
      twilio: campaignTwilioSettings(twilio),
    });
    res.json(withMetaTriggerWarning(campaign, triggerAvailability));
  });

  app.post('/api/campaigns/:id/duplicate', requireWritableClient, (req, res) => {
    const source = storage.getCampaigns().find((campaign) => campaign.id === req.params.id);
    if (!source) {
      res.status(404).json({ error: 'קמפיין לא נמצא' });
      return;
    }

    const capabilities = getClientCapabilities(storage);
    if (storage.getCampaigns().length >= capabilities.maxCampaigns) {
      res.status(403).json({ error: `המסלול מאפשר עד ${capabilities.maxCampaigns} קמפיינים.` });
      return;
    }

    const requestedName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const campaign = storage.duplicateCampaign(source.id, requestedName || `${source.name} - עותק`);
    if (!campaign) {
      res.status(404).json({ error: 'קמפיין לא נמצא' });
      return;
    }

    res.status(201).json(campaign);
  });

  // "Define it once, apply it to every link": copies chosen parts of THIS campaign's conversation onto the other campaigns of the client.
  // Name, trigger, suffix, active flag and schedule of the targets are never touched (src/campaignSync.ts). `dryRun` only reports the plan.
  app.post('/api/campaigns/:id/apply-to-others', requireWritableClient, (req, res) => {
    const source = storage.getCampaigns().find((campaign) => campaign.id === String(req.params.id));
    if (!source) {
      res.status(404).json({ error: 'קמפיין לא נמצא' });
      return;
    }
    const sections = parseCampaignSyncSections(req.body?.sections);
    if (!sections.length) {
      res.status(400).json({ error: 'בחרו לפחות חלק אחד להחלה.' });
      return;
    }
    const wanted = Array.isArray(req.body?.targetIds) ? new Set((req.body.targetIds as unknown[]).map(String)) : null;
    const sourceConversation = storage.getCampaignConversationSettings(source);
    if (rejectOversizedButtonIds(sourceConversation, res)) return;

    const plan: Array<{ id: string; name: string; after: CampaignConversationSettings; changed: ReturnType<typeof changedSyncSections> }> = [];
    for (const target of storage.getCampaigns()) {
      if (target.id === source.id) continue;
      if (wanted && !wanted.has(target.id)) continue;
      const before = storage.getCampaignConversationSettings(target);
      const after = conversationSettings(mergeSyncSections(before, sourceConversation, sections), before);
      const cycleError = autoAdvanceCycleError(after);
      if (cycleError) {
        res.status(400).json({ error: `${cycleError} (בקמפיין "${target.name}". שום קמפיין לא עודכן.)` });
        return;
      }
      plan.push({ id: target.id, name: target.name, after, changed: changedSyncSections(before, after, sections) });
    }
    const targets = plan.map((item) => ({
      id: item.id,
      name: item.name,
      changedSections: item.changed,
      activeConversations: conversationState.countByCampaign(item.id),
    }));
    const sectionLabels = Object.fromEntries(sections.map((section) => [section, CAMPAIGN_SYNC_SECTIONS[section].label]));
    if (req.body?.dryRun === true) {
      res.json({ dryRun: true, sections, sectionLabels, targets });
      return;
    }

    const toWrite = plan.filter((item) => item.changed.length > 0);
    // One write for all of them: either every changed campaign is updated or (on a validation error above) none.
    storage.updateCampaignsBatch(toWrite.map((item) => ({ id: item.id, patch: { conversation: item.after } })));
    let endedConversations = 0;
    if (req.body?.endActiveConversations === true) {
      for (const item of toWrite) endedConversations += conversationState.removeByCampaign(item.id);
    }
    res.json({ ok: true, sections, updated: toWrite.length, unchanged: plan.length - toWrite.length, endedConversations, targets });
  });

  app.put('/api/campaigns/:id', requireWritableClient, async (req, res) => {
    const { name, triggerType, triggerPhrase, basePhrase, referrerName, active, startAt, endAt, conversation, twilio } =
      req.body as Partial<Campaign>;
    const contactNameSuffix = req.body?.contactNameSuffix;
    const existing = storage.getCampaigns().find((campaign) => campaign.id === String(req.params.id));
    if (!existing) {
      res.status(404).json({ error: 'קמפיין לא נמצא' });
      return;
    }

    if (rejectOversizedButtonIds(conversation, res)) return;
    const patch: Partial<Omit<Campaign, 'id'>> = {};

    if (name?.trim()) patch.name = name.trim();
    if (typeof active === 'boolean') patch.active = active;
    if (startAt && endAt && new Date(startAt).getTime() >= new Date(endAt).getTime()) {
      res.status(400).json({ error: 'שעת הסיום חייבת להיות אחרי שעת ההתחלה' });
      return;
    }
    const capabilities = getClientCapabilities(storage);
    if (capabilities.serviceExpiresAt) {
      const expiry = new Date(capabilities.serviceExpiresAt).getTime();
      const campaignEnd = endAt ? new Date(endAt).getTime() : expiry;
      if (!Number.isNaN(expiry) && campaignEnd > expiry) {
        res.status(400).json({ error: 'זמן סיום הקמפיין חייב להיות בתוך תקופת הפעילות של הלקוח.' });
        return;
      }
    }
    if ('startAt' in req.body) patch.startAt = typeof startAt === 'string' && startAt ? startAt : undefined;
    if ('endAt' in req.body) patch.endAt = typeof endAt === 'string' && endAt ? endAt : undefined;
    if ('conversation' in req.body) {
      const defaults = storage.getCampaignConversationSettings(existing);
      patch.conversation = conversationSettings(conversation, defaults);
      const cycleError = autoAdvanceCycleError(patch.conversation);
      if (cycleError) { res.status(400).json({ error: cycleError }); return; }
    }
    if ('twilio' in req.body) {
      patch.twilio = campaignTwilioSettings(twilio);
    }

    if (triggerType === 1) {
      patch.triggerType = 1;
      if (triggerPhrase?.trim()) {
        patch.triggerPhrase = triggerPhrase.trim();
        patch.suffix = campaignContactSuffix(
          contactNameSuffix,
          existing.triggerType === 1 ? existing.suffix : storage.getAdminSettings().botSuffix,
        );
        patch.basePhrase = undefined;
        patch.referrerName = undefined;
      }
    } else if (triggerType === 2) {
      if (!basePhrase?.trim()) { res.status(400).json({ error: 'משפט הטריגר חסר' }); return; }
      if (!referrerName?.trim()) { res.status(400).json({ error: 'שם הממליץ חובה לטיפוס 2' }); return; }
      const basePhraseVal = basePhrase.trim();
      const refName = referrerName.trim();
      patch.triggerType = 2;
      patch.basePhrase = basePhraseVal;
      patch.referrerName = refName;
      patch.triggerPhrase = `${basePhraseVal} ${storage.getAdminSettings().referralPrefix}${refName}`;
      patch.suffix = ` - (${refName})`;
    }

    const resultingActive = patch.active ?? existing.active;
    const resultingEndAt = Object.prototype.hasOwnProperty.call(patch, 'endAt') ? patch.endAt : existing.endAt;
    const resultingTrigger = patch.triggerPhrase ?? existing.triggerPhrase;
    let triggerAvailability: MetaTriggerVerification = { ok: true, status: 200 };
    if (campaignWouldReserveTrigger(resultingActive, resultingEndAt)) {
      triggerAvailability = await verifyMetaTriggerBeforeActivation(resultingTrigger, existing.id);
      if (!triggerAvailability.ok) {
        res.status(triggerAvailability.status).json({ error: triggerAvailability.error, code: triggerAvailability.code });
        return;
      }
    }

    const updated = storage.updateCampaign(String(req.params.id), patch);
    if (!updated) {
      res.status(404).json({ error: 'קמפיין לא נמצא' });
      return;
    }
    // The dashboard asks the user explicitly ("end this campaign's active
    // conversations?") when they change the decision flow. We honour that choice
    // as sent — no server-side heuristic about whether the change was "material".
    let endedConversations = 0;
    if (req.body?.endActiveConversations === true) {
      endedConversations = conversationState.removeByCampaign(existing.id);
    }
    res.json({ ...withMetaTriggerWarning(updated, triggerAvailability), endedConversations });
  });

  app.delete('/api/campaigns/:id', requireWritableClient, (req, res) => {
    const id = String(req.params.id);
    // Delete first; only detach live conversations if the campaign was actually
    // removed. The reverse order can strand active conversations when the delete
    // then fails — damage with no benefit.
    const ok = storage.deleteCampaign(id);
    const conversations = ok ? conversationState.removeByCampaign(id) : 0;
    res.json({ ok, conversations });
  });

  app.get('/api/campaigns/:id/dry-run', (req, res) => {
    const campaign = storage.getCampaigns().find((item) => item.id === req.params.id);
    if (!campaign) {
      res.status(404).json({ error: 'קמפיין לא נמצא' });
      return;
    }
    res.json(buildCampaignDryRun(campaign, storage));
  });

  app.patch('/api/campaigns/:id/toggle', requireWritableClient, async (req, res) => {
    const current = storage.getCampaigns().find((campaign) => campaign.id === String(req.params.id));
    if (!current) {
      res.status(404).json({ error: 'קמפיין לא נמצא' });
      return;
    }
    let triggerAvailability: MetaTriggerVerification = { ok: true, status: 200 };
    if (!current.active && campaignWouldReserveTrigger(true, current.endAt)) {
      triggerAvailability = await verifyMetaTriggerBeforeActivation(current.triggerPhrase, current.id);
      if (!triggerAvailability.ok) {
        res.status(triggerAvailability.status).json({ error: triggerAvailability.error, code: triggerAvailability.code });
        return;
      }
    }
    const updated = storage.toggleCampaign(String(req.params.id));
    if (!updated) {
      res.status(404).json({ error: 'קמפיין לא נמצא' });
      return;
    }
    res.json(withMetaTriggerWarning(updated, triggerAvailability));
  });

  // ─────────────────────────────────────────────────────────────────────────

  app.get('/', (_req, res) => {
    if (publicSiteEnabled) {
      res.sendFile(path.join(sitePublicDir, 'index.html'));
      return;
    }
    res.redirect('/owner/');
  });
  if (publicSiteEnabled) {
    app.get('/privacy', (_req, res) => {
      res.sendFile(path.join(sitePublicDir, 'privacy.html'));
    });
    app.get('/terms', (_req, res) => {
      res.sendFile(path.join(sitePublicDir, 'terms.html'));
    });
    app.get('/data-deletion', (_req, res) => {
      res.sendFile(path.join(sitePublicDir, 'data-deletion.html'));
    });
    app.get(['/rss/shayleshay-bereshit-pending.xml', '/shayleshay-bereshit-pending.xml'], (_req, res) => {
      res.type('application/rss+xml');
      res.sendFile(path.join(sitePublicDir, 'shayleshay-bereshit-pending.xml'));
    });
    app.use('/site-assets', express.static(path.join(sitePublicDir, 'assets')));
  }
  app.get('/client', access.requireClient, (_req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });
  app.get('/client/', access.requireClient, (_req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });
  app.use('/client', access.requireClient, express.static(publicDir));

  const listeningServer = app.listen(config.ADMIN_PORT, () => {
    console.log(`🖥️  Admin dashboard → http://localhost:${config.ADMIN_PORT}`);
  });
  // The status forwarder is a timer owned by this server: it must stop when the server closes
  // (the rest of the background workers created in here are a separate shutdown item).
  listeningServer.once('close', () => { clearInterval(statusDrainTimer); clearInterval(staleMetaSmbSyncTimer); clearInterval(connectLinkRateLimitSweepTimer); deliveryRecoveryBus.off('released', onDeliveryRecoveryReleased); deliveryRecoveryBus.off('superseded', onDeliveryRecoverySuperseded); deliveryRecoveryBus.off('inboxAmbiguousSuperseded', onInboxAmbiguousSuperseded); });
  return listeningServer;
}
