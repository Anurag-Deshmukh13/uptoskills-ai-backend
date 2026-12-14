/**
 * Real REST API Server for UpToSkills & UpToSkills Interns OS.
 *
 * Provides:
 * - PostgreSQL integration with automatic schema migration
 * - Health and diagnostic telemetry endpoints
 * - Authentication and role-aware authorization (/api/auth/*)
 * - Intern tasks and proof submissions
 * - Server-side, provider-independent AI gateway (/api/ai/*)
 *
 * Security notes:
 * - Passwords use scrypt with per-user salts. Legacy toy hashes are verified
 *   once and transparently upgraded on successful login.
 * - Session tokens are cryptographically random and stored hashed at rest.
 * - CORS is allowlist-only. JSON bodies and all API routes are rate limited.
 * - Provider API keys never leave the server.
 */

import http from 'http';
import { postgresService } from './db/postgres';
export { postgresService } from './db/postgres';
import { AIRouter, createDefaultAIRouter } from './ai/router';
import {
  CanonicalRole,
  isAdminRole,
  isInternOpsRole,
  isPrivilegedSignupRole,
  normalizeCanonicalRole,
  normalizeProvisionableRole
} from './rbac';
import {
  HttpPythonRagClient,
  PythonRagClient,
  PythonRagUnavailableError
} from './ragClient';
import {
  HttpError,
  RateLimiter,
  applySecurityHeaders,
  cleanString,
  generateId,
  generateSessionToken,
  buildSessionCookie,
  buildAnonConversationCookie,
  clearSessionCookie,
  getClientIp,
  getCorsHeaders,
  hashPassword,
  hashSessionToken,
  isCookieOriginAuthorized,
  isHttpUrl,
  isValidEmail,
  normalizeEmail,
  parseCookies,
  readJsonBody,
  SESSION_COOKIE_NAME,
  ANON_CONVERSATION_COOKIE_NAME,
  verifyPassword
} from './security';
import {
  ConversationCaller,
  ConversationOwner,
  MAX_CONTEXT_HISTORY_FETCH_MESSAGES,
  MAX_CONTEXT_HISTORY_TURNS,
  buildOwnerPredicate,
  canCallerAccessInternOps,
  cleanTitleFromPrompt,
  computeConversationExpiresAt,
  defaultClarificationState,
  extractClarificationStateFromRow,
  mintAnonymousConversationToken,
  readAnonymousConversationToken,
  resolveConversationTtlMs,
  scheduleThrottledExpiredConversationPurge,
  selectRecentConversationTurns,
  serializeConversationRow,
  verifyConversationScopeAccess
} from './conversations';

const PORT = parseInt(process.env.PORT || '5000', 10);

const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MS) > 0
  ? Number(process.env.SESSION_TTL_MS)
  : 7 * 24 * 60 * 60 * 1000;

// In-memory fallback database for server-side persistence when PostgreSQL is not configured.
interface ServerState {
  users: Map<string, any>;
  sessions: Map<string, any>;
  tasks: Map<string, any>;
  passwordResetTokens: Map<string, any>;
  emailVerificationTokens: Map<string, any>;
  internProvisioningTokens: Map<string, any>;
  certificates: Map<string, any>;
  applications: Map<string, any>;
  inquiries: Map<string, any>;
  requests: Map<string, any>;
  competitions: Map<string, any>;
}

const state: ServerState = {
  users: new Map(),
  sessions: new Map(),
  tasks: new Map(),
  passwordResetTokens: new Map(),
  emailVerificationTokens: new Map(),
  internProvisioningTokens: new Map(),
  certificates: new Map(),
  applications: new Map(),
  inquiries: new Map(),
  requests: new Map(),
  competitions: new Map()
};

// Module-level limiters survive across requests but are scoped per server process.
const globalLimiter = new RateLimiter();
const authLimiter = new RateLimiter();
const aiLimiter = new RateLimiter();

// Keep production authentication limits strict while isolating integration tests.
const AUTH_RATE_LIMIT = process.env.NODE_ENV === 'test' ? 1000 : 20;

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  data: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  if (res.headersSent) return;
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function sessionForClient(session: any, rawToken?: string): any {
  if (!session) return null;
  const { token: _storedToken, ...rest } = session;
  return rawToken ? { ...rest, token: rawToken } : rest;
}

async function resolveSession(rawToken: string): Promise<any | null> {
  if (!rawToken || typeof rawToken !== 'string') return null;

  const tokenHash = hashSessionToken(rawToken);
  let session = state.sessions.get(tokenHash);

  if (!session) {
    const rows = await postgresService.query(
      `SELECT
         s.*,
         u.role AS current_role,
         u.name AS current_name,
         u.email AS current_email,
         u.intern_id AS current_intern_id,
         u.email_verified AS current_email_verified
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = $1
         AND s.expires_at > NOW()`,
      [tokenHash]
    );
    if (rows?.length) session = rows[0];
  }

  // Normalize PostgreSQL snake_case fields to the backend's camelCase format.
  if (session && !session.userId && session.user_id) {
    const {
      user_id,
      intern_id,
      expires_at,
      current_role,
      current_name,
      current_email,
      current_intern_id,
      current_email_verified,
      ...rest
    } = session;

    session = {
      ...rest,
      userId: user_id,
      role: current_role ?? rest.role,
      name: current_name ?? rest.name,
      email: current_email ?? rest.email,
      internId: current_intern_id ?? intern_id,
      emailVerified: Boolean(current_email_verified ?? rest.email_verified ?? false),
      expiresAt: expires_at
    };
  }

  const expiry = session?.expiresAt ?? session?.expires_at;
  if (!session || !Number.isFinite(Date.parse(expiry)) || Date.parse(expiry) <= Date.now()) {
    state.sessions.delete(tokenHash);
    if (session) {
      await postgresService.query('DELETE FROM sessions WHERE token = $1', [tokenHash]);
    }
    return null;
  }

  // Synchronize live authoritative user role/emailVerified/internId from users store.
  const userId = String(session.userId || '').trim();
  const memUser = state.users.get(userId);
  if (memUser) {
    const canonicalRole = normalizeCanonicalRole(memUser.role);
    if (!canonicalRole) {
      state.sessions.delete(tokenHash);
      return null;
    }
    session = {
      ...session,
      role: canonicalRole,
      name: memUser.name ?? session.name,
      email: memUser.email ?? session.email,
      internId: memUser.internId ?? memUser.intern_id ?? undefined,
      emailVerified: Boolean(memUser.emailVerified ?? memUser.email_verified ?? false)
    };
  } else {
    const canonicalRole = normalizeCanonicalRole(session.role);
    if (!canonicalRole) {
      state.sessions.delete(tokenHash);
      await postgresService.query('DELETE FROM sessions WHERE token = $1', [tokenHash]);
      return null;
    }
    session = {
      ...session,
      role: canonicalRole,
      emailVerified: Boolean(session.emailVerified ?? session.email_verified ?? false)
    };
  }

  return session;
}

function bearerToken(req: http.IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function authToken(req: http.IncomingMessage): string | null {
  const bearer = bearerToken(req);
  if (bearer) return bearer;
  const cookies = parseCookies(req.headers.cookie);
  return cookies[SESSION_COOKIE_NAME] || null;
}

function userPublic(user: any): any {
  if (!user) return null;
  const { password_hash, passwordHash, ...rest } = user;
  return rest;
}

function normalizeChatMessages(raw: unknown): Array<{ role: 'user' | 'assistant'; content: string }> {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HttpError(400, 'messages must be a non-empty array.', 'invalid_messages');
  }
  if (raw.length > 20) {
    throw new HttpError(400, 'At most 20 conversation messages are allowed.', 'too_many_messages');
  }

  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  let totalChars = 0;

  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      throw new HttpError(400, 'Each message must be an object.', 'invalid_message');
    }
    const role = (item as any).role;
    const content = (item as any).content;
    if (role !== 'user' && role !== 'assistant') {
      throw new HttpError(400, 'Message role must be "user" or "assistant".', 'invalid_message_role');
    }
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new HttpError(400, 'Message content must be a non-empty string.', 'invalid_message_content');
    }
    if (content.length > 6000) {
      throw new HttpError(400, 'Each message must be 6000 characters or fewer.', 'message_too_long');
    }
    totalChars += content.length;
    messages.push({ role, content: content.trim() });
  }

  if (totalChars > 24000) {
    throw new HttpError(400, 'Conversation is too long.', 'conversation_too_long');
  }
  if (messages[messages.length - 1].role !== 'user') {
    throw new HttpError(400, 'The final message must be from the user.', 'last_message_not_user');
  }

  return messages;
}

const FORBIDDEN_AI_CHAT_FIELDS = [
  'evidence',
  'userId',
  'user_id',
  'ownerUserId',
  'owner_user_id',
  'role',
  'roles',
  'authVerified',
  'auth_verified',
  'authScope',
  'auth_scope',
  'internId',
  'intern_id',
  'trustedAuthContext',
  'trusted_auth_context',
  'history',
  'conversationHistory',
  'conversation_history',
  'clarificationState',
  'clarification_state',
  'pendingClarification',
  'pending_clarification',
  'effectiveQuery',
  'effective_query',
  'resolvedFromContext',
  'resolved_from_context',
] as const;

const INTERN_ID_REGEX = /^INT-[A-Z0-9-]{4,32}$/;

export interface SeedUserInput {
  id?: string;
  name: string;
  email: string;
  password: string;
  role: CanonicalRole;
  internId?: string;
  emailVerified?: boolean;
}

export interface ServerOptions {
  aiRouter?: AIRouter;
  pythonRagClient?: PythonRagClient;
  seedUsers?: SeedUserInput[];
  conversationTtlMs?: number;
  anonymousConversationTtlMs?: number;
  expiryCleanupIntervalMs?: number;
  onEmailVerificationToken?: (info: { userId: string; email: string; token: string }) => void;
  onPasswordResetToken?: (info: { userId: string; email: string; token: string }) => void;
}

