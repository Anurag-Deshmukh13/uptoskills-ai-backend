/**
 * Server-authoritative conversation ownership, anonymous public token handling,
 * retention/expiry rules, and persistent clarification-state helpers (M1).
 */

import http from 'http';
import { isInternOpsRole } from './rbac';
import { ClarificationStatePayload } from './ragClient';
import {
  ANON_CONVERSATION_COOKIE_NAME,
  cleanString,
  generateSessionToken,
  hashSessionToken,
  parseCookies
} from './security';

export const MAX_CONTEXT_HISTORY_TURNS = 6;
export const MAX_CONTEXT_HISTORY_FETCH_MESSAGES = MAX_CONTEXT_HISTORY_TURNS * 4;
export const DEFAULT_EXPIRY_CLEANUP_INTERVAL_MS = 60_000;
export const DEFAULT_EXPIRY_CLEANUP_BATCH_SIZE = 200;

export interface ConversationCaller {
  owner: ConversationOwner;
  session?: any;
  setCookie?: string;
}

export function canCallerAccessInternOps(caller: Pick<ConversationCaller, 'session'>): boolean {
  const session = caller.session;
  return Boolean(session && isInternOpsRole(session.role) && session.emailVerified === true);
}

export type ConversationAccessDenial = {
  statusCode: 401 | 403;
  code: 'authentication_required' | 'forbidden' | 'email_not_verified';
  error: string;
};

/**
 * Enforces current role and email verification whenever an `interns_os`
 * conversation is read, listed, modified, reset, deleted, or chatted in.
 */
export function verifyConversationScopeAccess(
  assistantType: string,
  caller: Pick<ConversationCaller, 'session'>
): ConversationAccessDenial | null {
  if (assistantType !== 'interns_os') {
    return null;
  }
  const session = caller.session;
  if (!session) {
    return {
      statusCode: 401,
      code: 'authentication_required',
      error: 'Authentication is required for Interns OS conversations.'
    };
  }
  if (!isInternOpsRole(session.role)) {
    return {
      statusCode: 403,
      code: 'forbidden',
      error: 'You are not authorized to access Interns OS conversations.'
    };
  }
  if (session.emailVerified !== true) {
    return {
      statusCode: 403,
      code: 'email_not_verified',
      error: 'Verified email address is required to access Interns OS conversations.'
    };
  }
  return null;
}

/**
 * Selects up to `maxTurns` complete conversation turns (ordered oldest to newest)
 * from chronological message history. Each user message starts a new turn and any
 * subsequent assistant responses attach to that turn, so 6 standard Q&A exchanges
 * keep all 12 messages without splitting a pair.
 */
export function selectRecentConversationTurns<T extends { role: 'user' | 'assistant'; content: string }>(
  chronologicalMessages: T[],
  maxTurns = MAX_CONTEXT_HISTORY_TURNS
): T[] {
  if (!chronologicalMessages.length || maxTurns <= 0) return [];
  const turns: T[][] = [];
  for (const msg of chronologicalMessages) {
    if (msg.role === 'user' || turns.length === 0) {
      turns.push([msg]);
    } else {
      turns[turns.length - 1].push(msg);
    }
  }
  return turns.slice(-maxTurns).flat();
}

const DEFAULT_AUTH_CONVERSATION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const DEFAULT_ANON_CONVERSATION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export type ConversationOwner =
  | { kind: 'user'; userId: string }
  | { kind: 'anonymous'; tokenHash: string; rawToken?: string; isNew?: boolean };

export function defaultClarificationState(): ClarificationStatePayload {
  return {
    pending: false,
    reason: null,
    candidate_domains: [],
    candidate_record_ids: [],
    original_query: null,
    clarification_turns: 0
  };
}

function parseJsonStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  }
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
      }
    } catch {
      return [];
    }
  }
  return [];
}

export function extractClarificationStateFromRow(row: Record<string, any> | null | undefined): ClarificationStatePayload {
  if (!row) return defaultClarificationState();
  const pending = row.clarification_pending === true;
  const turnsRaw = Number(row.clarification_turns ?? 0);
  return {
    pending,
    reason: typeof row.clarification_reason === 'string' && row.clarification_reason.trim()
      ? row.clarification_reason
      : null,
    candidate_domains: parseJsonStringList(row.clarification_candidate_domains),
    candidate_record_ids: parseJsonStringList(row.clarification_candidate_record_ids),
    original_query: typeof row.clarification_original_query === 'string' && row.clarification_original_query.trim()
      ? row.clarification_original_query
      : null,
    clarification_turns: Number.isFinite(turnsRaw) && turnsRaw >= 0 ? Math.floor(turnsRaw) : 0
  };
}

export function serializeConversationRow(row: Record<string, any>) {
  const clarificationState = extractClarificationStateFromRow(row);
  return {
    id: row.id,
    user_id: row.user_id ?? null,
    is_anonymous: !row.user_id,
    assistant_type: row.assistant_type,
    title: row.title ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_activity_at: row.last_activity_at ?? row.updated_at,
    expires_at: row.expires_at ?? null,
    clarification_state: clarificationState
  };
}