export function createServer(options: ServerOptions = {}): http.Server {
  const aiRouter = options.aiRouter ?? createDefaultAIRouter();
  const pythonRagClient = options.pythonRagClient ?? new HttpPythonRagClient();
  const inFlightIdempotentChats = new Map<string, Promise<Record<string, unknown>>>();

  if (options.seedUsers && options.seedUsers.length > 0) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('Test seedUsers option cannot be used in production.');
    }
    for (const seed of options.seedUsers) {
      const canonicalRole = normalizeCanonicalRole(seed.role);
      if (!canonicalRole) {
        throw new Error(`Invalid seed user role: ${String(seed.role)}`);
      }
      const cleanEmail = normalizeEmail(seed.email);
      const userId = seed.id || generateId('usr');
      const internId =
        seed.internId ||
        (isInternOpsRole(canonicalRole) ? `INT-${userId.slice(4, 16).toUpperCase()}` : undefined);
      state.users.set(userId, {
        id: userId,
        name: seed.name,
        email: cleanEmail,
        passwordHash: hashPassword(seed.password),
        role: canonicalRole,
        internId,
        emailVerified: seed.emailVerified ?? true,
        coins: 0,
        xp: 0,
        profileProgress: 100,
        createdAt: new Date().toISOString()
      });
    }
  }

  const server = http.createServer(async (req, res) => {
    applySecurityHeaders(res);
    const corsHeaders = getCorsHeaders(req.headers.origin);
    for (const [key, value] of Object.entries(corsHeaders)) {
      res.setHeader(key, value);
    }

    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    const pathname = parsedUrl.pathname || '/';
    const method = req.method || 'GET';

    try {
      // CORS preflight. A disallowed origin receives no allow header.
      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const ip = getClientIp(req);
      const globalLimit = globalLimiter.check(`global:${ip}`, 240, 60_000);
      if (!globalLimit.allowed) {
        return sendJson(res, 429, {
          success: false,
          error: 'Too many requests. Please retry shortly.',
          code: 'rate_limited'
        }, { 'Retry-After': String(globalLimit.retryAfterSeconds) });
      }

      // Enforce Origin / Sec-Fetch-Site CSRF protection on cookie-authenticated mutations.
      const reqBearer = bearerToken(req);
      const reqCookies = parseCookies(req.headers.cookie);
      const hasCookieAuth =
        (!reqBearer && Boolean(reqCookies[SESSION_COOKIE_NAME])) ||
        (!req.headers['x-anonymous-conversation-token'] && Boolean(reqCookies[ANON_CONVERSATION_COOKIE_NAME]));
      if (
        hasCookieAuth &&
        ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method) &&
        !isCookieOriginAuthorized(req)
      ) {
        return sendJson(res, 403, {
          success: false,
          error: 'Cross-site request blocked by CSRF protection.',
          code: 'csrf_forbidden'
        });
      }

      const issueEmailVerification = async (userId: string, email: string): Promise<void> => {
        const rawVerifyToken = `emv_${generateSessionToken()}`;
        const verifyHash = hashSessionToken(rawVerifyToken);
        const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
        for (const [k, rec] of state.emailVerificationTokens.entries()) {
          if (rec.userId === userId) state.emailVerificationTokens.delete(k);
        }
        await postgresService.query('DELETE FROM email_verification_tokens WHERE user_id = $1', [userId]);
        state.emailVerificationTokens.set(verifyHash, {
          token: verifyHash,
          userId,
          expiresAt,
          used: false
        });
        await postgresService.query(
          'INSERT INTO email_verification_tokens (token, user_id, expires_at) VALUES ($1, $2, $3)',
          [verifyHash, userId, expiresAt]
        );
        options.onEmailVerificationToken?.({ userId, email, token: rawVerifyToken });
      };

      const requireInternOpsSession = async (
        forbiddenMessage: string
      ): Promise<any | null> => {
        const token = authToken(req);
        if (!token) {
          sendJson(res, 401, { success: false, error: 'Unauthorized: No token provided.' });
          return null;
        }
        const session = await resolveSession(token);
        if (!session) {
          sendJson(res, 401, { success: false, error: 'Invalid or expired session token.' });
          return null;
        }
        if (!isInternOpsRole(session.role)) {
          sendJson(res, 403, { success: false, error: forbiddenMessage, code: 'forbidden' });
          return null;
        }
        if (session.emailVerified !== true) {
          sendJson(res, 403, {
            success: false,
            error: 'Verified email address is required for Interns OS access.',
            code: 'email_not_verified'
          });
          return null;
        }
        return session;
      };

      const requireVerifiedAdminSession = async (): Promise<any | null> => {
        const token = authToken(req);
        if (!token) {
          sendJson(res, 401, { success: false, error: 'Authentication required.' });
          return null;
        }
        const session = await resolveSession(token);
        if (!session) {
          sendJson(res, 401, { success: false, error: 'Invalid or expired session.' });
          return null;
        }
        if (!isAdminRole(session.role)) {
          sendJson(res, 403, { success: false, error: 'Administrator access required.', code: 'forbidden' });
          return null;
        }
        if (session.emailVerified !== true) {
          sendJson(res, 403, {
            success: false,
            error: 'Verified email address is required for administrator actions.',
            code: 'email_not_verified'
          });
          return null;
        }
        return session;
      };

      const resolveConversationCaller = async (cfg: {
        allowAnonymousPublic?: boolean;
        mintAnonymousIfMissing?: boolean;
        assistantRequested?: unknown;
      } = {}): Promise<{ owner: ConversationOwner; session?: any; setCookie?: string } | null> => {
        const token = authToken(req);
        if (token) {
          const session = await resolveSession(token);
          if (!session) {
            sendJson(res, 401, {
              success: false,
              error: 'Invalid or expired session.'
            });
            return null;
          }
          return {
            owner: { kind: 'user', userId: String(session.userId) },
            session
          };
        }

        if (!cfg.allowAnonymousPublic || cfg.assistantRequested === 'interns_os') {
          sendJson(res, 401, {
            success: false,
            error: 'Authentication required.'
          });
          return null;
        }

        const existingAnon = readAnonymousConversationToken(req);
        if (existingAnon) {
          return {
            owner: {
              kind: 'anonymous',
              tokenHash: hashSessionToken(existingAnon),
              rawToken: existingAnon,
              isNew: false
            }
          };
        }

        if (cfg.mintAnonymousIfMissing) {
          const minted = mintAnonymousConversationToken();
          const maxAgeSec = Math.floor(
            resolveConversationTtlMs(true, {
              authTtlMs: options.conversationTtlMs,
              anonymousTtlMs: options.anonymousConversationTtlMs
            }) / 1000
          );
          return {
            owner: {
              kind: 'anonymous',
              tokenHash: minted.tokenHash,
              rawToken: minted.rawToken,
              isNew: true
            },
            setCookie: buildAnonConversationCookie(minted.rawToken, maxAgeSec)
          };
        }

        sendJson(res, 401, {
          success: false,
          error: 'Authentication required.'
        });
        return null;
      };

      const authorizeOwnedConversation = async (
        db: { query: (sql: string, params?: unknown[]) => Promise<any> },
        conversationId: string,
        caller: ConversationCaller,
        opts: { expectedAssistant?: 'public' | 'interns_os'; forUpdate?: boolean } = {}
      ): Promise<Record<string, any> | null> => {
        const ownerWhere = buildOwnerPredicate(caller.owner, 2, true);
        const params: unknown[] = [conversationId, ...ownerWhere.params];
        let assistantClause = '';
        if (opts.expectedAssistant) {
          assistantClause = ` AND assistant_type = $${ownerWhere.nextIndex}`;
          params.push(opts.expectedAssistant);
        }
        const lockClause = opts.forUpdate ? ' FOR UPDATE' : '';
        const convRes = await db.query(
          `SELECT id, user_id, assistant_type, title, created_at, updated_at, last_activity_at, expires_at,
                  clarification_pending, clarification_reason, clarification_candidate_domains,
                  clarification_candidate_record_ids, clarification_original_query, clarification_turns
           FROM conversations
           WHERE id = $1
             AND ${ownerWhere.clause}${assistantClause}${lockClause}`,
          params
        );
        if (convRes.rows.length === 0) {
          return null;
        }
        const row = convRes.rows[0];
        const scopeDenial = verifyConversationScopeAccess(row.assistant_type, caller);
        if (scopeDenial) {
          throw new HttpError(scopeDenial.statusCode, scopeDenial.error, scopeDenial.code);
        }
        return row;
      };

      // 1. Health & PostgreSQL Status Check
      if (pathname === '/api/health' || pathname === '/api/status') {
        const pgStatus = await postgresService.checkConnection();
        return sendJson(res, 200, {
          status: 'online',
          uptime: process.uptime(),
          timestamp: new Date().toISOString(),
          database: {
            driver: pgStatus.driver,
            connectedToPostgres: pgStatus.connected,
            databaseUrlConfigured: pgStatus.databaseUrlConfigured,
            latencyMs: pgStatus.latencyMs,
            error: pgStatus.error ? 'PostgreSQL unavailable' : undefined
          },
          counts: {
            users: state.users.size,
            sessions: state.sessions.size,
            tasks: state.tasks.size
          }
        });
      }


      // Conversation Management: list the user's or anonymous caller's active conversations
      if (pathname === '/api/conversations' && method === 'GET') {
        const caller = await resolveConversationCaller({ allowAnonymousPublic: true });
        if (!caller) return;

        // 2. Validate pagination parameters
        const limitParam = parsedUrl.searchParams.get('limit');
        const offsetParam = parsedUrl.searchParams.get('offset');
        const assistantFilter = parsedUrl.searchParams.get('assistantType');

        const limit = limitParam === null ? 20 : Number(limitParam);
        const offset = offsetParam === null ? 0 : Number(offsetParam);

        if (
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > 100 ||
          !Number.isInteger(offset) ||
          offset < 0
        ) {
          return sendJson(res, 400, {
            success: false,
            error: 'Invalid pagination parameters. Limit must be 1-100 and offset must be 0 or greater.'
          });
        }
        if (assistantFilter !== null && assistantFilter !== 'public' && assistantFilter !== 'interns_os') {
          return sendJson(res, 400, {
            success: false,
            error: 'assistantType filter must be "public" or "interns_os".'
          });
        }
        if (assistantFilter === 'interns_os') {
          const scopeDenial = verifyConversationScopeAccess('interns_os', caller);
          if (scopeDenial) {
            return sendJson(res, scopeDenial.statusCode, {
              success: false,
              error: scopeDenial.error,
              code: scopeDenial.code
            });
          }
        }

        // 3. Check PostgreSQL availability
        const pool = postgresService.getPool();

        if (!pool) {
          return sendJson(res, 503, {
            success: false,
            error: 'Conversation storage is currently unavailable.'
          });
        }

        scheduleThrottledExpiredConversationPurge(pool, {
          minIntervalMs: options.expiryCleanupIntervalMs
        });

        // 4. Retrieve only active conversations owned and currently authorized for this caller
        const ownerWhere = buildOwnerPredicate(caller.owner, 1, true);
        const queryParams: unknown[] = [...ownerWhere.params];
        let extraFilter = '';
        let nextIdx = ownerWhere.nextIndex;
        const effectiveFilter =
          assistantFilter !== null
            ? assistantFilter
            : canCallerAccessInternOps(caller)
              ? null
              : 'public';
        if (effectiveFilter !== null) {
          extraFilter = ` AND assistant_type = $${nextIdx}`;
          queryParams.push(effectiveFilter);
          nextIdx += 1;
        }
        queryParams.push(limit + 1, offset);

        const result = await pool.query(
          `SELECT id, user_id, assistant_type, title, created_at, updated_at, last_activity_at, expires_at,
                  clarification_pending, clarification_reason, clarification_candidate_domains,
                  clarification_candidate_record_ids, clarification_original_query, clarification_turns
           FROM conversations
           WHERE ${ownerWhere.clause}${extraFilter}
           ORDER BY updated_at DESC, id DESC
           LIMIT $${nextIdx} OFFSET $${nextIdx + 1}`,
          queryParams
        );

        const hasMore = result.rows.length > limit;
        const conversations = result.rows.slice(0, limit).map(serializeConversationRow);

        return sendJson(res, 200, {
          success: true,
          conversations,
          pagination: {
            limit,
            offset,
            hasMore,
            nextOffset: hasMore ? offset + limit : null
          }
        });
      }


      // Conversation Management: create a persisted conversation (authenticated or anonymous public)
      if (pathname === '/api/conversations' && method === 'POST') {
        // 1. Validate request body first so assistantType gates anonymous creation cleanly
        const body = await readJsonBody(req) as Record<string, unknown>;
        const assistantType = body.assistantType;

        if (assistantType !== 'public' && assistantType !== 'interns_os') {
          return sendJson(res, 400, {
            success: false,
            error: 'assistantType must be "public" or "interns_os".'
          });
        }

        let initialTitle: string | null = null;
        if (body.title !== undefined && body.title !== null) {
          const cleanTitle = cleanString(body.title, 200, 1);
          if (!cleanTitle) {
            return sendJson(res, 400, {
              success: false,
              error: 'title must be between 1 and 200 characters.'
            });
          }
          initialTitle = cleanTitle;
        }

        const caller = await resolveConversationCaller({
          allowAnonymousPublic: assistantType === 'public',
          mintAnonymousIfMissing: assistantType === 'public',
          assistantRequested: assistantType
        });
        if (!caller) return;

        // 2. Interns OS is strictly restricted to verified authorized sessions
        const createScopeDenial = verifyConversationScopeAccess(assistantType, caller);
        if (createScopeDenial) {
          return sendJson(res, createScopeDenial.statusCode, {
            success: false,
            error: createScopeDenial.error,
            code: createScopeDenial.code
          });
        }

        // 3. Ensure PostgreSQL is available
        const pool = postgresService.getPool();

        if (!pool) {
          return sendJson(res, 503, {
            success: false,
            error: 'Conversation storage is currently unavailable.'
          });
        }

        scheduleThrottledExpiredConversationPurge(pool, {
          minIntervalMs: options.expiryCleanupIntervalMs
        });

        const isAnon = caller.owner.kind === 'anonymous';
        const expiresAt = computeConversationExpiresAt(isAnon, {
          authTtlMs: options.conversationTtlMs,
          anonymousTtlMs: options.anonymousConversationTtlMs
        });

        // 4. Create the conversation
        const result = await pool.query(
          `INSERT INTO conversations (user_id, anonymous_token_hash, assistant_type, title, expires_at, last_activity_at)
           VALUES ($1, $2, $3, $4, $5, NOW())
           RETURNING id, user_id, assistant_type, title, created_at, updated_at, last_activity_at, expires_at,
                     clarification_pending, clarification_reason, clarification_candidate_domains,
                     clarification_candidate_record_ids, clarification_original_query, clarification_turns`,
          [
            caller.owner.kind === 'user' ? caller.owner.userId : null,
            caller.owner.kind === 'anonymous' ? caller.owner.tokenHash : null,
            assistantType,
            initialTitle,
            expiresAt.toISOString()
          ]
        );

        const conversation = serializeConversationRow(result.rows[0]);
        const headers: Record<string, string> = caller.setCookie ? { 'Set-Cookie': caller.setCookie } : {};

        return sendJson(res, 201, {
          success: true,
          message: 'Conversation created successfully.',
          conversation
        }, headers);
      }


      // Conversation Management: retrieve, rename, or delete a single conversation
      const conversationRouteMatch = pathname.match(
        /^\/api\/conversations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
      );

      if (conversationRouteMatch && method === 'GET') {
        const caller = await resolveConversationCaller({ allowAnonymousPublic: true });
        if (!caller) return;

        const conversationId = conversationRouteMatch[1];
        const pool = postgresService.getPool();
        if (!pool) {
          return sendJson(res, 503, {
            success: false,
            error: 'Conversation storage is currently unavailable.'
          });
        }

        scheduleThrottledExpiredConversationPurge(pool, {
          minIntervalMs: options.expiryCleanupIntervalMs
        });

        const row = await authorizeOwnedConversation(pool, conversationId, caller);
        if (!row) {
          return sendJson(res, 404, {
            success: false,
            error: 'Conversation not found.'
          });
        }

        return sendJson(res, 200, {
          success: true,
          conversation: serializeConversationRow(row)
        });
      }

      if (conversationRouteMatch && method === 'PATCH') {
        const caller = await resolveConversationCaller({ allowAnonymousPublic: true });
        if (!caller) return;

        const conversationId = conversationRouteMatch[1];
        const body = await readJsonBody(req) as Record<string, unknown>;
        const title = cleanString(body.title, 200, 1);
        if (!title) {
          return sendJson(res, 400, {
            success: false,
            error: 'title must be a non-empty string up to 200 characters.'
          });
        }

        const pool = postgresService.getPool();
        if (!pool) {
          return sendJson(res, 503, {
            success: false,
            error: 'Conversation storage is currently unavailable.'
          });
        }

        scheduleThrottledExpiredConversationPurge(pool, {
          minIntervalMs: options.expiryCleanupIntervalMs
        });

        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const row = await authorizeOwnedConversation(client, conversationId, caller, { forUpdate: true });
          if (!row) {
            await client.query('ROLLBACK');
            return sendJson(res, 404, {
              success: false,
              error: 'Conversation not found.'
            });
          }

          const nextExpiresAt = computeConversationExpiresAt(caller.owner.kind === 'anonymous', {
            authTtlMs: options.conversationTtlMs,
            anonymousTtlMs: options.anonymousConversationTtlMs
          });
          const ownerWhere = buildOwnerPredicate(caller.owner, 4, true);

          const result = await client.query(
            `UPDATE conversations
             SET title = $1,
                 updated_at = NOW(),
                 last_activity_at = NOW(),
                 expires_at = $2
             WHERE id = $3 AND ${ownerWhere.clause}
             RETURNING id, user_id, assistant_type, title, created_at, updated_at, last_activity_at, expires_at,
                       clarification_pending, clarification_reason, clarification_candidate_domains,
                       clarification_candidate_record_ids, clarification_original_query, clarification_turns`,
            [title, nextExpiresAt.toISOString(), conversationId, ...ownerWhere.params]
          );

          await client.query('COMMIT');
          return sendJson(res, 200, {
            success: true,
            conversation: serializeConversationRow(result.rows[0])
          });
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      }

      if (conversationRouteMatch && method === 'DELETE') {
        const caller = await resolveConversationCaller({ allowAnonymousPublic: true });
        if (!caller) return;

        const conversationId = conversationRouteMatch[1];
        const pool = postgresService.getPool();
        if (!pool) {
          return sendJson(res, 503, {
            success: false,
            error: 'Conversation storage is currently unavailable.'
          });
        }

        scheduleThrottledExpiredConversationPurge(pool, {
          minIntervalMs: options.expiryCleanupIntervalMs
        });

        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const row = await authorizeOwnedConversation(client, conversationId, caller, { forUpdate: true });
          if (!row) {
            await client.query('ROLLBACK');
            return sendJson(res, 404, {
              success: false,
              error: 'Conversation not found.'
            });
          }

          const ownerWhere = buildOwnerPredicate(caller.owner, 2, true);
          await client.query(
            `DELETE FROM conversations
             WHERE id = $1 AND ${ownerWhere.clause}`,
            [conversationId, ...ownerWhere.params]
          );

          await client.query('COMMIT');
          return sendJson(res, 200, {
            success: true,
            message: 'Conversation deleted successfully.',
            conversationId
          });
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      }


      // Conversation Management: reset a conversation
      const resetRouteMatch = pathname.match(
        /^\/api\/conversations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/reset$/i
      );

      if (resetRouteMatch && method === 'POST') {
        const caller = await resolveConversationCaller({ allowAnonymousPublic: true });
        if (!caller) return;

        const conversationId = resetRouteMatch[1];
        const pool = postgresService.getPool();
        if (!pool) {
          return sendJson(res, 503, {
            success: false,
            error: 'Conversation storage is currently unavailable.'
          });
        }

        scheduleThrottledExpiredConversationPurge(pool, {
          minIntervalMs: options.expiryCleanupIntervalMs
        });

        // Delete messages, clear temporary clarification state, and update conversation atomically
        const client = await pool.connect();

        try {
          await client.query('BEGIN');

          const row = await authorizeOwnedConversation(client, conversationId, caller, { forUpdate: true });
          if (!row) {
            await client.query('ROLLBACK');

            return sendJson(res, 404, {
              success: false,
              error: 'Conversation not found.'
            });
          }

          const deleteResult = await client.query(
            `DELETE FROM messages
             WHERE conversation_id = $1`,
            [conversationId]
          );

          const nextExpiresAt = computeConversationExpiresAt(caller.owner.kind === 'anonymous', {
            authTtlMs: options.conversationTtlMs,
            anonymousTtlMs: options.anonymousConversationTtlMs
          });

          await client.query(
            `UPDATE conversations
             SET updated_at = NOW(),
                 last_activity_at = NOW(),
                 expires_at = $2,
                 clarification_pending = FALSE,
                 clarification_reason = NULL,
                 clarification_candidate_domains = '[]'::jsonb,
                 clarification_candidate_record_ids = '[]'::jsonb,
                 clarification_original_query = NULL,
                 clarification_turns = 0
             WHERE id = $1`,
            [conversationId, nextExpiresAt.toISOString()]
          );

          await client.query('COMMIT');

          return sendJson(res, 200, {
            success: true,
            message: 'Conversation reset successfully.',
            conversationId,
            deletedMessages: deleteResult.rowCount,
            clarificationState: defaultClarificationState()
          });
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      }


      // Conversation Management: save a user message
      const messageRouteMatch = pathname.match(
        /^\/api\/conversations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/messages$/i
      );

      if (messageRouteMatch && method === 'POST') {
        const caller = await resolveConversationCaller({ allowAnonymousPublic: true });
        if (!caller) return;

        // Validate the conversation ID and request body
        const conversationId = messageRouteMatch[1];
        const body = await readJsonBody(req) as Record<string, unknown>;

        if (body.role !== 'user') {
          return sendJson(res, 400, {
            success: false,
            error: 'Only user messages can be submitted through this endpoint.'
          });
        }

        if (typeof body.content !== 'string') {
          return sendJson(res, 400, {
            success: false,
            error: 'Message content must be a string.'
          });
        }

        const content = body.content.trim();

        if (!content || content.length > 6000) {
          return sendJson(res, 400, {
            success: false,
            error: 'Message content must contain between 1 and 6000 characters.'
          });
        }

        const requestIdRaw = body.requestId ?? req.headers['x-idempotency-key'];
        const clientRequestId = requestIdRaw !== undefined
          ? cleanString(requestIdRaw, 120, 1)
          : null;
        if (requestIdRaw !== undefined && !clientRequestId) {
          return sendJson(res, 400, {
            success: false,
            error: 'requestId must be a non-empty string up to 120 characters.'
          });
        }

        const pool = postgresService.getPool();
        if (!pool) {
          return sendJson(res, 503, {
            success: false,
            error: 'Conversation storage is currently unavailable.'
          });
        }

        scheduleThrottledExpiredConversationPurge(pool, {
          minIntervalMs: options.expiryCleanupIntervalMs
        });

        const client = await pool.connect();

        try {
          await client.query('BEGIN');

          const row = await authorizeOwnedConversation(client, conversationId, caller, { forUpdate: true });
          if (!row) {
            await client.query('ROLLBACK');

            return sendJson(res, 404, {
              success: false,
              error: 'Conversation not found.'
            });
          }

          if (clientRequestId) {
            const existingMsg = await client.query(
              `SELECT id, conversation_id, role, content, seq, created_at
               FROM messages
               WHERE conversation_id = $1 AND client_request_id = $2`,
              [conversationId, clientRequestId]
            );
            if (existingMsg.rows.length > 0) {
              await client.query('COMMIT');
              return sendJson(res, 200, {
                success: true,
                duplicate: true,
                message: 'Message already recorded.',
                data: existingMsg.rows[0]
              });
            }
          }

          // Insert the user message
          const messageResult = await client.query(
            `INSERT INTO messages (conversation_id, role, content, client_request_id)
             VALUES ($1, $2, $3, $4)
             RETURNING id, conversation_id, role, content, seq, created_at`,
            [conversationId, 'user', content, clientRequestId]
          );

          const nextExpiresAt = computeConversationExpiresAt(caller.owner.kind === 'anonymous', {
            authTtlMs: options.conversationTtlMs,
            anonymousTtlMs: options.anonymousConversationTtlMs
          });
          const nextTitle = row.title ? null : cleanTitleFromPrompt(content);

          await client.query(
            `UPDATE conversations
             SET updated_at = NOW(),
                 last_activity_at = NOW(),
                 expires_at = $2,
                 title = COALESCE(title, $3)
             WHERE id = $1`,
            [conversationId, nextExpiresAt.toISOString(), nextTitle]
          );

          await client.query('COMMIT');

          return sendJson(res, 201, {
            success: true,
            message: 'Message saved successfully.',
            data: messageResult.rows[0]
          });
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      }


      // Conversation Management: retrieve conversation messages
      if (messageRouteMatch && method === 'GET') {
        const caller = await resolveConversationCaller({ allowAnonymousPublic: true });
        if (!caller) return;

        const conversationId = messageRouteMatch[1];

        // Validate pagination parameters
        const limitParam = parsedUrl.searchParams.get('limit');
        const offsetParam = parsedUrl.searchParams.get('offset');

        const limit = limitParam === null ? 50 : Number(limitParam);
        const offset = offsetParam === null ? 0 : Number(offsetParam);

        if (
          !Number.isInteger(limit) ||
          limit < 1 ||
          limit > 100 ||
          !Number.isInteger(offset) ||
          offset < 0
        ) {
          return sendJson(res, 400, {
            success: false,
            error: 'Invalid pagination parameters. Limit must be 1-100 and offset must be 0 or greater.'
          });
        }

        const pool = postgresService.getPool();
        if (!pool) {
          return sendJson(res, 503, {
            success: false,
            error: 'Conversation storage is currently unavailable.'
          });
        }

        scheduleThrottledExpiredConversationPurge(pool, {
          minIntervalMs: options.expiryCleanupIntervalMs
        });

        const row = await authorizeOwnedConversation(pool, conversationId, caller);
        if (!row) {
          return sendJson(res, 404, {
            success: false,
            error: 'Conversation not found.'
          });
        }

        // Retrieve the newest messages first by monotonic seq
        const messagesResult = await pool.query(
          `SELECT id, conversation_id, role, content, seq, created_at
           FROM messages
           WHERE conversation_id = $1
           ORDER BY seq DESC, created_at DESC, id DESC
           LIMIT $2 OFFSET $3`,
          [conversationId, limit + 1, offset]
        );

        const hasMore = messagesResult.rows.length > limit;

        // Reverse the selected messages for chronological display
        const messages = messagesResult.rows
          .slice(0, limit)
          .reverse();

        return sendJson(res, 200, {
          success: true,
          conversationId,
          messages,
          pagination: {
            limit,
            offset,
            hasMore,
            nextOffset: hasMore ? offset + limit : null
          }
        });
      }

      // Message Feedback: submit or update feedback for an assistant response
      const feedbackRouteMatch = pathname.match(
        /^\/api\/messages\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/feedback$/i
      );

      if (feedbackRouteMatch && method === 'POST') {
        // 1. Authenticate the user
        const token = authToken(req);

        if (!token) {
          return sendJson(res, 401, {
            success: false,
            error: 'Authentication required.'
          });
        }

        const session = await resolveSession(token);

        if (!session) {
          return sendJson(res, 401, {
            success: false,
            error: 'Invalid or expired session.'
          });
        }

        // 2. Validate the feedback
        const messageId = feedbackRouteMatch[1];
        const body = await readJsonBody(req) as Record<string, unknown>;

        if (
          typeof body.rating !== 'number' ||
          !Number.isInteger(body.rating) ||
          body.rating < 1 ||
          body.rating > 5
        ) {
          return sendJson(res, 400, {
            success: false,
            error: 'Rating must be an integer between 1 and 5.'
          });
        }

        if (
          body.comment !== undefined &&
          body.comment !== null &&
          typeof body.comment !== 'string'
        ) {
          return sendJson(res, 400, {
            success: false,
            error: 'Feedback comment must be a string.'
          });
        }

        const comment =
          typeof body.comment === 'string' ? body.comment.trim() || null : null;

        if (comment && comment.length > 1000) {
          return sendJson(res, 400, {
            success: false,
            error: 'Feedback comment cannot exceed 1000 characters.'
          });
        }

        // 3. Check PostgreSQL availability
        const pool = postgresService.getPool();

        if (!pool) {
          return sendJson(res, 503, {
            success: false,
            error: 'Feedback storage is currently unavailable.'
          });
        }

        // 4. Save feedback only for an assistant message owned by this user
        const result = await pool.query(
          `INSERT INTO message_feedback (message_id, user_id, rating, comment)
          SELECT m.id, $2::varchar(64), $3, $4
          FROM messages m
          INNER JOIN conversations c ON c.id = m.conversation_id
          WHERE m.id = $1
            AND m.role = 'assistant'
            AND c.user_id = $2::varchar(64)
          ON CONFLICT (message_id, user_id)
          DO UPDATE SET
            rating = EXCLUDED.rating,
            comment = EXCLUDED.comment,
            updated_at = NOW()
          RETURNING id, message_id, rating, comment, created_at, updated_at`,
          [messageId, session.userId, body.rating, comment]
        );

        if (result.rowCount === 0) {
          return sendJson(res, 404, {
            success: false,
            error: 'Assistant message not found.'
          });
        }

        return sendJson(res, 200, {
          success: true,
          message: 'Feedback submitted successfully.',
          feedback: result.rows[0]
        });
      }

      // 2. AI Gateway: provider-independent status (no secrets ever returned)
      if ((pathname === '/api/ai/status' || pathname === '/api/ai/providers') && method === 'GET') {
        const providers = aiRouter.listStatus();
        const configured = providers.filter(provider => provider.configured);
        return sendJson(res, 200, {
          success: true,
          mode: configured.length > 0 ? 'live-llm' : 'local-verified',
          configuredProviders: configured.length,
          providers: configured.map(provider => ({
            name: provider.name,
            model: provider.model,
            configured: true
          })),
          zeroCostPolicy: 'Only free-tier or local providers are enabled. OpenRouter usage is restricted to :free models.',
          note: 'Provider credentials remain server-side. This endpoint never returns API keys.'
        });
      }

      // 3. AI Gateway: fail-closed Python RAG delegation (no untrusted client evidence or direct LLM bypass)
      if (pathname === '/api/ai/chat' && method === 'POST') {
        const body = await readJsonBody(req) as Record<string, unknown>;

        for (const forbiddenField of FORBIDDEN_AI_CHAT_FIELDS) {
          if (Object.prototype.hasOwnProperty.call(body, forbiddenField) && body[forbiddenField] !== undefined) {
            return sendJson(res, 400, {
              success: false,
              error: 'Client-supplied evidence and identity/role fields are not accepted.',
              code: 'untrusted_client_fields_forbidden'
            });
          }
        }

        const assistant = body.assistant;
        if (assistant !== 'public' && assistant !== 'interns_os') {
          return sendJson(res, 400, {
            success: false,
            error: 'assistant must be "public" or "interns_os".',
            code: 'invalid_assistant'
          });
        }

        // Optional conversation ID for authenticated chat persistence
        const conversationId = body.conversationId;
        if (
          conversationId !== undefined &&
          (
            typeof conversationId !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversationId)
          )
        ) {
          return sendJson(res, 400, {
            success: false,
            error: 'conversationId must be a valid UUID.',
            code: 'invalid_conversation_id'
          });
        }

        let documentIds: string[] | undefined;
        if (body.documentIds !== undefined) {
          if (!Array.isArray(body.documentIds) || body.documentIds.length > 20) {
            return sendJson(res, 400, {
              success: false,
              error: 'documentIds must be an array of at most 20 identifiers.',
              code: 'invalid_document_ids'
            });
          }
          documentIds = [];
          for (const rawDocId of body.documentIds) {
            const cleanDocId = cleanString(rawDocId, 128, 1);
            if (!cleanDocId) {
              return sendJson(res, 400, {
                success: false,
                error: 'Each documentId must be a non-empty string.',
                code: 'invalid_document_ids'
              });
            }
            documentIds.push(cleanDocId);
          }
        }

        const userMessageIdRaw = body.userMessageId;
        if (
          userMessageIdRaw !== undefined &&
          (
            typeof userMessageIdRaw !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userMessageIdRaw)
          )
        ) {
          return sendJson(res, 400, {
            success: false,
            error: 'userMessageId must be a valid UUID.',
            code: 'invalid_user_message_id'
          });
        }
        const userMessageId = typeof userMessageIdRaw === 'string' ? userMessageIdRaw : null;
        if (userMessageId !== null && conversationId === undefined) {
          return sendJson(res, 400, {
            success: false,
            error: 'userMessageId requires a conversationId.',
            code: 'invalid_user_message_id'
          });
        }

        const requestIdRaw = body.requestId ?? req.headers['x-idempotency-key'];
        const clientRequestId = requestIdRaw !== undefined
          ? cleanString(requestIdRaw, 120, 1)
          : null;
        if (requestIdRaw !== undefined && !clientRequestId) {
          return sendJson(res, 400, {
            success: false,
            error: 'requestId must be a non-empty string up to 120 characters.',
            code: 'invalid_request_id'
          });
        }

        const token = authToken(req);
        let session: any = null;
        let conversationOwner: ConversationOwner | null = null;

        if (token) {
          session = await resolveSession(token);
          if (!session) {
            return sendJson(res, 401, {
              success: false,
              error: 'Invalid or expired session token.',
              code: 'invalid_session'
            });
          }
          conversationOwner = { kind: 'user', userId: String(session.userId) };

          if (assistant === 'interns_os') {
            const scopeDenial = verifyConversationScopeAccess('interns_os', { session });
            if (scopeDenial) {
              return sendJson(res, scopeDenial.statusCode, {
                success: false,
                error: scopeDenial.error,
                code: scopeDenial.code
              });
            }
          }
        } else if (assistant === 'interns_os' || documentIds !== undefined) {
          return sendJson(res, 401, {
            success: false,
            error: 'Authentication is required for this request.',
            code: 'authentication_required'
          });
        } else if (conversationId !== undefined) {
          const anonRaw = readAnonymousConversationToken(req);
          if (!anonRaw) {
            return sendJson(res, 401, {
              success: false,
              error: 'Authentication or anonymous conversation token is required.',
              code: 'authentication_required'
            });
          }
          conversationOwner = {
            kind: 'anonymous',
            tokenHash: hashSessionToken(anonRaw),
            rawToken: anonRaw
          };
        }

        const aiLimitKey = session
          ? `ai:user:${session.userId}`
          : conversationOwner?.kind === 'anonymous'
            ? `ai:anon:${conversationOwner.tokenHash.slice(0, 16)}`
            : `ai:${ip}`;
        const aiLimit = aiLimiter.check(aiLimitKey, 30, 60_000);
        if (!aiLimit.allowed) {
          return sendJson(res, 429, {
            success: false,
            error: 'AI request limit reached. Please retry shortly.',
            code: 'rate_limited'
          }, { 'Retry-After': String(aiLimit.retryAfterSeconds) });
        }

        const rawMessages = normalizeChatMessages(body.messages);
        const currentUserMessage = rawMessages[rawMessages.length - 1];

        // Derive Python RAG auth assertion strictly from verified server session state.
        const serverRole = session ? normalizeCanonicalRole(session.role) ?? 'candidate' : 'candidate';
        const ragAuthContext =
          assistant === 'interns_os'
            ? {
                userId: String(session.userId),
                sessionId: String(session.token),
                roles: [serverRole],
                emailVerified: session.emailVerified === true,
                anonymous: false
              }
            : session
              ? {
                  userId: String(session.userId),
                  sessionId: String(session.token),
                  roles: ['candidate'] as CanonicalRole[],
                  emailVerified: session.emailVerified === true,
                  anonymous: false
                }
              : {
                  roles: ['candidate'] as CanonicalRole[],
                  emailVerified: false,
                  anonymous: true
                };

        const runPythonRag = async (
          chatMessages: Array<{ role: 'user' | 'assistant'; content: string }>,
          clarState: ReturnType<typeof defaultClarificationState> | null
        ) => {
          try {
            return await pythonRagClient.chat({
              assistant,
              messages: chatMessages,
              conversationId: typeof conversationId === 'string' ? conversationId : undefined,
              documentIds,
              clarificationState: clarState,
              authContext: ragAuthContext
            });
          } catch (err) {
            if (err instanceof PythonRagUnavailableError) {
              throw new HttpError(err.statusCode, err.message, err.errorCode);
            }
            throw new HttpError(
              503,
              'Python RAG service failed; fail-closed without direct LLM fallback.',
              'rag_service_unavailable'
            );
          }
        };

        // Stateless request (no persisted conversationId): forward only current user message
        if (conversationId === undefined || !conversationOwner) {
          let ragOutcome;
          try {
            ragOutcome = await runPythonRag([currentUserMessage], null);
          } catch (err) {
            if (err instanceof HttpError) {
              return sendJson(res, err.statusCode, {
                success: false,
                error: err.message,
                code: err.code,
                grounded: false
              });
            }
            throw err;
          }

          return sendJson(res, 200, {
            success: true,
            assistant,
            conversationId: null,
            duplicate: false,
            answer: ragOutcome.answer,
            responseStatus: ragOutcome.response_status,
            messageId: null,
            provider: ragOutcome.provider,
            model: ragOutcome.model,
            grounded: ragOutcome.grounded,
            citations: ragOutcome.citations,
            retrievedSources: ragOutcome.retrieved_sources ?? [],
            limitations: ragOutcome.limitations ?? [],
            needsClarification: ragOutcome.needs_clarification ?? false,
            clarificationQuestions: ragOutcome.clarification_questions ?? [],
            clarificationState: ragOutcome.clarification_state ?? defaultClarificationState(),
            effectiveQuery: ragOutcome.effective_query,
            originalQuery: ragOutcome.original_query,
            resolvedFromContext: ragOutcome.resolved_from_context ?? false,
            fallbackUsed: false,
            latencyMs: ragOutcome.latencyMs
          });
        }

        // Persisted conversation path
        const pool = postgresService.getPool();
        if (!pool) {
          return sendJson(res, 503, {
            success: false,
            error: 'Conversation storage is currently unavailable.',
            code: 'database_unavailable'
          });
        }

        scheduleThrottledExpiredConversationPurge(pool, {
          minIntervalMs: options.expiryCleanupIntervalMs
        });

        const callerCtx: ConversationCaller = { owner: conversationOwner, session };
        const convRow = await authorizeOwnedConversation(pool, conversationId, callerCtx, {
          expectedAssistant: assistant
        });
        if (!convRow) {
          return sendJson(res, 404, {
            success: false,
            error: 'Conversation not found or you do not have access to it.',
            code: 'conversation_not_found'
          });
        }

        const buildPersistedChatResponse = (
          storedRow: Record<string, any>,
          fallbackClarificationState: ReturnType<typeof defaultClarificationState>
        ): Record<string, unknown> => {
          const meta = storedRow.response_metadata && typeof storedRow.response_metadata === 'object'
            ? (storedRow.response_metadata as Record<string, unknown>)
            : null;
          if (meta) {
            return {
              ...meta,
              success: true,
              assistant,
              conversationId,
              messageId: storedRow.id
            };
          }
          return {
            success: true,
            assistant,
            conversationId,
            answer: String(storedRow.content || ''),
            responseStatus: 'answered',
            messageId: storedRow.id,
            provider: { id: 'python_rag', name: 'UpToSkills Python RAG Pipeline', mode: 'python-rag' },
            model: 'python-rag-orchestrator',
            grounded: true,
            citations: [],
            retrievedSources: [],
            limitations: [],
            needsClarification: fallbackClarificationState.pending,
            clarificationQuestions: [],
            clarificationState: fallbackClarificationState,
            fallbackUsed: false,
            latencyMs: 0
          };
        };

        const executePersistedChat = async (): Promise<Record<string, unknown>> => {
          const activeRow = await authorizeOwnedConversation(pool, conversationId, callerCtx, {
            expectedAssistant: assistant
          });
          if (!activeRow) {
            throw new HttpError(404, 'Conversation not found or you do not have access to it.', 'conversation_not_found');
          }
          const conversationClarificationState = extractClarificationStateFromRow(activeRow);

          // 1. Pre-RAG idempotency check: return completed requestId result without calling Python RAG
          if (clientRequestId) {
            const existingCompleted = await pool.query(
              `SELECT id, content, response_metadata
               FROM messages
               WHERE conversation_id = $1 AND client_request_id = $2`,
              [conversationId, `${clientRequestId}:assistant`]
            );
            if (existingCompleted.rows.length > 0) {
              return {
                ...buildPersistedChatResponse(existingCompleted.rows[0], conversationClarificationState),
                duplicate: true
              };
            }
          }

          // 2. Identify a genuinely pre-saved user message strictly by stable identifier (ID or requestId)
          let reusedUserMessage: { id: string; content: string; seq: number } | null = null;
          if (userMessageId) {
            const msgRes = await pool.query(
              `SELECT id, role, content, seq
               FROM messages
               WHERE id = $1 AND conversation_id = $2`,
              [userMessageId, conversationId]
            );
            if (msgRes.rows.length === 0 || msgRes.rows[0].role !== 'user') {
              throw new HttpError(404, 'Referenced user message not found.', 'user_message_not_found');
            }
            const candidateRow = msgRes.rows[0];
            if (String(candidateRow.content || '').trim() !== currentUserMessage.content) {
              throw new HttpError(400, 'Referenced user message content does not match prompt.', 'user_message_mismatch');
            }
            const newerReply = await pool.query(
              `SELECT 1
               FROM messages
               WHERE conversation_id = $1 AND seq > $2 AND role = 'assistant'
               LIMIT 1`,
              [conversationId, candidateRow.seq]
            );
            if (newerReply.rows.length > 0) {
              throw new HttpError(409, 'Referenced user message already has an assistant response.', 'user_message_already_answered');
            }
            reusedUserMessage = {
              id: candidateRow.id,
              content: String(candidateRow.content),
              seq: Number(candidateRow.seq)
            };
          } else if (clientRequestId) {
            const preSavedRes = await pool.query(
              `SELECT id, role, content, seq
               FROM messages
               WHERE conversation_id = $1
                 AND client_request_id = $2
                 AND role = 'user'
               LIMIT 1`,
              [conversationId, clientRequestId]
            );
            if (preSavedRes.rows.length > 0) {
              const candidateRow = preSavedRes.rows[0];
              const newerReply = await pool.query(
                `SELECT 1
                 FROM messages
                 WHERE conversation_id = $1 AND seq > $2 AND role = 'assistant'
                 LIMIT 1`,
                [conversationId, candidateRow.seq]
              );
              if (newerReply.rows.length === 0) {
                reusedUserMessage = {
                  id: candidateRow.id,
                  content: String(candidateRow.content),
                  seq: Number(candidateRow.seq)
                };
              }
            }
          }

          // 3. Load recent history chronologically (oldest to newest), excluding ONLY the pre-saved message by ID
          const historyResult = await pool.query(
            `SELECT id, role, content
             FROM messages
             WHERE conversation_id = $1
             ORDER BY seq DESC, created_at DESC, id DESC
             LIMIT $2`,
            [conversationId, MAX_CONTEXT_HISTORY_FETCH_MESSAGES]
          );

          const chronologicalStored = historyResult.rows
            .reverse()
            .filter((row: any) => !reusedUserMessage || row.id !== reusedUserMessage.id)
            .map((row: any) => ({
              role: row.role as 'user' | 'assistant',
              content: String(row.content).slice(-3000)
            }));

          const storedHistory = selectRecentConversationTurns(
            chronologicalStored,
            MAX_CONTEXT_HISTORY_TURNS
          );

          const chatPayloadMessages = [
            ...storedHistory,
            currentUserMessage
          ];

          // 4. Invoke Python RAG once
          const ragOutcome = await runPythonRag(chatPayloadMessages, conversationClarificationState);
          const nextClarificationState = ragOutcome.clarification_state ?? defaultClarificationState();

          const baseResponsePayload: Record<string, unknown> = {
            success: true,
            assistant,
            conversationId,
            answer: ragOutcome.answer,
            responseStatus: ragOutcome.response_status,
            provider: ragOutcome.provider,
            model: ragOutcome.model,
            grounded: ragOutcome.grounded,
            citations: ragOutcome.citations,
            retrievedSources: ragOutcome.retrieved_sources ?? [],
            limitations: ragOutcome.limitations ?? [],
            needsClarification: ragOutcome.needs_clarification ?? false,
            clarificationQuestions: ragOutcome.clarification_questions ?? [],
            clarificationState: nextClarificationState,
            effectiveQuery: ragOutcome.effective_query,
            originalQuery: ragOutcome.original_query,
            resolvedFromContext: ragOutcome.resolved_from_context ?? false,
            fallbackUsed: false,
            latencyMs: ragOutcome.latencyMs
          };

          // 5. Persist atomically under row lock (`FOR UPDATE`), reusing pre-saved user row when present
          const client = await pool.connect();
          try {
            await client.query('BEGIN');

            const lockedConv = await authorizeOwnedConversation(client, conversationId, callerCtx, {
              expectedAssistant: assistant,
              forUpdate: true
            });
            if (!lockedConv) {
              await client.query('ROLLBACK');
              throw new HttpError(404, 'Conversation not found or you do not have access to it.', 'conversation_not_found');
            }

            if (clientRequestId) {
              const existingAssistant = await client.query(
                `SELECT id, content, response_metadata
                 FROM messages
                 WHERE conversation_id = $1 AND client_request_id = $2`,
                [conversationId, `${clientRequestId}:assistant`]
              );
              if (existingAssistant.rows.length > 0) {
                await client.query('COMMIT');
                return {
                  ...buildPersistedChatResponse(existingAssistant.rows[0], nextClarificationState),
                  duplicate: true
                };
              }
            }

            if (!reusedUserMessage) {
              const userClientReqId = clientRequestId ? `${clientRequestId}:user` : null;
              await client.query(
                `INSERT INTO messages (conversation_id, role, content, client_request_id, created_at)
                 VALUES ($1, 'user', $2, $3, clock_timestamp())`,
                [conversationId, currentUserMessage.content, userClientReqId]
              );
            }

            const assistantClientReqId = clientRequestId ? `${clientRequestId}:assistant` : null;
            const assistantMessageResult = await client.query(
              `INSERT INTO messages (conversation_id, role, content, client_request_id, response_metadata, created_at)
               VALUES ($1, 'assistant', $2, $3, $4::jsonb, clock_timestamp())
               RETURNING id`,
              [conversationId, ragOutcome.answer, assistantClientReqId, JSON.stringify(baseResponsePayload)]
            );
            const assistantMessageId = assistantMessageResult.rows[0].id;

            const nextExpiresAt = computeConversationExpiresAt(
              conversationOwner.kind === 'anonymous',
              {
                authTtlMs: options.conversationTtlMs,
                anonymousTtlMs: options.anonymousConversationTtlMs
              }
            );
            const nextTitle = lockedConv.title
              ? null
              : cleanTitleFromPrompt(currentUserMessage.content);

            await client.query(
              `UPDATE conversations
               SET updated_at = NOW(),
                   last_activity_at = NOW(),
                   expires_at = $2,
                   title = COALESCE(title, $3),
                   clarification_pending = $4,
                   clarification_reason = $5,
                   clarification_candidate_domains = $6::jsonb,
                   clarification_candidate_record_ids = $7::jsonb,
                   clarification_original_query = $8,
                   clarification_turns = $9
               WHERE id = $1`,
              [
                conversationId,
                nextExpiresAt.toISOString(),
                nextTitle,
                nextClarificationState.pending,
                nextClarificationState.reason,
                JSON.stringify(nextClarificationState.candidate_domains),
                JSON.stringify(nextClarificationState.candidate_record_ids),
                nextClarificationState.original_query,
                nextClarificationState.clarification_turns
              ]
            );

            await client.query('COMMIT');
            return {
              ...baseResponsePayload,
              messageId: assistantMessageId,
              duplicate: false
            };
          } catch (error) {
            try {
              await client.query('ROLLBACK');
            } catch {
              // Ignore rollback failure on dropped connection.
            }
            throw error;
          } finally {
            client.release();
          }
        };

        try {
          let payload: Record<string, unknown>;
          if (clientRequestId) {
            const flightKey = `${conversationId}:${clientRequestId}`;
            const existingFlight = inFlightIdempotentChats.get(flightKey);
            if (existingFlight) {
              const firstOutcome = await existingFlight;
              payload = { ...firstOutcome, duplicate: true };
            } else {
              const promise = executePersistedChat();
              inFlightIdempotentChats.set(flightKey, promise);
              try {
                payload = await promise;
              } finally {
                inFlightIdempotentChats.delete(flightKey);
              }
            }
          } else {
            payload = await executePersistedChat();
          }

          return sendJson(res, 200, payload);
        } catch (err) {
          if (err instanceof HttpError) {
            const failBody: Record<string, unknown> = {
              success: false,
              error: err.message,
              code: err.code
            };
            if (err.statusCode >= 500 || err.code.startsWith('rag_')) {
              failBody.grounded = false;
            }
            return sendJson(res, err.statusCode, failBody);
          }
          throw err;
        }
      }

      // 4. Auth: Register
      if (pathname === '/api/auth/register' && method === 'POST') {
        const authLimit = authLimiter.check(`auth:${ip}`, AUTH_RATE_LIMIT, 60_000);
        if (!authLimit.allowed) {
          return sendJson(res, 429, {
            success: false,
            error: 'Too many authentication attempts. Please retry shortly.',
            code: 'rate_limited'
          }, { 'Retry-After': String(authLimit.retryAfterSeconds) });
        }

        const body = await readJsonBody(req) as Record<string, unknown>;
        const name = cleanString(body.name, 100, 2);
        const password = typeof body.password === 'string' ? body.password : null;
        const requestedRole = body.role;

        if (!name || !isValidEmail(body.email) || !password) {
          return sendJson(res, 400, {
            success: false,
            error: 'A valid name, email address, and password are required.'
          });
        }
        if (password.length < 6 || password.length > 200) {
          return sendJson(res, 400, {
            success: false,
            error: 'Password must be between 6 and 200 characters long.'
          });
        }
        if (requestedRole !== undefined) {
          if (typeof requestedRole !== 'string') {
            return sendJson(res, 400, {
              success: false,
              error: 'Role must be a string when provided.'
            });
          }
          if (isPrivilegedSignupRole(requestedRole) || normalizeCanonicalRole(requestedRole) !== 'candidate') {
            return sendJson(res, 403, {
              success: false,
              error: 'Public registration is restricted to candidate accounts; privileged roles require admin provisioning.',
              code: 'forbidden_role_registration'
            });
          }
        }

        const cleanEmail = normalizeEmail(body.email);

        for (const existing of state.users.values()) {
          if (existing.email === cleanEmail) {
            return sendJson(res, 409, {
              success: false,
              error: 'An account with this email address already exists.'
            });
          }
        }
        const existingRows = await postgresService.query('SELECT id FROM users WHERE email = $1 LIMIT 1', [cleanEmail]);
        if (existingRows?.length) {
          return sendJson(res, 409, {
            success: false,
            error: 'An account with this email address already exists.'
          });
        }

        const userId = generateId('usr');
        const newUser = {
          id: userId,
          name,
          email: cleanEmail,
          passwordHash: hashPassword(password),
          role: 'candidate' as const,
          coins: 0,
          xp: 0,
          profileProgress: 15,
          internId: undefined,
          emailVerified: false,
          createdAt: new Date().toISOString()
        };

        state.users.set(newUser.id, newUser);

        await postgresService.query(
          'INSERT INTO users (id, name, email, password_hash, role, coins, xp, profile_progress, intern_id, email_verified) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
          [newUser.id, newUser.name, newUser.email, newUser.passwordHash, newUser.role, newUser.coins, newUser.xp, newUser.profileProgress, null, false]
        );
        await issueEmailVerification(newUser.id, newUser.email);

        const publicUser = { ...newUser, passwordHash: undefined };
        return sendJson(res, 201, { success: true, user: publicUser });
      }

      // 5. Auth: Login
      if (pathname === '/api/auth/login' && method === 'POST') {
        const authLimit = authLimiter.check(`auth:${ip}`, AUTH_RATE_LIMIT, 60_000);
        if (!authLimit.allowed) {
          return sendJson(res, 429, {
            success: false,
            error: 'Too many authentication attempts. Please retry shortly.',
            code: 'rate_limited'
          }, { 'Retry-After': String(authLimit.retryAfterSeconds) });
        }

        const body = await readJsonBody(req) as Record<string, unknown>;
        const password = typeof body.password === 'string' ? body.password : '';
        if (!isValidEmail(body.email) || !password) {
          return sendJson(res, 400, { success: false, error: 'A valid email and password are required.' });
        }

        const cleanEmail = normalizeEmail(body.email);
        let foundUser: any = null;

        const pgRows = await postgresService.query('SELECT * FROM users WHERE email = $1', [cleanEmail]);
        if (pgRows && pgRows.length > 0) {
          foundUser = pgRows[0];
        } else {
          for (const user of state.users.values()) {
            if (user.email === cleanEmail) {
              foundUser = user;
              break;
            }
          }
        }

        // Use one generic response for both unknown accounts and wrong
        // passwords to avoid account enumeration.
        const storedHash = foundUser?.password_hash ?? foundUser?.passwordHash ?? null;
        const verification = foundUser
          ? verifyPassword(password, storedHash)
          : { valid: false, needsRehash: false };

        if (!foundUser || !verification.valid) {
          return sendJson(res, 401, { success: false, error: 'Invalid email or password.' });
        }

        const resolvedRole = normalizeCanonicalRole(foundUser.role);
        if (!resolvedRole) {
          return sendJson(res, 403, {
            success: false,
            error: 'Account role is not permitted for sign-in.',
            code: 'forbidden_role'
          });
        }

        const isEmailVerified = Boolean(foundUser.email_verified ?? foundUser.emailVerified ?? false);
        if (process.env.REQUIRE_EMAIL_VERIFICATION === 'true' && !isEmailVerified) {
          return sendJson(res, 403, {
            success: false,
            error: 'Email verification is required before signing in.',
            code: 'email_not_verified'
          });
        }

        if (verification.needsRehash) {
          const upgradedHash = hashPassword(password);
          if (foundUser.passwordHash !== undefined || state.users.has(foundUser.id)) {
            const memoryUser = state.users.get(foundUser.id) ?? foundUser;
            state.users.set(foundUser.id, { ...memoryUser, passwordHash: upgradedHash });
          }
          await postgresService.query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [upgradedHash, foundUser.id]);
          foundUser.password_hash = upgradedHash;
        }

        const rawToken = generateSessionToken();
        const tokenHash = hashSessionToken(rawToken);
        const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();

        const session = {
          token: tokenHash,
          userId: foundUser.id,
          role: resolvedRole,
          name: foundUser.name,
          email: foundUser.email,
          avatar: foundUser.avatar,
          internId: foundUser.intern_id || foundUser.internId,
          emailVerified: isEmailVerified,
          coins: Number(foundUser.coins ?? 0),
          xp: Number(foundUser.xp ?? 0),
          profileProgress: Number(foundUser.profile_progress ?? foundUser.profileProgress ?? 0),
          createdAt: new Date().toISOString(),
          expiresAt
        };

        state.sessions.set(tokenHash, session);

        await postgresService.query(
          'INSERT INTO sessions (token, user_id, role, name, email, avatar, intern_id, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [tokenHash, session.userId, session.role, session.name, session.email, session.avatar, session.internId, session.expiresAt]
        );

        return sendJson(res, 200, { success: true, session: sessionForClient(session) }, {
          'Set-Cookie': buildSessionCookie(rawToken, SESSION_TTL_MS / 1000)
        });
      }

      // 6. Auth: Get Current Session / Profile
      if (pathname === '/api/auth/me' && method === 'GET') {
        const token = authToken(req);
        if (!token) {
          return sendJson(res, 401, { success: false, error: 'Unauthorized: No token provided.' });
        }
        const session = await resolveSession(token);
        if (!session) {
          return sendJson(res, 401, { success: false, error: 'Invalid or expired session token.' });
        }
        return sendJson(res, 200, { success: true, user: sessionForClient(session) });
      }

      // 7. Auth: Logout
      if (pathname === '/api/auth/logout' && method === 'POST') {
        const token = authToken(req);
        if (token) {
          const tokenHash = hashSessionToken(token);
          state.sessions.delete(tokenHash);
          await postgresService.query('DELETE FROM sessions WHERE token = $1', [tokenHash]);
        }
        return sendJson(res, 200, { success: true, message: 'Successfully logged out.' }, {
          'Set-Cookie': clearSessionCookie()
        });
      }

      // 8. Tasks: authenticated collection
      if (pathname === '/api/tasks' && method === 'GET') {
        const session = await requireInternOpsSession('You are not authorized to view tasks.');
        if (!session) return;

        const sessionInternId = session.internId ?? session.intern_id;

        const storedTasks = session.role === 'admin'
          ? await postgresService.query('SELECT * FROM tasks')
          : sessionInternId
            ? await postgresService.query('SELECT * FROM tasks WHERE intern_id = $1', [sessionInternId])
            : [];
        const memoryTasks = session.role === 'admin'
          ? Array.from(state.tasks.values())
          : sessionInternId
            ? Array.from(state.tasks.values()).filter(task => task.internId === sessionInternId)
            : [];

        const byId = new Map<string, any>();
        for (const task of [...(storedTasks ?? []), ...memoryTasks]) {
          if (task?.id) byId.set(String(task.id), task);
        }
        return sendJson(res, 200, { success: true, tasks: Array.from(byId.values()) });
      }

      // 9. Tasks: submit proof
      const proofRoute = pathname.match(/^\/api\/tasks\/([^/]+)\/proof$/);
      if (proofRoute && method === 'POST') {
        const session = await requireInternOpsSession('You are not authorized to submit task proofs.');
        if (!session) return;

        const taskId = decodeURIComponent(proofRoute[1]);
        if (!taskId || taskId.length > 64) {
          return sendJson(res, 400, { success: false, error: 'Invalid task identifier.' });
        }

        const body = await readJsonBody(req) as Record<string, unknown>;
        const proofUrl = typeof body.proofUrl === 'string' ? body.proofUrl.trim() : '';
        const proofNotes = typeof body.notes === 'string' ? body.notes.trim() : '';

        if (!proofUrl) return sendJson(res, 400, { success: false, error: 'Proof URL is required.' });
        if (!isHttpUrl(proofUrl)) {
          return sendJson(res, 400, { success: false, error: 'Proof URL must be a valid http(s) URL.' });
        }
        if (proofNotes.length > 4000) {
          return sendJson(res, 400, { success: false, error: 'Proof notes must be 4000 characters or fewer.' });
        }

        const taskRows = await postgresService.query('SELECT * FROM tasks WHERE id = $1', [taskId]);
        let task: any = state.tasks.get(taskId) ?? taskRows?.[0];
        if (!task) return sendJson(res, 404, { success: false, error: 'Task not found.' });

        const ownerInternId = task.internId ?? task.intern_id;
        const sessionInternId = session.internId ?? session.intern_id;
        if (session.role !== 'admin' && (!sessionInternId || ownerInternId !== sessionInternId)) {
          // Do not reveal whether the task exists to an unauthorized intern.
          return sendJson(res, 404, { success: false, error: 'Task not found.' });
        }

        const submittedAt = new Date().toISOString();
        if (state.tasks.has(taskId)) {
          task = { ...task, status: 'submitted', proofUrl, proofNotes, submittedAt };
          state.tasks.set(taskId, task);
        } else {
          const updated = await postgresService.query(
            'UPDATE tasks SET status = $1, proof_url = $2, proof_notes = $3, submitted_at = $4, updated_at = NOW() WHERE id = $5 RETURNING *',
            ['submitted', proofUrl, proofNotes, submittedAt, taskId]
          );
          task = updated?.[0] ?? { ...task, status: 'submitted', proof_url: proofUrl, proof_notes: proofNotes, submitted_at: submittedAt };
        }
        return sendJson(res, 200, { success: true, task });
      }

      // 10. Auth: forgot password (generic response, no account enumeration)
      if (pathname === '/api/auth/forgot-password' && method === 'POST') {
        const authLimit = authLimiter.check(`auth:${ip}`, AUTH_RATE_LIMIT, 60_000);
        if (!authLimit.allowed) {
          return sendJson(res, 429, { success: false, error: 'Too many authentication attempts. Please retry shortly.', code: 'rate_limited' }, { 'Retry-After': String(authLimit.retryAfterSeconds) });
        }

        const body = await readJsonBody(req) as Record<string, unknown>;
        if (!isValidEmail(body.email)) {
          return sendJson(res, 400, { success: false, error: 'A valid email address is required.' });
        }
        const cleanEmail = normalizeEmail(body.email);

        if (process.env.NODE_ENV === 'production') {
          return sendJson(res, 503, {
            success: false,
            error: 'Password recovery is temporarily unavailable. Please contact support.'
          });
        }

        let userId: string | null = null;
        const pgRows = await postgresService.query('SELECT id FROM users WHERE email = $1 LIMIT 1', [cleanEmail]);
        if (pgRows?.length) userId = String(pgRows[0].id);
        if (!userId) {
          for (const user of state.users.values()) {
            if (user.email === cleanEmail) { userId = String(user.id); break; }
          }
        }

        let devResetToken: string | undefined;
        if (userId) {
          const token = generateId('rst').replace(/^rst_/, 'rst_');
          const rawToken = `rst_${token}`;
          const tokenHash = hashSessionToken(rawToken);
          const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

          // Remove any previous reset tokens for this user.
          for (const [key, record] of state.passwordResetTokens.entries()) {
            if (record.userId === userId) state.passwordResetTokens.delete(key);
          }
          await postgresService.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [userId]);

          state.passwordResetTokens.set(tokenHash, { token: tokenHash, userId, expiresAt, used: false });
          await postgresService.query(
            'INSERT INTO password_reset_tokens (token, user_id, expires_at) VALUES ($1, $2, $3)',
            [tokenHash, userId, expiresAt]
          );

          options.onPasswordResetToken?.({ userId, email: cleanEmail, token: rawToken });
          if (process.env.NODE_ENV !== 'production' && process.env.ALLOW_DEV_RESET_TOKEN === 'true') {
            devResetToken = rawToken;
          }
        }

        const response: Record<string, unknown> = {
          success: true,
          message: 'If an account with that email exists, a password reset link has been sent.'
        };
        if (devResetToken) response.devResetToken = devResetToken;
        return sendJson(res, 200, response);
      }

      // 11. Auth: reset password
      if (pathname === '/api/auth/reset-password' && method === 'POST') {
        const authLimit = authLimiter.check(`auth:${ip}`, AUTH_RATE_LIMIT, 60_000);

        if (!authLimit.allowed) {
          return sendJson(res, 429, {
            success: false,
            error: 'Too many authentication attempts. Please retry shortly.',
            code: 'rate_limited'
          }, {
            'Retry-After': String(authLimit.retryAfterSeconds)
          });
        }

        const body = await readJsonBody(req) as Record<string, unknown>;
        const token = typeof body.token === 'string' ? body.token.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';

        if (!token) {
          return sendJson(res, 400, {
            success: false,
            error: 'A reset token is required.'
          });
        }

        if (password.length < 6 || password.length > 200) {
          return sendJson(res, 400, {
            success: false,
            error: 'Password must be between 6 and 200 characters long.'
          });
        }

        const tokenHash = hashSessionToken(token);
        const newHash = hashPassword(password);
        const pool = postgresService.getPool();

        if (!pool) {
          // In-memory reset is permitted only outside production.
          if (process.env.NODE_ENV === 'production') {
            return sendJson(res, 503, {
              success: false,
              error: 'Password reset is temporarily unavailable.'
            });
          }

          const record = state.passwordResetTokens.get(tokenHash);

          const expiresAt = record?.expiresAt ?? record?.expires_at;

          if (
            !record ||
            record.used ||
            record.used_at ||
            !Number.isFinite(Date.parse(expiresAt)) ||
            Date.parse(expiresAt) <= Date.now()
          ) {
            return sendJson(res, 400, {
              success: false,
              error: 'This password reset link is invalid or has expired.'
            });
          }

          const userId = String(record.userId ?? record.user_id);
          const memoryUser = state.users.get(userId);

          if (!memoryUser) {
            return sendJson(res, 400, {
              success: false,
              error: 'This password reset link is invalid or has expired.'
            });
          }

          // Consume synchronously so another request cannot reuse the token.
          state.passwordResetTokens.delete(tokenHash);

          if (record.token) {
            state.passwordResetTokens.delete(String(record.token));
          }

          state.users.set(userId, {
            ...memoryUser,
            passwordHash: newHash
          });

          for (const [key, session] of state.sessions.entries()) {
            if (session.userId === userId) {
              state.sessions.delete(key);
            }
          }

          return sendJson(res, 200, {
            success: true,
            message: 'Password has been reset successfully.'
          });
        }
        const client = await pool.connect();

        let userId: string | undefined;
        let storedToken: string | undefined;

        try {
          await client.query('BEGIN');

          // Lock the reset-token row so concurrent requests cannot consume it.
          const tokenResult = await client.query(
            `SELECT token, user_id
             FROM password_reset_tokens
             WHERE (token = $1 OR token = $2)
               AND used_at IS NULL
               AND expires_at > NOW()
             FOR UPDATE`,
            [tokenHash, token]
          );

          if (tokenResult.rows.length === 0) {
            await client.query('ROLLBACK');

            return sendJson(res, 400, {
              success: false,
              error: 'This password reset link is invalid or has expired.'
            });
          }

          storedToken = String(tokenResult.rows[0].token);
          userId = String(tokenResult.rows[0].user_id);

          await client.query(
            `UPDATE users
             SET password_hash = $1, updated_at = NOW()
             WHERE id = $2`,
            [newHash, userId]
          );

          // Consume the reset token and revoke all existing sessions.
          await client.query(
            'DELETE FROM password_reset_tokens WHERE token = $1 OR token = $2',
            [tokenHash, token]
          );

          await client.query(
            'DELETE FROM sessions WHERE user_id = $1',
            [userId]
          );

          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }

        // Update in-memory state only after the database transaction succeeds.
        const memoryUser = state.users.get(userId);
        if (memoryUser) {
          state.users.set(userId, {
            ...memoryUser,
            passwordHash: newHash
          });
        }

        state.passwordResetTokens.delete(tokenHash);
        if (storedToken) {
          state.passwordResetTokens.delete(storedToken);
        }

        for (const [key, session] of state.sessions.entries()) {
          if (session.userId === userId) {
            state.sessions.delete(key);
          }
        }

        return sendJson(res, 200, {
          success: true,
          message: 'Password has been reset successfully.'
        });
      }

      // 12. Auth: verify email (rate-limited, hashed token lookup only)
      if (pathname === '/api/auth/verify-email' && method === 'POST') {
        const authLimit = authLimiter.check(`auth:${ip}`, AUTH_RATE_LIMIT, 60_000);
        if (!authLimit.allowed) {
          return sendJson(res, 429, {
            success: false,
            error: 'Too many authentication attempts. Please retry shortly.',
            code: 'rate_limited'
          }, { 'Retry-After': String(authLimit.retryAfterSeconds) });
        }

        const body = await readJsonBody(req) as Record<string, unknown>;
        const token = typeof body.token === 'string' ? body.token.trim() : '';
        if (!token) return sendJson(res, 400, { success: false, error: 'A verification token is required.' });

        const tokenHash = hashSessionToken(token);
        let record: any = state.emailVerificationTokens.get(tokenHash);
        if (!record) {
          const rows = await postgresService.query(
            'SELECT * FROM email_verification_tokens WHERE token = $1 AND used_at IS NULL',
            [tokenHash]
          );
          if (rows?.length) record = rows[0];
        }

        const expiresAt = record?.expiresAt ?? record?.expires_at;
        if (!record || record.used || record.used_at || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now()) {
          return sendJson(res, 400, { success: false, error: 'This verification link is invalid or has expired.' });
        }

        const userId = String(record.userId ?? record.user_id);
        state.emailVerificationTokens.delete(tokenHash);
        await postgresService.query('DELETE FROM email_verification_tokens WHERE token = $1', [tokenHash]);
        await postgresService.query('UPDATE users SET email_verified = TRUE, email_verified_at = NOW(), updated_at = NOW() WHERE id = $1', [userId]);

        const memoryUser = state.users.get(userId);
        if (memoryUser) state.users.set(userId, { ...memoryUser, emailVerified: true });
        for (const [sessKey, sessVal] of state.sessions.entries()) {
          if (sessVal.userId === userId) {
            state.sessions.set(sessKey, { ...sessVal, emailVerified: true });
          }
        }

        return sendJson(res, 200, { success: true, message: 'Email verified successfully.' });
      }

      // 12b. Auth: request new email verification token (generic response, no account enumeration)
      if (pathname === '/api/auth/request-email-verification' && method === 'POST') {
        const authLimit = authLimiter.check(`auth:${ip}`, AUTH_RATE_LIMIT, 60_000);
        if (!authLimit.allowed) {
          return sendJson(res, 429, {
            success: false,
            error: 'Too many authentication attempts. Please retry shortly.',
            code: 'rate_limited'
          }, { 'Retry-After': String(authLimit.retryAfterSeconds) });
        }

        const body = await readJsonBody(req) as Record<string, unknown>;
        if (!isValidEmail(body.email)) {
          return sendJson(res, 400, { success: false, error: 'A valid email address is required.' });
        }
        const cleanEmail = normalizeEmail(body.email);

        let targetUser: any = null;
        const pgRows = await postgresService.query(
          'SELECT id, email, email_verified FROM users WHERE email = $1 LIMIT 1',
          [cleanEmail]
        );
        if (pgRows?.length) {
          targetUser = pgRows[0];
        } else {
          for (const user of state.users.values()) {
            if (user.email === cleanEmail) {
              targetUser = user;
              break;
            }
          }
        }

        if (targetUser && !(targetUser.email_verified ?? targetUser.emailVerified)) {
          await issueEmailVerification(String(targetUser.id), cleanEmail);
        }

        return sendJson(res, 200, {
          success: true,
          message: 'If an unverified account with that email exists, a verification token has been issued.'
        });
      }

      // 12c. Auth: accept admin-issued intern provisioning invite token (verified email required)
      if (pathname === '/api/auth/accept-intern-invite' && method === 'POST') {
        const authLimit = authLimiter.check(`auth:${ip}`, AUTH_RATE_LIMIT, 60_000);
        if (!authLimit.allowed) {
          return sendJson(res, 429, {
            success: false,
            error: 'Too many authentication attempts. Please retry shortly.',
            code: 'rate_limited'
          }, { 'Retry-After': String(authLimit.retryAfterSeconds) });
        }

        const token = authToken(req);
        if (!token) return sendJson(res, 401, { success: false, error: 'Authentication required.' });
        const session = await resolveSession(token);
        if (!session) return sendJson(res, 401, { success: false, error: 'Invalid or expired session token.' });

        if (session.emailVerified !== true) {
          return sendJson(res, 403, {
            success: false,
            error: 'Verified email address is required before claiming an intern invite.',
            code: 'email_not_verified'
          });
        }

        const body = await readJsonBody(req) as Record<string, unknown>;
        if (body.role !== undefined || body.assignedRole !== undefined || body.internId !== undefined || body.email !== undefined) {
          return sendJson(res, 400, {
            success: false,
            error: 'Invite redemption cannot supply client role, email, or internId overrides.',
            code: 'untrusted_client_fields_forbidden'
          });
        }

        const rawInvite = typeof body.token === 'string' ? body.token.trim() : '';
        if (!rawInvite) {
          return sendJson(res, 400, { success: false, error: 'An invite token is required.' });
        }

        const inviteHash = hashSessionToken(rawInvite);
        const sessionEmail = normalizeEmail(String(session.email || ''));
        const pool = postgresService.getPool();
        let assignedRole: string | undefined;
        let assignedInternId: string | undefined;

        if (!pool) {
          const invite = state.internProvisioningTokens.get(inviteHash);
          if (
            !invite ||
            invite.used ||
            !Number.isFinite(Date.parse(invite.expiresAt)) ||
            Date.parse(invite.expiresAt) <= Date.now()
          ) {
            return sendJson(res, 400, { success: false, error: 'This invite token is invalid or has expired.' });
          }
          if (normalizeEmail(String(invite.email)) !== sessionEmail) {
            return sendJson(res, 403, {
              success: false,
              error: 'This intern invite was issued for a different email address.',
              code: 'invite_email_mismatch'
            });
          }

          assignedRole = String(invite.assignedRole);
          assignedInternId = String(invite.internId || `INT-${String(session.userId).slice(4, 16).toUpperCase()}`);
          state.internProvisioningTokens.delete(inviteHash);

          const memUser = state.users.get(session.userId);
          if (memUser) {
            state.users.set(session.userId, { ...memUser, role: assignedRole, internId: assignedInternId });
          }
          for (const [sessKey, sessVal] of state.sessions.entries()) {
            if (sessVal.userId === session.userId) {
              state.sessions.set(sessKey, { ...sessVal, role: assignedRole, internId: assignedInternId });
            }
          }
        } else {
          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            const inviteRows = await client.query(
              `SELECT token, email, assigned_role, intern_id
               FROM intern_provisioning_tokens
               WHERE token = $1 AND used_at IS NULL AND expires_at > NOW()
               FOR UPDATE`,
              [inviteHash]
            );
            if (inviteRows.rows.length === 0) {
              await client.query('ROLLBACK');
              return sendJson(res, 400, { success: false, error: 'This invite token is invalid or has expired.' });
            }
            const inviteRow = inviteRows.rows[0];
            if (normalizeEmail(String(inviteRow.email)) !== sessionEmail) {
              await client.query('ROLLBACK');
              return sendJson(res, 403, {
                success: false,
                error: 'This intern invite was issued for a different email address.',
                code: 'invite_email_mismatch'
              });
            }

            assignedRole = String(inviteRow.assigned_role);
            assignedInternId = String(
              inviteRow.intern_id || `INT-${String(session.userId).slice(4, 16).toUpperCase()}`
            );

            await client.query(
              'UPDATE intern_provisioning_tokens SET used_at = NOW() WHERE token = $1',
              [inviteHash]
            );
            await client.query(
              'UPDATE users SET role = $1, intern_id = $2, updated_at = NOW() WHERE id = $3',
              [assignedRole, assignedInternId, session.userId]
            );
            await client.query(
              'UPDATE sessions SET role = $1, intern_id = $2 WHERE user_id = $3',
              [assignedRole, assignedInternId, session.userId]
            );
            await client.query('COMMIT');
          } catch (err) {
            try {
              await client.query('ROLLBACK');
            } catch {
              // Ignore rollback failure on dropped connection.
            }
            throw err;
          } finally {
            client.release();
          }

          state.internProvisioningTokens.delete(inviteHash);
          const memUser = state.users.get(session.userId);
          if (memUser) {
            state.users.set(session.userId, { ...memUser, role: assignedRole, internId: assignedInternId });
          }
          for (const [sessKey, sessVal] of state.sessions.entries()) {
            if (sessVal.userId === session.userId) {
              state.sessions.set(sessKey, { ...sessVal, role: assignedRole, internId: assignedInternId });
            }
          }
        }

        return sendJson(res, 200, {
          success: true,
          user: {
            id: session.userId,
            email: session.email,
            role: assignedRole,
            internId: assignedInternId,
            emailVerified: true
          }
        });
      }

      // 13. Auth: update current profile
      if (pathname === '/api/auth/profile' && method === 'PATCH') {
        const token = authToken(req);
        if (!token) return sendJson(res, 401, { success: false, error: 'Unauthorized: No token provided.' });
        const session = await resolveSession(token);
        if (!session) return sendJson(res, 401, { success: false, error: 'Invalid or expired session token.' });

        const body = await readJsonBody(req) as Record<string, unknown>;
        const name = cleanString(body.name, 100, 2);
        const email = typeof body.email === 'string' ? normalizeEmail(body.email) : null;
        if (!name || !email || !isValidEmail(email)) {
          return sendJson(res, 400, { success: false, error: 'A valid name and email address are required.' });
        }

        const existingRows = await postgresService.query('SELECT id FROM users WHERE email = $1 AND id <> $2 LIMIT 1', [email, session.userId]);
        if (existingRows?.length) {
          return sendJson(res, 409, { success: false, error: 'An account with this email address already exists.' });
        }
        for (const user of state.users.values()) {
          if (user.email === email && user.id !== session.userId) {
            return sendJson(res, 409, { success: false, error: 'An account with this email address already exists.' });
          }
        }

        const emailChanged = normalizeEmail(String(session.email || '')) !== email;
        const nextEmailVerified = emailChanged ? false : Boolean(session.emailVerified);

        const memoryUser = state.users.get(session.userId);
        if (memoryUser) {
          state.users.set(session.userId, {
            ...memoryUser,
            name,
            email,
            emailVerified: nextEmailVerified
          });
        }
        await postgresService.query(
          emailChanged
            ? 'UPDATE users SET name = $1, email = $2, email_verified = FALSE, email_verified_at = NULL, updated_at = NOW() WHERE id = $3'
            : 'UPDATE users SET name = $1, email = $2, updated_at = NOW() WHERE id = $3',
          [name, email, session.userId]
        );
        if (emailChanged) {
          await issueEmailVerification(session.userId, email);
        }

        session.name = name;
        session.email = email;
        session.emailVerified = nextEmailVerified;
        state.sessions.set(session.token, session);
        await postgresService.query(
          'UPDATE sessions SET name = $1, email = $2 WHERE token = $3',
          [name, email, session.token]
        );

        return sendJson(res, 200, { success: true, message: 'Profile updated successfully.', emailVerified: nextEmailVerified });
      }

      // 14. Certificates: public verification
      const certificateRoute = pathname.match(/^\/api\/certificates\/verify\/([^/]+)$/);
      if (certificateRoute && method === 'GET') {
        const token = decodeURIComponent(certificateRoute[1]).trim();
        if (!token || token.length > 128) {
          return sendJson(res, 400, { success: false, error: 'A valid certificate token is required.' });
        }

        let record: any = state.certificates.get(token);
        if (!record) {
          const rows = await postgresService.query('SELECT * FROM certificates WHERE token = $1', [token]);
          if (rows?.length) record = rows[0];
        }

        if (!record) {
          return sendJson(res, 404, { success: false, error: 'Certificate not found.' });
        }

        return sendJson(res, 200, {
          success: true,
          certificate: {
            token: String(record.token),
            certificateNumber: String(record.certificateNumber ?? record.certificate_number ?? record.token),
            studentName: String(record.studentName ?? record.student_name ?? 'Verified Recipient'),
            domain: String(record.domain ?? 'Technology Cohort'),
            role: String(record.role ?? 'Intern'),
            issueDate: String(record.issueDate ?? record.issue_date ?? ''),
            grade: String(record.grade ?? 'Verified'),
            cohort: String(record.cohort ?? ''),
            issuer: String(record.issuer ?? 'UpToSkills Certification Board')
          }
        });
      }

      // 15. Job applications
      const jobApplyRoute = pathname.match(/^\/api\/jobs\/([^/]+)\/apply$/);
      if (jobApplyRoute && method === 'POST') {
        const jobId = decodeURIComponent(jobApplyRoute[1]).trim();
        if (!jobId || jobId.length > 128) {
          return sendJson(res, 400, { success: false, error: 'A valid job identifier is required.' });
        }

        const body = await readJsonBody(req) as Record<string, unknown>;
        const name = cleanString(body.name, 120, 2);
        const email = typeof body.email === 'string' ? normalizeEmail(body.email) : null;
        const note = typeof body.note === 'string' ? body.note.trim().slice(0, 4000) : '';
        if (!name || !email || !isValidEmail(email)) {
          return sendJson(res, 400, { success: false, error: 'A valid name and email address are required.' });
        }

        const token = authToken(req);
        let session: any = null;
        if (token) {
          session = await resolveSession(token);
          if (!session) return sendJson(res, 401, { success: false, error: 'Invalid or expired session token.' });
        }

        const application = {
          id: generateId('app'),
          jobId,
          userId: session?.userId,
          name,
          email,
          note,
          status: 'submitted',
          createdAt: new Date().toISOString()
        };

        state.applications.set(application.id, application);
        await postgresService.query(
          'INSERT INTO job_applications (id, job_id, user_id, name, email, note, status) VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [application.id, application.jobId, application.userId, application.name, application.email, application.note, application.status]
        );

        return sendJson(res, 201, { success: true, application });
      }

      // Knowledge Contribution Submission
      if (pathname === '/api/interns/suggestions' && method === 'POST') {
        // 1. Authenticate & enforce verified InternOps role (intern, team_lead, admin)
        const session = await requireInternOpsSession(
          'Only interns, team leads, and administrators can submit knowledge contributions.'
        );
        if (!session) return;

        // 3. Validate the submitted contribution
        const body = await readJsonBody(req) as Record<string, unknown>;

        const category =
          typeof body.category === 'string'
            ? cleanString(body.category, 120, 1)
            : null;

        const suggestion =
          typeof body.suggestion === 'string'
            ? body.suggestion.trim()
            : '';

        if (!category) {
          return sendJson(res, 400, {
            success: false,
            error: 'A valid contribution category is required.'
          });
        }

        if (!suggestion) {
          return sendJson(res, 400, {
            success: false,
            error: 'A suggestion is required.'
          });
        }

        if (suggestion.length > 4000) {
          return sendJson(res, 400, {
            success: false,
            error: 'Suggestion cannot exceed 4000 characters.'
          });
        }

        // 4. Save the contribution as pending
        const rows = await postgresService.query(
          `INSERT INTO knowledge_contributions
            (user_id, category, suggestion)
          VALUES ($1, $2, $3)
          RETURNING id, category, suggestion, status, created_at`,
          [session.userId, category, suggestion]
        );

        if (!rows || rows.length === 0) {
          return sendJson(res, 503, {
            success: false,
            error: 'Could not save the knowledge contribution.'
          });
        }

        // 5. Return the submitted contribution
        return sendJson(res, 201, {
          success: true,
          contribution: rows[0]
        });
      }


      // Admin: Controlled Intern / Team Lead Role Provisioning
      if (pathname === '/api/admin/interns/provision' && method === 'POST') {
        const adminSession = await requireVerifiedAdminSession();
        if (!adminSession) return;

        const body = await readJsonBody(req) as Record<string, unknown>;
        const targetUserIdRaw = cleanString(body.userId, 64, 1);
        const targetEmailRaw = isValidEmail(body.email) ? normalizeEmail(body.email) : null;
        if (!targetUserIdRaw && !targetEmailRaw) {
          return sendJson(res, 400, {
            success: false,
            error: 'A target userId or valid email address is required.'
          });
        }

        if (typeof body.role === 'string' && body.role.trim().toLowerCase() === 'admin') {
          return sendJson(res, 403, {
            success: false,
            error: 'Admin role assignment is not permitted via intern provisioning.',
            code: 'forbidden_provision_role'
          });
        }
        const targetRole = normalizeProvisionableRole(body.role);
        if (!targetRole) {
          return sendJson(res, 400, {
            success: false,
            error: 'role must be "candidate", "intern", or "team_lead".'
          });
        }

        const requestedInternId =
          typeof body.internId === 'string' && body.internId.trim()
            ? body.internId.trim().toUpperCase()
            : null;
        if (requestedInternId && !INTERN_ID_REGEX.test(requestedInternId)) {
          return sendJson(res, 400, {
            success: false,
            error: 'internId must match INT-<ALPHANUMERIC> format.'
          });
        }

        let targetUser: any = null;
        if (targetUserIdRaw) {
          targetUser = state.users.get(targetUserIdRaw) ?? null;
          if (!targetUser) {
            const rows = await postgresService.query('SELECT * FROM users WHERE id = $1 LIMIT 1', [targetUserIdRaw]);
            if (rows?.length) targetUser = rows[0];
          }
        } else if (targetEmailRaw) {
          for (const user of state.users.values()) {
            if (user.email === targetEmailRaw) {
              targetUser = user;
              break;
            }
          }
          if (!targetUser) {
            const rows = await postgresService.query('SELECT * FROM users WHERE email = $1 LIMIT 1', [targetEmailRaw]);
            if (rows?.length) targetUser = rows[0];
          }
        }

        if (!targetUser) {
          return sendJson(res, 404, { success: false, error: 'Target user not found.' });
        }

        const resolvedUserId = String(targetUser.id);
        const existingRole = normalizeCanonicalRole(targetUser.role);
        if (existingRole === 'admin') {
          return sendJson(res, 403, {
            success: false,
            error: 'Administrator accounts cannot be modified through intern provisioning.',
            code: 'forbidden'
          });
        }

        const targetEmailVerified = Boolean(targetUser.emailVerified ?? targetUser.email_verified ?? false);
        if (targetRole !== 'candidate' && !targetEmailVerified) {
          return sendJson(res, 403, {
            success: false,
            error: 'Target account must have a verified email before provisioning intern or team_lead access.',
            code: 'email_not_verified'
          });
        }

        const nextInternId =
          targetRole === 'candidate'
            ? undefined
            : requestedInternId ||
              (typeof (targetUser.internId ?? targetUser.intern_id) === 'string' &&
              INTERN_ID_REGEX.test(String(targetUser.internId ?? targetUser.intern_id).toUpperCase())
                ? String(targetUser.internId ?? targetUser.intern_id).toUpperCase()
                : `INT-${resolvedUserId.slice(4, 16).toUpperCase()}`);

        const updatedUser = {
          ...targetUser,
          role: targetRole,
          internId: nextInternId,
          emailVerified: targetEmailVerified
        };
        if (state.users.has(resolvedUserId)) {
          state.users.set(resolvedUserId, updatedUser);
        }

        await postgresService.query(
          'UPDATE users SET role = $1, intern_id = $2, updated_at = NOW() WHERE id = $3',
          [targetRole, nextInternId ?? null, resolvedUserId]
        );

        if (targetRole === 'candidate') {
          // Revoke existing sessions immediately upon role demotion.
          for (const [sessKey, sessVal] of state.sessions.entries()) {
            if (sessVal.userId === resolvedUserId) state.sessions.delete(sessKey);
          }
          await postgresService.query('DELETE FROM sessions WHERE user_id = $1', [resolvedUserId]);
        } else {
          for (const [sessKey, sessVal] of state.sessions.entries()) {
            if (sessVal.userId === resolvedUserId) {
              state.sessions.set(sessKey, { ...sessVal, role: targetRole, internId: nextInternId });
            }
          }
          await postgresService.query(
            'UPDATE sessions SET role = $1, intern_id = $2 WHERE user_id = $3',
            [targetRole, nextInternId ?? null, resolvedUserId]
          );
        }

        return sendJson(res, 200, {
          success: true,
          user: userPublic(updatedUser)
        });
      }

      // Admin: Create single-use hashed intern/team_lead provisioning invite
      if (pathname === '/api/admin/interns/invites' && method === 'POST') {
        const adminSession = await requireVerifiedAdminSession();
        if (!adminSession) return;

        const body = await readJsonBody(req) as Record<string, unknown>;
        if (!isValidEmail(body.email)) {
          return sendJson(res, 400, { success: false, error: 'A valid invitee email address is required.' });
        }
        const cleanEmail = normalizeEmail(body.email);

        const assignedRole = normalizeProvisionableRole(body.role ?? 'intern');
        if (!assignedRole || assignedRole === 'candidate') {
          return sendJson(res, 400, {
            success: false,
            error: 'Invite assigned role must be "intern" or "team_lead".'
          });
        }

        const requestedInternId =
          typeof body.internId === 'string' && body.internId.trim()
            ? body.internId.trim().toUpperCase()
            : `INT-${generateId('').slice(1, 13).toUpperCase()}`;
        if (!INTERN_ID_REGEX.test(requestedInternId)) {
          return sendJson(res, 400, {
            success: false,
            error: 'internId must match INT-<ALPHANUMERIC> format.'
          });
        }

        const rawInviteToken = `inv_${generateSessionToken()}`;
        const inviteHash = hashSessionToken(rawInviteToken);
        const expiresAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();

        state.internProvisioningTokens.set(inviteHash, {
          token: inviteHash,
          email: cleanEmail,
          assignedRole,
          internId: requestedInternId,
          issuedBy: adminSession.userId,
          expiresAt,
          used: false
        });
        await postgresService.query(
          `INSERT INTO intern_provisioning_tokens
             (token, email, assigned_role, intern_id, issued_by, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [inviteHash, cleanEmail, assignedRole, requestedInternId, adminSession.userId, expiresAt]
        );

        return sendJson(res, 201, {
          success: true,
          inviteToken: rawInviteToken,
          email: cleanEmail,
          assignedRole,
          internId: requestedInternId,
          expiresAt
        });
      }

      // Admin: List knowledge contributions for review
      if (pathname === '/api/admin/knowledge-contributions' && method === 'GET') {
        // 1. Authenticate the administrator
        const token = authToken(req);

        if (!token) {
          return sendJson(res, 401, {
            success: false,
            error: 'Authentication required.'
          });
        }

        const session = await resolveSession(token);

        if (!session) {
          return sendJson(res, 401, {
            success: false,
            error: 'Invalid or expired session.'
          });
        }

        // 2. Only administrators may review contributions
        if (session.role !== 'admin') {
          return sendJson(res, 403, {
            success: false,
            error: 'Administrator access required.'
          });
        }

        // 3. Require PostgreSQL
        const pool = postgresService.getPool();

        if (!pool) {
          return sendJson(res, 503, {
            success: false,
            error: 'Knowledge contribution storage is unavailable.'
          });
        }

        // 4. Validate filters and pagination
        const requestUrl = new URL(req.url || '/', 'http://localhost');
        const requestedStatus = requestUrl.searchParams.get('status') || 'pending';
        const allowedStatuses = ['pending', 'approved', 'rejected', 'all'];

        if (!allowedStatuses.includes(requestedStatus)) {
          return sendJson(res, 400, {
            success: false,
            error: 'Invalid status filter.'
          });
        }

        const rawLimit = Number(requestUrl.searchParams.get('limit') || 50);
        const rawOffset = Number(requestUrl.searchParams.get('offset') || 0);

        if (
          !Number.isInteger(rawLimit) ||
          rawLimit < 1 ||
          rawLimit > 100 ||
          !Number.isInteger(rawOffset) ||
          rawOffset < 0
        ) {
          return sendJson(res, 400, {
            success: false,
            error: 'Invalid pagination parameters.'
          });
        }

        // 5. Retrieve contributions, newest first
        const filterSql =
          requestedStatus === 'all' ? '' : 'WHERE status = $1';

        const queryParams =
          requestedStatus === 'all'
            ? [rawLimit, rawOffset]
            : [requestedStatus, rawLimit, rawOffset];

        const limitPosition = requestedStatus === 'all' ? '$1' : '$2';
        const offsetPosition = requestedStatus === 'all' ? '$2' : '$3';

        const contributionsResult = await pool.query(
          `SELECT
             id,
             user_id,
             category,
             suggestion,
             status,
             reviewer_id,
             review_note,
             reviewed_at,
             created_at,
             updated_at
           FROM knowledge_contributions
           ${filterSql}
           ORDER BY created_at DESC, id DESC
           LIMIT ${limitPosition}
           OFFSET ${offsetPosition}`,
          queryParams
        );

        const countParams =
          requestedStatus === 'all' ? [] : [requestedStatus];

        const countResult = await pool.query(
          `SELECT COUNT(*)::integer AS total
           FROM knowledge_contributions
           ${filterSql}`,
          countParams
        );

        return sendJson(res, 200, {
          success: true,
          contributions: contributionsResult.rows,
          pagination: {
            limit: rawLimit,
            offset: rawOffset,
            total: countResult.rows[0].total
          }
        });
      }


      // Admin: Approve and promote a knowledge contribution
      const approveContributionMatch = pathname.match(
        /^\/api\/admin\/knowledge-contributions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/approve$/i
      );

      if (approveContributionMatch && method === 'POST') {
        // 1. Authenticate administrator
        const token = authToken(req);

        if (!token) {
          return sendJson(res, 401, {
            success: false,
            error: 'Authentication required.'
          });
        }

        const session = await resolveSession(token);

        if (!session) {
          return sendJson(res, 401, {
            success: false,
            error: 'Invalid or expired session.'
          });
        }

        if (session.role !== 'admin') {
          return sendJson(res, 403, {
            success: false,
            error: 'Administrator access required.'
          });
        }

        // 2. Require PostgreSQL
        const pool = postgresService.getPool();

        if (!pool) {
          return sendJson(res, 503, {
            success: false,
            error: 'Knowledge contribution storage is unavailable.'
          });
        }

        // 3. Validate administrator's final document details
        const body = await readJsonBody(req) as Record<string, unknown>;

        const title = typeof body.title === 'string'
          ? cleanString(body.title, 255, 1)
          : null;

        const content = typeof body.content === 'string'
          ? body.content.trim()
          : '';

        const audience = body.audience;

        if (!title) {
          return sendJson(res, 400, {
            success: false,
            error: 'A valid document title is required.'
          });
        }

        if (!content || content.length > 20000) {
          return sendJson(res, 400, {
            success: false,
            error: 'Document content must contain 1–20000 characters.'
          });
        }

        if (audience !== 'public' && audience !== 'interns_os') {
          return sendJson(res, 400, {
            success: false,
            error: 'Audience must be public or interns_os.'
          });
        }

        let requestedCategory: string | null = null;

        if (body.category !== undefined) {
          requestedCategory = typeof body.category === 'string'
            ? cleanString(body.category, 64, 1)
            : null;

          if (!requestedCategory) {
            return sendJson(res, 400, {
              success: false,
              error: 'Category must contain 1–64 characters.'
            });
          }
        }

        let tags: string[] = [];

        if (body.tags !== undefined) {
          if (!Array.isArray(body.tags) || body.tags.length > 20) {
            return sendJson(res, 400, {
              success: false,
              error: 'Tags must be an array containing at most 20 items.'
            });
          }

          const normalizedTags = body.tags.map(tag =>
            typeof tag === 'string' ? cleanString(tag, 64, 1) : null
          );

          if (normalizedTags.some(tag => !tag)) {
            return sendJson(res, 400, {
              success: false,
              error: 'Each tag must contain 1–64 characters.'
            });
          }

          tags = normalizedTags as string[];
        }

        let sourceUrl = 'https://uptoskills.com';

        if (body.sourceUrl !== undefined) {
          if (
            typeof body.sourceUrl !== 'string' ||
            !isHttpUrl(body.sourceUrl, 512)
          ) {
            return sendJson(res, 400, {
              success: false,
              error: 'Source URL must be a valid HTTP or HTTPS URL.'
            });
          }

          sourceUrl = body.sourceUrl;
        }

        let reviewNote: string | null = null;

        if (body.reviewNote !== undefined && body.reviewNote !== null) {
          if (typeof body.reviewNote !== 'string' || body.reviewNote.length > 1000) {
            return sendJson(res, 400, {
              success: false,
              error: 'Review note must not exceed 1000 characters.'
            });
          }

          reviewNote = body.reviewNote.trim() || null;
        }

        // 4. Lock contribution and promote it transactionally
        const contributionId = approveContributionMatch[1];
        const client = await pool.connect();

        try {
          await client.query('BEGIN');

          const contributionResult = await client.query(
            `SELECT id, category, status
             FROM knowledge_contributions
             WHERE id = $1
             FOR UPDATE`,
            [contributionId]
          );

          if (contributionResult.rows.length === 0) {
            await client.query('ROLLBACK');

            return sendJson(res, 404, {
              success: false,
              error: 'Knowledge contribution not found.'
            });
          }

          const contribution = contributionResult.rows[0];

          if (contribution.status !== 'pending') {
            await client.query('ROLLBACK');

            return sendJson(res, 409, {
              success: false,
              error: 'This contribution has already been reviewed.'
            });
          }

          const category = requestedCategory ?? contribution.category;

          if (
            typeof category !== 'string' ||
            category.trim().length === 0 ||
            category.length > 64
          ) {
            await client.query('ROLLBACK');

            return sendJson(res, 400, {
              success: false,
              error: 'The contribution category must be mapped to a value of at most 64 characters.'
            });
          }

          // Create the approved knowledge document
          const documentId = generateId('doc');

          await client.query(
            `INSERT INTO knowledge_documents
              (id, title, category, audience, content, tags, source_url)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
              documentId,
              title,
              category,
              audience,
              content,
              tags,
              sourceUrl
            ]
          );

          // Mark the contribution approved only after document insertion
          await client.query(
            `UPDATE knowledge_contributions
             SET status = 'approved',
                 reviewer_id = $2,
                 review_note = $3,
                 reviewed_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1`,
            [contributionId, session.userId, reviewNote]
          );

          await client.query('COMMIT');

          return sendJson(res, 200, {
            success: true,
            message: 'Knowledge contribution approved.',
            document: {
              id: documentId,
              title,
              category,
              audience,
              version: 1
            },
            contribution: {
              id: contributionId,
              status: 'approved',
              reviewerId: session.userId,
              reviewNote
            }
          });
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      }


      // Admin: Reject a knowledge contribution
      const rejectContributionMatch = pathname.match(
        /^\/api\/admin\/knowledge-contributions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/reject$/i
      );

      if (rejectContributionMatch && method === 'POST') {
        // 1. Authenticate administrator
        const token = authToken(req);

        if (!token) {
          return sendJson(res, 401, {
            success: false,
            error: 'Authentication required.'
          });
        }

        const session = await resolveSession(token);

        if (!session) {
          return sendJson(res, 401, {
            success: false,
            error: 'Invalid or expired session.'
          });
        }

        if (session.role !== 'admin') {
          return sendJson(res, 403, {
            success: false,
            error: 'Administrator access required.'
          });
        }

        // 2. Require PostgreSQL
        const pool = postgresService.getPool();

        if (!pool) {
          return sendJson(res, 503, {
            success: false,
            error: 'Knowledge contribution storage is unavailable.'
          });
        }

        // 3. Validate rejection reason
        const body = await readJsonBody(req) as Record<string, unknown>;

        const reviewNote = typeof body.reviewNote === 'string'
          ? cleanString(body.reviewNote, 1000, 1)
          : null;

        if (!reviewNote) {
          return sendJson(res, 400, {
            success: false,
            error: 'A rejection reason is required (maximum 1000 characters).'
          });
        }

        // 4. Lock and update the pending contribution
        const contributionId = rejectContributionMatch[1];
        const client = await pool.connect();

        try {
          await client.query('BEGIN');

          const contributionResult = await client.query(
            `SELECT id, status
             FROM knowledge_contributions
             WHERE id = $1
             FOR UPDATE`,
            [contributionId]
          );

          if (contributionResult.rows.length === 0) {
            await client.query('ROLLBACK');

            return sendJson(res, 404, {
              success: false,
              error: 'Knowledge contribution not found.'
            });
          }

          const contribution = contributionResult.rows[0];

          if (contribution.status !== 'pending') {
            await client.query('ROLLBACK');

            return sendJson(res, 409, {
              success: false,
              error: 'This contribution has already been reviewed.'
            });
          }

          const updateResult = await client.query(
            `UPDATE knowledge_contributions
             SET status = 'rejected',
                 reviewer_id = $2,
                 review_note = $3,
                 reviewed_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1
             RETURNING id, status, reviewer_id, review_note, reviewed_at`,
            [contributionId, session.userId, reviewNote]
          );

          await client.query('COMMIT');

          return sendJson(res, 200, {
            success: true,
            message: 'Knowledge contribution rejected.',
            contribution: updateResult.rows[0]
          });
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      }


      // 16. General inquiries (support, partners, billing, suggestions)
      const inquiryKinds: Record<string, string> = {
        '/api/support/inquiries': 'support',
        '/api/partners/college-mou': 'partner_college_mou',
        '/api/partners/job-requirement': 'partner_job_requirement',
        '/api/partners/demo': 'partner_demo',
        '/api/billing/pro-request': 'billing_pro_request'
      };

      if (inquiryKinds[pathname] && method === 'POST') {
        const kind = inquiryKinds[pathname];
        const body = await readJsonBody(req) as Record<string, unknown>;

        const token = authToken(req);
        let session: any = null;

        if (token) {
          session = await resolveSession(token);

          if (!session) {
            return sendJson(res, 401, {
              success: false,
              error: 'Invalid or expired session token.'
            });
          }
        }

        const name = typeof body.name === 'string' ? cleanString(body.name, 120, 1) : null;
        const email = typeof body.email === 'string' ? normalizeEmail(body.email) : null;
        const organization = typeof body.organization === 'string' ? cleanString(body.organization, 200, 1) : null;
        const message = typeof body.message === 'string' ? body.message.trim().slice(0, 4000) : '';
        const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 4000) : '';
        const category = typeof body.category === 'string' ? cleanString(body.category, 120, 1) : null;

        if (email && !isValidEmail(email)) {
          return sendJson(res, 400, { success: false, error: 'A valid email address is required.' });
        }

        if (kind === 'support' && (!name || !email || !message)) {
          return sendJson(res, 400, { success: false, error: 'Name, email, and message are required.' });
        }
        if (kind.startsWith('partner_') && (!organization || !email || !(notes || message))) {
          return sendJson(res, 400, { success: false, error: 'Organization, email, and requirements are required.' });
        }
        const inquiry = {
          id: generateId('inq'),
          kind,
          userId: session?.userId,
          name: name || session?.name,
          email: email || session?.email,
          organization,
          message: message || notes,
          payload: body,
          status: 'received',
          createdAt: new Date().toISOString()
        };

        state.inquiries.set(inquiry.id, inquiry);
        await postgresService.query(
          'INSERT INTO inquiries (id, kind, user_id, name, email, organization, message, payload, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
          [inquiry.id, inquiry.kind, inquiry.userId, inquiry.name, inquiry.email, inquiry.organization, inquiry.message, JSON.stringify(inquiry.payload), inquiry.status]
        );

        return sendJson(res, 201, { success: true, inquiry: { id: inquiry.id, kind: inquiry.kind, status: inquiry.status } });
      }

      // 17. Intern requests
      if (pathname === '/api/requests' && method === 'GET') {
        const session = await requireInternOpsSession('You are not authorized to view intern requests.');
        if (!session) return;

        const internId = session.internId ?? session.intern_id;
        const rows = session.role === 'admin' || session.role === 'team_lead'
          ? await postgresService.query('SELECT * FROM requests ORDER BY submitted_at DESC')
          : internId
            ? await postgresService.query('SELECT * FROM requests WHERE intern_id = $1 ORDER BY submitted_at DESC', [internId])
            : [];

        const memory = Array.from(state.requests.values()).filter((request: any) => {
          if (session.role === 'admin' || session.role === 'team_lead') return true;
          return internId && request.internId === internId;
        });

        const byId = new Map<string, any>();
        for (const request of [...(rows ?? []), ...memory]) {
          if (request?.id) byId.set(String(request.id), request);
        }

        const requests = Array.from(byId.values()).map((request: any) => ({
          id: String(request.id),
          internId: String(request.internId ?? request.intern_id ?? ''),
          internName: String(request.internName ?? request.intern_name ?? ''),
          type: String(request.type ?? ''),
          reason: String(request.reason ?? ''),
          status: String(request.status ?? 'pending'),
          startDate: request.startDate ?? request.start_date,
          endDate: request.endDate ?? request.end_date,
          submittedAt: String(request.submittedAt ?? request.submitted_at ?? '')
        }));

        return sendJson(res, 200, { success: true, requests });
      }

      if (pathname === '/api/requests' && method === 'POST') {
        const session = await requireInternOpsSession('Only verified interns and team leads can submit requests.');
        if (!session) return;

        if (!['intern', 'team_lead'].includes(String(session.role))) {
          return sendJson(res, 403, {
            success: false,
            error: 'Only interns and team leads can submit requests.'
          });
        }

        const internId = session.internId ?? session.intern_id;
        if (!internId) return sendJson(res, 403, { success: false, error: 'This session is not an intern account.' });

        const body = await readJsonBody(req) as Record<string, unknown>;
        const type = typeof body.type === 'string' ? body.type.trim() : '';
        const allowedTypes = new Set(['leave', 'dispensation', 'escalation', 'technical']);
        if (!allowedTypes.has(type)) {
          return sendJson(res, 400, { success: false, error: 'A valid request type is required.' });
        }

        const subject = typeof body.subject === 'string' ? body.subject.trim().slice(0, 200) : '';
        const details = typeof body.details === 'string' ? body.details.trim().slice(0, 4000) : (typeof body.reason === 'string' ? body.reason.trim().slice(0, 4000) : '');
        const reason = details ? (subject ? `${subject}\n\n${details}` : details) : (subject || 'No details provided.');
        const startDate = typeof body.startDate === 'string' ? body.startDate.trim() : (typeof body.start_date === 'string' ? body.start_date.trim() : undefined);
        const endDate = typeof body.endDate === 'string' ? body.endDate.trim() : (typeof body.end_date === 'string' ? body.end_date.trim() : undefined);

        const request = {
          id: generateId('req'),
          internId,
          internName: session.name,
          type,
          reason,
          status: 'pending',
          startDate,
          endDate,
          submittedAt: new Date().toISOString()
        };

        state.requests.set(request.id, request);
        await postgresService.query(
          'INSERT INTO requests (id, intern_id, intern_name, type, reason, status, start_date, end_date) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [request.id, request.internId, request.internName, request.type, request.reason, request.status, request.startDate || null, request.endDate || null]
        );

        return sendJson(res, 201, { success: true, request });
      }

      // 18. Competitions: read-only catalog
      if (pathname === '/api/competitions' && method === 'GET') {
        const rows = await postgresService.query('SELECT * FROM competitions');
        const memory = Array.from(state.competitions.values());
        const byId = new Map<string, any>();
        for (const row of [...(rows ?? []), ...memory]) {
          if (row?.id) byId.set(String(row.id), row);
        }
        return sendJson(res, 200, { success: true, competitions: Array.from(byId.values()) });
      }

      // 19. Fallback 404
      return sendJson(res, 404, {
        success: false,
        error: `Route ${method} ${pathname} not found.`
      });
    } catch (error) {
      if (error instanceof HttpError) {
        return sendJson(res, error.statusCode, {
          success: false,
          error: error.message,
          code: error.code
        });
      }
      console.error('[UpToSkills API] Unhandled request error:', error);
      return sendJson(res, 500, {
        success: false,
        error: 'Internal server error.'
      });
    }
  });

  return server;
}

// Server startup is intentionally kept out of this module so it can be imported
// by serverless bundles without opening a listening socket. Use server/run.ts
// (or `npm run server`) to start the standalone HTTP server.