export function resolveConversationTtlMs(
  isAnonymous: boolean,
  overrides?: { authTtlMs?: number; anonymousTtlMs?: number }
): number {
  if (isAnonymous) {
    const override = overrides?.anonymousTtlMs;
    if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
      return Math.floor(override);
    }
    const envVal = Number(process.env.ANONYMOUS_CONVERSATION_TTL_MS);
    if (Number.isFinite(envVal) && envVal > 0) {
      return Math.floor(envVal);
    }
    return DEFAULT_ANON_CONVERSATION_TTL_MS;
  }

  const override = overrides?.authTtlMs;
  if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  const envVal = Number(process.env.CONVERSATION_TTL_MS);
  if (Number.isFinite(envVal) && envVal > 0) {
    return Math.floor(envVal);
  }
  return DEFAULT_AUTH_CONVERSATION_TTL_MS;
}

export function computeConversationExpiresAt(
  isAnonymous: boolean,
  overrides?: { authTtlMs?: number; anonymousTtlMs?: number }
): Date {
  return new Date(Date.now() + resolveConversationTtlMs(isAnonymous, overrides));
}

export function cleanTitleFromPrompt(content: string): string {
  const collapsed = content.replace(/\s+/g, ' ').trim();
  if (!collapsed) return 'New conversation';
  return collapsed.length > 80 ? `${collapsed.slice(0, 77).trimEnd()}...` : collapsed;
}

export function readAnonymousConversationToken(req: http.IncomingMessage): string | null {
  const headerRaw = req.headers['x-anonymous-conversation-token'];
  if (typeof headerRaw === 'string') {
    const cleaned = cleanString(headerRaw, 256, 24);
    if (cleaned) return cleaned;
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieRaw = cookies[ANON_CONVERSATION_COOKIE_NAME];
  return cleanString(cookieRaw, 256, 24);
}

export function mintAnonymousConversationToken(): { rawToken: string; tokenHash: string } {
  const rawToken = `anon_${generateSessionToken()}`;
  return {
    rawToken,
    tokenHash: hashSessionToken(rawToken)
  };
}

export function buildOwnerPredicate(
  owner: ConversationOwner,
  startIndex = 1,
  includeExpiryCheck = true
): { clause: string; params: unknown[]; nextIndex: number } {
  const expiryClause = includeExpiryCheck ? ' AND (expires_at IS NULL OR expires_at > NOW())' : '';
  if (owner.kind === 'user') {
    return {
      clause: `user_id = $${startIndex}${expiryClause}`,
      params: [owner.userId],
      nextIndex: startIndex + 1
    };
  }
  return {
    clause: `anonymous_token_hash = $${startIndex} AND user_id IS NULL AND assistant_type = 'public'${expiryClause}`,
    params: [owner.tokenHash],
    nextIndex: startIndex + 1
  };
}

interface CleanupTracker {
  lastRunAt: number;
  running: boolean;
}

const cleanupTrackers = new WeakMap<object, CleanupTracker>();

export async function purgeExpiredConversationsBatch(
  pool: { query: (sql: string, params?: unknown[]) => Promise<any> },
  options: { batchSize?: number; minIntervalMs?: number; force?: boolean } = {}
): Promise<number> {
  const batchSize = Math.max(1, Math.min(1000, Math.floor(options.batchSize ?? DEFAULT_EXPIRY_CLEANUP_BATCH_SIZE)));
  const minIntervalMs = Math.max(0, Math.floor(options.minIntervalMs ?? DEFAULT_EXPIRY_CLEANUP_INTERVAL_MS));

  let tracker = cleanupTrackers.get(pool);
  if (!tracker) {
    tracker = { lastRunAt: 0, running: false };
    cleanupTrackers.set(pool, tracker);
  }

  const now = Date.now();
  if (!options.force) {
    if (tracker.running) return 0;
    if (minIntervalMs > 0 && now - tracker.lastRunAt < minIntervalMs) {
      return 0;
    }
  }

  tracker.running = true;
  tracker.lastRunAt = now;
  try {
    const res = await pool.query(
      `WITH expired AS (
         SELECT id
         FROM conversations
         WHERE expires_at IS NOT NULL
           AND expires_at <= NOW()
         LIMIT $1
       )
       DELETE FROM conversations c
       USING expired e
       WHERE c.id = e.id`,
      [batchSize]
    );
    return Number(res?.rowCount ?? 0);
  } finally {
    tracker.running = false;
  }
}

export function scheduleThrottledExpiredConversationPurge(
  pool: { query: (sql: string, params?: unknown[]) => Promise<any> },
  options: { batchSize?: number; minIntervalMs?: number } = {}
): void {
  void purgeExpiredConversationsBatch(pool, options).catch(() => {
    // Bounded background cleanup failure must not fail active user requests;
    // expiry predicates still block expired reads/mutations immediately.
  });
}
