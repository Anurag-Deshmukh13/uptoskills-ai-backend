import crypto from 'node:crypto';
import { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { purgeExpiredConversationsBatch } from './conversations';
import { createServer, postgresService } from './index';
import { ClarificationStatePayload, PythonRagChatInput, PythonRagChatResult, PythonRagClient } from './ragClient';

interface MockConversationRow {
  id: string;
  user_id: string | null;
  anonymous_token_hash: string | null;
  assistant_type: 'public' | 'interns_os';
  title: string | null;
  created_at: Date;
  updated_at: Date;
  last_activity_at: Date;
  expires_at: Date | null;
  clarification_pending: boolean;
  clarification_reason: string | null;
  clarification_candidate_domains: string[];
  clarification_candidate_record_ids: string[];
  clarification_original_query: string | null;
  clarification_turns: number;
}

interface MockMessageRow {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant';
  content: string;
  seq: number;
  client_request_id: string | null;
  response_metadata?: Record<string, unknown> | null;
  created_at: Date;
}

/**
 * Transactional in-memory PostgreSQL pool stub enforcing M1 SQL constraints,
 * monotonic `seq`, `client_request_id` deduplication, `FOR UPDATE` serialization,
 * and `expires_at` enforcement so Node unit tests exercise the real SQL routes.
 */
class MockPostgresConversationPool {
  conversations = new Map<string, MockConversationRow>();
  messages: MockMessageRow[] = [];
  cleanupCalls: number[] = [];
  private seqCounter = 0;
  private activeLocks = new Map<string, Promise<void>>();
  private releaseQueue = new Map<string, () => void>();

  private cloneRow(row: MockConversationRow): MockConversationRow {
    return {
      ...row,
      created_at: new Date(row.created_at),
      updated_at: new Date(row.updated_at),
      last_activity_at: new Date(row.last_activity_at),
      expires_at: row.expires_at ? new Date(row.expires_at) : null,
      clarification_candidate_domains: [...row.clarification_candidate_domains],
      clarification_candidate_record_ids: [...row.clarification_candidate_record_ids]
    };
  }

  private matchesOwner(row: MockConversationRow, sql: string, params: any[], ownerStartIdx: number): boolean {
    if (sql.includes('anonymous_token_hash =')) {
      const hash = params[ownerStartIdx];
      return row.anonymous_token_hash === hash && row.user_id === null && row.assistant_type === 'public';
    }
    const uid = params[ownerStartIdx];
    return row.user_id === uid;
  }

  private isNotExpired(row: MockConversationRow): boolean {
    return row.expires_at === null || row.expires_at.getTime() > Date.now();
  }

  async query(sql: string, params: any[] = []): Promise<{ rows: any[]; rowCount: number }> {
    const cleanSql = sql.replace(/\s+/g, ' ').trim();

    if (cleanSql === 'BEGIN' || cleanSql === 'COMMIT' || cleanSql === 'ROLLBACK') {
      return { rows: [], rowCount: 0 };
    }

    // Bounded throttled expiry cleanup
    if (cleanSql.startsWith('WITH expired AS (') && cleanSql.includes('DELETE FROM conversations')) {
      const batchLimit = Number(params[0] ?? 200);
      this.cleanupCalls.push(batchLimit);
      let deleted = 0;
      for (const [id, conv] of this.conversations.entries()) {
        if (deleted >= batchLimit) break;
        if (conv.expires_at && conv.expires_at.getTime() <= Date.now()) {
          this.conversations.delete(id);
          this.messages = this.messages.filter(m => m.conversation_id !== id);
          deleted += 1;
        }
      }
      return { rows: [], rowCount: deleted };
    }

    // List conversations
    if (cleanSql.startsWith('SELECT id, user_id, assistant_type, title') && cleanSql.includes('ORDER BY updated_at DESC')) {
      const hasAssistantFilter = cleanSql.includes('AND assistant_type =');
      const assistantFilter = hasAssistantFilter ? params[1] : null;
      const limit = Number(params[hasAssistantFilter ? 2 : 1]);
      const offset = Number(params[hasAssistantFilter ? 3 : 2]);

      const rows = Array.from(this.conversations.values())
        .filter(row => this.matchesOwner(row, cleanSql, params, 0) && this.isNotExpired(row))
        .filter(row => (assistantFilter ? row.assistant_type === assistantFilter : true))
        .sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime() || b.id.localeCompare(a.id))
        .slice(offset, offset + limit)
        .map(r => this.cloneRow(r));
      return { rows, rowCount: rows.length };
    }

    // Create conversation
    if (cleanSql.startsWith('INSERT INTO conversations')) {
      const [userId, anonHash, assistantType, title, expiresIso] = params;
      if (!userId && (!anonHash || assistantType !== 'public')) {
        throw new Error('chk_conversations_owner_scope violated');
      }
      const now = new Date();
      const row: MockConversationRow = {
        id: crypto.randomUUID(),
        user_id: userId ?? null,
        anonymous_token_hash: anonHash ?? null,
        assistant_type: assistantType,
        title: title ?? null,
        created_at: now,
        updated_at: now,
        last_activity_at: now,
        expires_at: expiresIso ? new Date(expiresIso) : null,
        clarification_pending: false,
        clarification_reason: null,
        clarification_candidate_domains: [],
        clarification_candidate_record_ids: [],
        clarification_original_query: null,
        clarification_turns: 0
      };
      this.conversations.set(row.id, row);
      return { rows: [this.cloneRow(row)], rowCount: 1 };
    }

    // Get single / ownership / FOR UPDATE / chat SELECT
    if (cleanSql.startsWith('SELECT id') && cleanSql.includes('FROM conversations WHERE id = $1')) {
      const convId = params[0];
      const row = this.conversations.get(convId);
      if (!row || !this.matchesOwner(row, cleanSql, params, 1) || !this.isNotExpired(row)) {
        return { rows: [], rowCount: 0 };
      }
      if (cleanSql.includes('AND assistant_type =')) {
        const expectedAssistant = params[2];
        if (row.assistant_type !== expectedAssistant) {
          return { rows: [], rowCount: 0 };
        }
      }
      return { rows: [this.cloneRow(row)], rowCount: 1 };
    }

    // Rename conversation
    if (cleanSql.startsWith('UPDATE conversations SET title = $1')) {
      const [title, expiresIso, convId] = params;
      const row = this.conversations.get(convId);
      if (!row || !this.matchesOwner(row, cleanSql, params, 3) || !this.isNotExpired(row)) {
        return { rows: [], rowCount: 0 };
      }
      row.title = title;
      row.updated_at = new Date();
      row.last_activity_at = new Date();
      row.expires_at = new Date(expiresIso);
      return { rows: [this.cloneRow(row)], rowCount: 1 };
    }

    // Delete single conversation
    if (cleanSql.startsWith('DELETE FROM conversations WHERE id = $1')) {
      const convId = params[0];
      const row = this.conversations.get(convId);
      if (!row || !this.matchesOwner(row, cleanSql, params, 1) || !this.isNotExpired(row)) {
        return { rows: [], rowCount: 0 };
      }
      this.conversations.delete(convId);
      this.messages = this.messages.filter(m => m.conversation_id !== convId);
      return { rows: [{ id: convId }], rowCount: 1 };
    }

    // Reset messages + clarification state
    if (cleanSql.startsWith('DELETE FROM messages WHERE conversation_id = $1')) {
      const convId = params[0];
      const before = this.messages.length;
      this.messages = this.messages.filter(m => m.conversation_id !== convId);
      return { rows: [], rowCount: before - this.messages.length };
    }

    if (cleanSql.startsWith('UPDATE conversations SET updated_at = NOW(), last_activity_at = NOW(), expires_at = $2, clarification_pending = FALSE')) {
      const [convId, expiresIso] = params;
      const row = this.conversations.get(convId);
      if (row) {
        row.updated_at = new Date();
        row.last_activity_at = new Date();
        row.expires_at = new Date(expiresIso);
        row.clarification_pending = false;
        row.clarification_reason = null;
        row.clarification_candidate_domains = [];
        row.clarification_candidate_record_ids = [];
        row.clarification_original_query = null;
        row.clarification_turns = 0;
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    // Completed idempotency lookup
    if (cleanSql.startsWith('SELECT id, content, response_metadata FROM messages WHERE conversation_id = $1 AND client_request_id = $2')) {
      const [convId, reqId] = params;
      const found = this.messages
        .filter(m => m.conversation_id === convId && m.client_request_id === reqId)
        .map(m => ({ id: m.id, content: m.content, response_metadata: m.response_metadata ?? null }));
      return { rows: found, rowCount: found.length };
    }

    // Idempotency lookup
    if (cleanSql.includes('FROM messages WHERE conversation_id = $1 AND client_request_id = $2')) {
      const [convId, reqId] = params;
      const found = this.messages.filter(m => m.conversation_id === convId && m.client_request_id === reqId);
      return { rows: found.map(m => ({ ...m })), rowCount: found.length };
    }

    // Pre-saved user message lookup by ID
    if (cleanSql.startsWith('SELECT id, role, content, seq FROM messages WHERE id = $1 AND conversation_id = $2')) {
      const [msgId, convId] = params;
      const found = this.messages.filter(m => m.id === msgId && m.conversation_id === convId);
      return { rows: found.map(m => ({ ...m })), rowCount: found.length };
    }

    // Pre-saved user message lookup by client_request_id
    if (cleanSql.startsWith('SELECT id, role, content, seq FROM messages WHERE conversation_id = $1 AND client_request_id = $2 AND role = \'user\'')) {
      const [convId, reqId] = params;
      const found = this.messages.filter(
        m => m.conversation_id === convId && m.client_request_id === reqId && m.role === 'user'
      );
      return { rows: found.slice(0, 1).map(m => ({ ...m })), rowCount: Math.min(1, found.length) };
    }

    // Newer assistant reply check
    if (cleanSql.startsWith('SELECT 1 FROM messages WHERE conversation_id = $1 AND seq > $2 AND role = \'assistant\'')) {
      const [convId, seq] = params;
      const found = this.messages.some(
        m => m.conversation_id === convId && m.seq > Number(seq) && m.role === 'assistant'
      );
      return { rows: found ? [{ '?column?': 1 }] : [], rowCount: found ? 1 : 0 };
    }

    // Load recent messages ordered by seq DESC (both SELECT id, role, content and SELECT id, conversation_id, role, content, seq, created_at)
    if (cleanSql.includes('FROM messages WHERE conversation_id = $1 ORDER BY seq DESC')) {
      const convId = params[0];
      const limit = Number(params[1]);
      const offset = params.length >= 3 ? Number(params[2]) : 0;
      const rows = this.messages
        .filter(m => m.conversation_id === convId)
        .sort((a, b) => b.seq - a.seq || b.id.localeCompare(a.id))
        .slice(offset, offset + limit)
        .map(m => ({ ...m }));
      return { rows, rowCount: rows.length };
    }

    // Insert message (direct user or chat turn)
    if (cleanSql.startsWith('INSERT INTO messages')) {
      let convId: string;
      let role: 'user' | 'assistant';
      let content: string;
      let reqId: string | null;
      let responseMeta: Record<string, unknown> | null = null;
      if (cleanSql.includes("VALUES ($1, 'user'")) {
        convId = params[0];
        role = 'user';
        content = params[1];
        reqId = params[2] ?? null;
      } else if (cleanSql.includes("VALUES ($1, 'assistant'")) {
        convId = params[0];
        role = 'assistant';
        content = params[1];
        reqId = params[2] ?? null;
        if (typeof params[3] === 'string') {
          responseMeta = JSON.parse(params[3]);
        }
      } else {
        convId = params[0];
        role = params[1];
        content = params[2];
        reqId = params[3] ?? null;
      }

      if (
        reqId !== null &&
        this.messages.some(m => m.conversation_id === convId && m.client_request_id === reqId)
      ) {
        throw new Error('duplicate key value violates unique constraint idx_messages_conv_client_req_unique');
      }

      this.seqCounter += 1;
      const msg: MockMessageRow = {
        id: crypto.randomUUID(),
        conversation_id: convId,
        role,
        content,
        seq: this.seqCounter,
        client_request_id: reqId,
        response_metadata: responseMeta,
        created_at: new Date()
      };
      this.messages.push(msg);
      return { rows: [{ ...msg }], rowCount: 1 };
    }

    // Update conversation activity + title
    if (cleanSql.startsWith('UPDATE conversations SET updated_at = NOW(), last_activity_at = NOW(), expires_at = $2, title = COALESCE')) {
      const row = this.conversations.get(params[0]);
      if (row) {
        row.updated_at = new Date();
        row.last_activity_at = new Date();
        row.expires_at = new Date(params[1]);
        if (!row.title && params[2]) {
          row.title = params[2];
        }
        if (cleanSql.includes('clarification_pending = $4')) {
          row.clarification_pending = Boolean(params[3]);
          row.clarification_reason = params[4] ?? null;
          row.clarification_candidate_domains = JSON.parse(params[5] || '[]');
          row.clarification_candidate_record_ids = JSON.parse(params[6] || '[]');
          row.clarification_original_query = params[7] ?? null;
          row.clarification_turns = Number(params[8] ?? 0);
        }
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    throw new Error(`Unhandled SQL in MockPostgresConversationPool: ${cleanSql}`);
  }

  async connect() {
    let heldLockConvId: string | null = null;
    const pool = this;

    const releaseLock = () => {
      if (heldLockConvId && pool.releaseQueue.has(heldLockConvId)) {
        const resolver = pool.releaseQueue.get(heldLockConvId)!;
        pool.releaseQueue.delete(heldLockConvId);
        pool.activeLocks.delete(heldLockConvId);
        heldLockConvId = null;
        resolver();
      }
    };

    return {
      async query(sql: string, params: any[] = []) {
        const cleanSql = sql.replace(/\s+/g, ' ').trim();
        if (cleanSql.includes('FOR UPDATE') && params[0]) {
          const cid = String(params[0]);
          while (pool.activeLocks.has(cid)) {
            await pool.activeLocks.get(cid);
          }
          pool.activeLocks.set(
            cid,
            new Promise<void>(resolve => {
              pool.releaseQueue.set(cid, resolve);
            })
          );
          heldLockConvId = cid;
        }
        const res = await pool.query(sql, params);
        if (cleanSql === 'COMMIT' || cleanSql === 'ROLLBACK') {
          releaseLock();
        }
        return res;
      },
      release() {
        releaseLock();
      }
    };
  }
}

class MemoryAwareStubRagClient implements PythonRagClient {
  calls: PythonRagChatInput[] = [];
  simulateDelayMs = 0;

  isConfigured(): boolean {
    return true;
  }

  async chat(input: PythonRagChatInput): Promise<PythonRagChatResult> {
    this.calls.push(input);
    if (this.simulateDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, this.simulateDelayMs));
    }

    const latest = input.messages[input.messages.length - 1].content.trim();
    const clar = input.clarificationState;

    // Resolve clarification turn
    if (clar?.pending && /internops/i.test(latest)) {
      const eff = `${clar.original_query} (InternOps Portal)`;
      return {
        success: true,
        answer: `Certificates in InternOps Portal are under My Certificates [C1].`,
        response_status: 'answered',
        grounded: true,
        model: 'stub-rag',
        provider: { id: 'python_rag', name: 'Stub Python RAG', mode: 'python-rag' },
        citations: [{ citation_id: 'C1', source_title: 'InternOps My Certificates' }],
        retrieved_sources: [],
        limitations: [],
        needs_clarification: false,
        clarification_questions: [],
        original_query: latest,
        effective_query: eff,
        resolved_from_context: true,
        clarification_state: {
          pending: false,
          reason: null,
          candidate_domains: [],
          candidate_record_ids: [],
          original_query: null,
          clarification_turns: 0
        },
        latencyMs: 5
      };
    }

    // Trigger clarification on bare "Where are certificates?"
    if (/certificates/i.test(latest) && !/internops|student/i.test(latest)) {
      const nextClar: ClarificationStatePayload = {
        pending: true,
        reason: "'certificates' exists in both UpToSkills Student Application and InternOps Portal.",
        candidate_domains: ['student_app', 'internops'],
        candidate_record_ids: ['UPT-STUDENT-CERTIFICATES-001', 'INTERNOPS-CERTIFICATES-001'],
        original_query: latest,
        clarification_turns: 1
      };
      return {
        success: true,
        answer: `Clarification needed: ${nextClar.reason}`,
        response_status: 'clarification_required',
        grounded: true,
        model: 'stub-rag',
        provider: { id: 'python_rag', name: 'Stub Python RAG', mode: 'python-rag' },
        citations: [],
        retrieved_sources: [],
        limitations: [],
        needs_clarification: true,
        clarification_questions: ['Student Application or InternOps Portal?'],
        original_query: latest,
        effective_query: latest,
        resolved_from_context: false,
        clarification_state: nextClar,
        latencyMs: 5
      };
    }

    // Pronoun follow-up uses server-supplied bounded history
    const priorUser = input.messages.slice(0, -1).reverse().find(m => m.role === 'user')?.content;
    const eff = /\bit\b/i.test(latest) && priorUser
      ? `${latest} (context: ${priorUser})`
      : latest;

    return {
      success: true,
      answer: `Answer for ${eff} [C1].`,
      response_status: 'answered',
      grounded: true,
      model: 'stub-rag',
      provider: { id: 'python_rag', name: 'Stub Python RAG', mode: 'python-rag' },
      citations: [{ citation_id: 'C1', source_title: 'UpToSkills Doc' }],
      retrieved_sources: [],
      limitations: [],
      needs_clarification: false,
      clarification_questions: [],
      original_query: latest,
      effective_query: eff,
      resolved_from_context: eff !== latest,
      clarification_state: {
        pending: false,
        reason: null,
        candidate_domains: [],
        candidate_record_ids: [],
        original_query: null,
        clarification_turns: 0
      },
      latencyMs: 5
    };
  }
}

describe('M1 Conversation Persistence, Clarification Memory & Isolation', () => {
  const mockPool = new MockPostgresConversationPool();
  const ragClient = new MemoryAwareStubRagClient();
  const verificationTokens = new Map<string, string>();
  const server = createServer({
    pythonRagClient: ragClient,
    expiryCleanupIntervalMs: 60_000,
    seedUsers: [
      {
        id: 'usr_m1_admin',
        name: 'M1 Admin',
        email: 'm1-admin@test.example',
        password: 'password-admin-123',
        role: 'admin',
        emailVerified: true
      },
      {
        id: 'usr_m1_intern',
        name: 'M1 Intern',
        email: 'm1-intern@test.example',
        password: 'password-intern-123',
        role: 'intern',
        emailVerified: true
      },
      {
        id: 'usr_m1_cand',
        name: 'M1 Candidate',
        email: 'm1-cand@test.example',
        password: 'password-cand-123',
        role: 'candidate',
        emailVerified: true
      }
    ],
    onEmailVerificationToken: ({ email, token }) => {
      verificationTokens.set(email, token);
    }
  });

  let baseUrl = '';
  let adminCookie = '';
  let internCookie = '';
  let candidateCookie = '';

  beforeAll(async () => {
    vi.spyOn(postgresService, 'getPool').mockImplementation(() => mockPool as any);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const loginAdmin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'm1-admin@test.example', password: 'password-admin-123' })
    });
    adminCookie = loginAdmin.headers.get('set-cookie')!.split(';')[0];

    const loginIntern = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'm1-intern@test.example', password: 'password-intern-123' })
    });
    internCookie = loginIntern.headers.get('set-cookie')!.split(';')[0];

    const loginCand = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'm1-cand@test.example', password: 'password-cand-123' })
    });
    candidateCookie = loginCand.headers.get('set-cookie')!.split(';')[0];
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  });

  beforeEach(() => {
    mockPool.conversations.clear();
    mockPool.messages = [];
    ragClient.calls.length = 0;
    ragClient.simulateDelayMs = 0;
  });

  it('supports full conversation CRUD, rename, reset, delete, and cross-user isolation', async () => {
    const createRes = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: internCookie },
      body: JSON.stringify({ assistantType: 'interns_os', title: 'Initial Title' })
    });
    expect(createRes.status).toBe(201);
    const convId = (await createRes.json()).conversation.id as string;

    // Candidate cannot read, rename, or delete Intern's conversation
    const stolenGet = await fetch(`${baseUrl}/api/conversations/${convId}`, {
      headers: { Cookie: candidateCookie }
    });
    expect(stolenGet.status).toBe(404);

    const stolenPatch = await fetch(`${baseUrl}/api/conversations/${convId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: candidateCookie },
      body: JSON.stringify({ title: 'Hijacked' })
    });
    expect(stolenPatch.status).toBe(404);

    // Owner renames conversation
    const patchRes = await fetch(`${baseUrl}/api/conversations/${convId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: internCookie },
      body: JSON.stringify({ title: 'InternOps Certificates Help' })
    });
    expect(patchRes.status).toBe(200);
    expect((await patchRes.json()).conversation.title).toBe('InternOps Certificates Help');

    // List conversations
    const listRes = await fetch(`${baseUrl}/api/conversations`, {
      headers: { Cookie: internCookie }
    });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()).conversations;
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(convId);

    // Delete conversation cascades cleanup
    const delRes = await fetch(`${baseUrl}/api/conversations/${convId}`, {
      method: 'DELETE',
      headers: { Cookie: internCookie }
    });
    expect(delRes.status).toBe(200);

    const afterDel = await fetch(`${baseUrl}/api/conversations/${convId}`, {
      headers: { Cookie: internCookie }
    });
    expect(afterDel.status).toBe(404);
  });

  it('persists clarification state across turns, resolves follow-up, and clears state on reset', async () => {
    const createRes = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: internCookie },
      body: JSON.stringify({ assistantType: 'interns_os' })
    });
    const convId = (await createRes.json()).conversation.id as string;

    // Turn 1: ambiguous query triggers stored pending clarification state
    const t1 = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: internCookie },
      body: JSON.stringify({
        assistant: 'interns_os',
        conversationId: convId,
        messages: [{ role: 'user', content: 'Where are certificates?' }]
      })
    });
    expect(t1.status).toBe(200);
    const b1 = await t1.json();
    expect(b1.needsClarification).toBe(true);
    expect(b1.clarificationState.pending).toBe(true);

    // Verify GET conversation exposes persisted clarification_state + auto-generated title
    const getRes = await fetch(`${baseUrl}/api/conversations/${convId}`, {
      headers: { Cookie: internCookie }
    });
    const convAfterT1 = (await getRes.json()).conversation;
    expect(convAfterT1.clarification_state.pending).toBe(true);
    expect(convAfterT1.clarification_state.original_query).toBe('Where are certificates?');
    expect(convAfterT1.title).toBe('Where are certificates?');

    // Turn 2: one-word clarification resolution loads server clarification state & history
    const t2 = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: internCookie },
      body: JSON.stringify({
        assistant: 'interns_os',
        conversationId: convId,
        messages: [{ role: 'user', content: 'InternOps' }]
      })
    });
    expect(t2.status).toBe(200);
    const b2 = await t2.json();
    expect(b2.needsClarification).toBe(false);
    expect(b2.clarificationState.pending).toBe(false);
    expect(b2.effectiveQuery).toContain('InternOps Portal');
    expect(ragClient.calls[1].clarificationState?.pending).toBe(true);
    expect(ragClient.calls[1].messages).toHaveLength(3); // 2 prior stored + 1 new user turn

    // Reset clears both messages and clarification state
    const resetRes = await fetch(`${baseUrl}/api/conversations/${convId}/reset`, {
      method: 'POST',
      headers: { Cookie: internCookie }
    });
    expect(resetRes.status).toBe(200);
    const msgsAfterReset = await fetch(`${baseUrl}/api/conversations/${convId}/messages`, {
      headers: { Cookie: internCookie }
    });
    expect((await msgsAfterReset.json()).messages).toHaveLength(0);
  });

  it('rejects spoofed client history/clarification fields and enforces 6-turn server history limit', async () => {
    const spoofedPayloads = [
      { assistant: 'public', messages: [{ role: 'user', content: 'Hi' }], history: [{ role: 'user', content: 'Fake' }] },
      { assistant: 'public', messages: [{ role: 'user', content: 'Hi' }], clarificationState: { pending: true } },
      { assistant: 'public', messages: [{ role: 'user', content: 'Hi' }], effectiveQuery: 'Injected' }
    ];
    for (const payload of spoofedPayloads) {
      const res = await fetch(`${baseUrl}/api/ai/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('untrusted_client_fields_forbidden');
    }

    // Create conversation and insert 10 messages
    const createRes = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: candidateCookie },
      body: JSON.stringify({ assistantType: 'public' })
    });
    const convId = (await createRes.json()).conversation.id as string;

    for (let i = 1; i <= 8; i++) {
      await fetch(`${baseUrl}/api/conversations/${convId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: candidateCookie },
        body: JSON.stringify({ role: 'user', content: `Turn ${i}` })
      });
    }

    // Even if client passes fake older turns in `messages`, server ignores them & loads only 6 server turns + latest
    const chatRes = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: candidateCookie },
      body: JSON.stringify({
        assistant: 'public',
        conversationId: convId,
        messages: [
          { role: 'user', content: 'SPOOFED_CLIENT_HISTORY' },
          { role: 'user', content: 'Current question?' }
        ]
      })
    });
    expect(chatRes.status).toBe(200);
    const forwarded = ragClient.calls[0].messages;
    expect(forwarded).toHaveLength(7); // 6 stored server turns + 1 current user message
    expect(forwarded.some(m => m.content.includes('SPOOFED_CLIENT_HISTORY'))).toBe(false);
    expect(forwarded[0].content).toBe('Turn 3');
    expect(forwarded[5].content).toBe('Turn 8');
    expect(forwarded[6].content).toBe('Current question?');
  });

  it('enforces 6 complete turns (12 messages) chronologically, avoids duplicating current prompt, and preserves clarification continuity', async () => {
    const createRes = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: internCookie },
      body: JSON.stringify({ assistantType: 'interns_os' })
    });
    const convId = (await createRes.json()).conversation.id as string;

    // Seed 8 complete (user + assistant) turns = 16 messages directly in PG (exceeding 6 complete turns)
    for (let i = 1; i <= 8; i++) {
      await mockPool.query(
        'INSERT INTO messages (conversation_id, role, content) VALUES ($1, $2, $3)',
        [convId, 'user', `Turn ${i} user`]
      );
      await mockPool.query(
        'INSERT INTO messages (conversation_id, role, content) VALUES ($1, $2, $3)',
        [convId, 'assistant', `Turn ${i} assistant`]
      );
    }

    const chatRes = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: internCookie },
      body: JSON.stringify({
        assistant: 'interns_os',
        conversationId: convId,
        messages: [{ role: 'user', content: 'Where can I see my certificates?' }]
      })
    });
    expect(chatRes.status).toBe(200);
    const body1 = await chatRes.json();
    expect(body1.needsClarification).toBe(true);

    // Verify 6 complete turns (Turns 3..8 = 12 messages, oldest to newest) + 1 current message = 13 total
    const forwarded1 = ragClient.calls[0].messages;
    expect(forwarded1).toHaveLength(13);
    expect(forwarded1.slice(0, 12).map(m => m.content)).toEqual([
      'Turn 3 user',
      'Turn 3 assistant',
      'Turn 4 user',
      'Turn 4 assistant',
      'Turn 5 user',
      'Turn 5 assistant',
      'Turn 6 user',
      'Turn 6 assistant',
      'Turn 7 user',
      'Turn 7 assistant',
      'Turn 8 user',
      'Turn 8 assistant'
    ]);
    expect(forwarded1[12]).toEqual({ role: 'user', content: 'Where can I see my certificates?' });

    // Turn 2: Resolve clarification ("InternOps"); turns 4..8 + clarification ask = 6 complete turns (12 messages)
    const chatRes2 = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: internCookie },
      body: JSON.stringify({
        assistant: 'interns_os',
        conversationId: convId,
        messages: [{ role: 'user', content: 'InternOps' }]
      })
    });
    expect(chatRes2.status).toBe(200);
    const body2 = await chatRes2.json();
    expect(body2.needsClarification).toBe(false);
    expect(body2.effectiveQuery).toContain('InternOps Portal');

    const forwarded2 = ragClient.calls[1].messages;
    expect(forwarded2).toHaveLength(13); // 6 complete turns (Turns 4..8 + clarification exchange) + "InternOps"
    expect(forwarded2[0].content).toBe('Turn 4 user');
    expect(forwarded2[10].content).toBe('Where can I see my certificates?');
    expect(forwarded2[11].role).toBe('assistant');
    expect(forwarded2[12]).toEqual({ role: 'user', content: 'InternOps' });

    // Pre-saved user message reuse via stable userMessageId (no duplicate user row in PG)
    const preSavedRes = await fetch(`${baseUrl}/api/conversations/${convId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: internCookie },
      body: JSON.stringify({ role: 'user', content: 'How do I open it?' })
    });
    expect(preSavedRes.status).toBe(201);
    const preSavedMsgId = (await preSavedRes.json()).data.id as string;

    const chatRes3 = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: internCookie },
      body: JSON.stringify({
        assistant: 'interns_os',
        conversationId: convId,
        userMessageId: preSavedMsgId,
        messages: [{ role: 'user', content: 'How do I open it?' }]
      })
    });
    expect(chatRes3.status).toBe(200);
    const forwarded3 = ragClient.calls[2].messages;
    expect(forwarded3.filter(m => m.content === 'How do I open it?')).toHaveLength(1);
    expect(mockPool.messages.filter(m => m.conversation_id === convId && m.content === 'How do I open it?')).toHaveLength(1);

    // Legitimate consecutive identical user questions across completed turns are BOTH preserved
    const repeat1 = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: internCookie },
      body: JSON.stringify({
        assistant: 'interns_os',
        conversationId: convId,
        messages: [{ role: 'user', content: 'Show my Arena rewards' }]
      })
    });
    expect(repeat1.status).toBe(200);
    const repeat2 = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: internCookie },
      body: JSON.stringify({
        assistant: 'interns_os',
        conversationId: convId,
        messages: [{ role: 'user', content: 'Show my Arena rewards' }]
      })
    });
    expect(repeat2.status).toBe(200);
    expect(
      mockPool.messages.filter(
        m => m.conversation_id === convId && m.role === 'user' && m.content === 'Show my Arena rewards'
      )
    ).toHaveLength(2);

    // Cross-user isolation remains enforced even after > 6 turns
    const candForbidden = await fetch(`${baseUrl}/api/conversations/${convId}/messages`, {
      headers: { Cookie: candidateCookie }
    });
    expect(candForbidden.status).toBe(404);
  });

  it('supports isolated anonymous public conversations, enforces CSRF on anon cookies, and blocks anonymous interns_os access', async () => {
    // Anonymous cannot create interns_os
    const anonInternsOs = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assistantType: 'interns_os' })
    });
    expect(anonInternsOs.status).toBe(401);

    // Anonymous A creates public conversation and gets opaque HttpOnly anon cookie
    const anonCreateA = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assistantType: 'public' })
    });
    expect(anonCreateA.status).toBe(201);
    const anonCookieA = anonCreateA.headers.get('set-cookie')!.split(';')[0];
    const convA = (await anonCreateA.json()).conversation;
    expect(convA.is_anonymous).toBe(true);
    expect(convA.user_id).toBeNull();

    // Anonymous B creates another public conversation
    const anonCreateB = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assistantType: 'public' })
    });
    const anonCookieB = anonCreateB.headers.get('set-cookie')!.split(';')[0];
    const convB = (await anonCreateB.json()).conversation;

    // Anonymous A cannot access Anonymous B's conversation
    const crossAnon = await fetch(`${baseUrl}/api/conversations/${convB.id}`, {
      headers: { Cookie: anonCookieA }
    });
    expect(crossAnon.status).toBe(404);

    // Authenticated user cannot access Anonymous A's conversation
    const authedOnAnon = await fetch(`${baseUrl}/api/conversations/${convA.id}`, {
      headers: { Cookie: candidateCookie }
    });
    expect(authedOnAnon.status).toBe(404);

    // Anonymous A can chat in its own public conversation
    const chatA = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: anonCookieA },
      body: JSON.stringify({
        assistant: 'public',
        conversationId: convA.id,
        messages: [{ role: 'user', content: 'Tell me about Arena' }]
      })
    });
    expect(chatA.status).toBe(200);
    expect(ragClient.calls[0].authContext.anonymous).toBe(true);

    // Anonymous cookie mutations from unauthorized cross-site origins are blocked by CSRF protection
    for (const [csrfMethod, csrfPath, csrfBody] of [
      ['PATCH', `/api/conversations/${convA.id}`, { title: 'CrossSite Rename' }],
      ['DELETE', `/api/conversations/${convA.id}`, undefined],
      ['POST', `/api/ai/chat`, { assistant: 'public', conversationId: convA.id, messages: [{ role: 'user', content: 'CSRF' }] }]
    ] as const) {
      const csrfRes = await fetch(`${baseUrl}${csrfPath}`, {
        method: csrfMethod,
        headers: {
          'Content-Type': 'application/json',
          Cookie: anonCookieA,
          Origin: 'https://evil.example',
          'Sec-Fetch-Site': 'cross-site'
        },
        body: csrfBody ? JSON.stringify(csrfBody) : undefined
      });
      expect(csrfRes.status).toBe(403);
      expect((await csrfRes.json()).code).toBe('csrf_forbidden');
    }
  });

  it('prevents cross-scope access, short-circuits pre-RAG and concurrent requestId retries, and throttles expiry cleanup', async () => {
    const createPub = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: internCookie },
      body: JSON.stringify({ assistantType: 'public' })
    });
    const pubConvId = (await createPub.json()).conversation.id as string;

    // Even same intern user cannot use a `public` conversation inside `interns_os`
    const crossScope = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: internCookie },
      body: JSON.stringify({
        assistant: 'interns_os',
        conversationId: pubConvId,
        messages: [{ role: 'user', content: 'Show my tasks' }]
      })
    });
    expect(crossScope.status).toBe(404);

    // Pre-RAG idempotent retry does NOT invoke Python RAG a second time
    const dup1 = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: internCookie },
      body: JSON.stringify({
        assistant: 'public',
        conversationId: pubConvId,
        requestId: 'req-same-1',
        messages: [{ role: 'user', content: 'Hello idempotent' }]
      })
    });
    expect(dup1.status).toBe(200);
    expect(ragClient.calls).toHaveLength(1);

    const dup2 = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: internCookie },
      body: JSON.stringify({
        assistant: 'public',
        conversationId: pubConvId,
        requestId: 'req-same-1',
        messages: [{ role: 'user', content: 'Hello idempotent' }]
      })
    });
    expect(dup2.status).toBe(200);
    const dup2Json = await dup2.json();
    expect(dup2Json.duplicate).toBe(true);
    expect(ragClient.calls).toHaveLength(1); // Strictly zero duplicate RAG invocation

    // Concurrent identical requestId retries coalesce so Python RAG runs ONLY ONCE and writes only 1 turn pair
    ragClient.simulateDelayMs = 40;
    const [concRetryA, concRetryB] = await Promise.all([
      fetch(`${baseUrl}/api/ai/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: internCookie },
        body: JSON.stringify({
          assistant: 'public',
          conversationId: pubConvId,
          requestId: 'req-conc-retry',
          messages: [{ role: 'user', content: 'Concurrent same id' }]
        })
      }),
      fetch(`${baseUrl}/api/ai/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: internCookie },
        body: JSON.stringify({
          assistant: 'public',
          conversationId: pubConvId,
          requestId: 'req-conc-retry',
          messages: [{ role: 'user', content: 'Concurrent same id' }]
        })
      })
    ]);
    expect(concRetryA.status).toBe(200);
    expect(concRetryB.status).toBe(200);
    const concPayloads = [await concRetryA.json(), await concRetryB.json()];
    expect(concPayloads.filter(p => p.duplicate).length).toBe(1);
    expect(ragClient.calls).toHaveLength(2); // Exactly +1 RAG call total for concurrent retries

    // Concurrent distinct turns serialize via FOR UPDATE without interleaving [u1, a1, u2, a2]
    ragClient.simulateDelayMs = 20;
    await Promise.all([
      fetch(`${baseUrl}/api/ai/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: internCookie },
        body: JSON.stringify({
          assistant: 'public',
          conversationId: pubConvId,
          messages: [{ role: 'user', content: 'Concurrent First' }]
        })
      }),
      fetch(`${baseUrl}/api/ai/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: internCookie },
        body: JSON.stringify({
          assistant: 'public',
          conversationId: pubConvId,
          messages: [{ role: 'user', content: 'Concurrent Second' }]
        })
      })
    ]);

    const hist = await fetch(`${baseUrl}/api/conversations/${pubConvId}/messages`, {
      headers: { Cookie: internCookie }
    });
    const msgs = (await hist.json()).messages;
    // 2 (req-same-1) + 2 (req-conc-retry) + 4 (concurrent distinct) = 8 alternating messages
    expect(msgs).toHaveLength(8);
    expect(msgs.map((m: any) => m.role)).toEqual([
      'user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant'
    ]);

    // Expired conversation is immediately rejected with 404 without hammering full-table deletes on every request
    const cleanupCountBefore = mockPool.cleanupCalls.length;
    mockPool.conversations.get(pubConvId)!.expires_at = new Date(Date.now() - 1000);
    const expiredGet1 = await fetch(`${baseUrl}/api/conversations/${pubConvId}`, {
      headers: { Cookie: internCookie }
    });
    const expiredGet2 = await fetch(`${baseUrl}/api/conversations/${pubConvId}`, {
      headers: { Cookie: internCookie }
    });
    expect(expiredGet1.status).toBe(404);
    expect(expiredGet2.status).toBe(404);
    expect(mockPool.cleanupCalls.length - cleanupCountBefore).toBeLessThanOrEqual(1);

    // Explicit bounded batch purge removes expired entries without unbounded scan
    const purged = await purgeExpiredConversationsBatch(mockPool as any, { force: true, batchSize: 10 });
    expect(purged).toBe(1);
    expect(mockPool.conversations.has(pubConvId)).toBe(false);
  });

  it('enforces current InternOps role and email verification across every conversation endpoint while preserving 404 isolation', async () => {
    // Register & promote a dedicated intern so we can test email revocation + role demotion cleanly
    const targetEmail = `m1-rev-${Date.now()}@test.example`;
    await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Revocable Intern', email: targetEmail, password: 'strong-pass-123' })
    });
    const verifyTok = verificationTokens.get(targetEmail);
    expect(verifyTok).toBeTruthy();
    await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: verifyTok })
    });
    const promoRes = await fetch(`${baseUrl}/api/admin/interns/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ email: targetEmail, role: 'intern', internId: 'INT-M1REV-1' })
    });
    expect(promoRes.status).toBe(200);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: targetEmail, password: 'strong-pass-123' })
    });
    const targetCookie = loginRes.headers.get('set-cookie')!.split(';')[0];

    const createOps = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: targetCookie },
      body: JSON.stringify({ assistantType: 'interns_os', title: 'Private Ops Thread' })
    });
    expect(createOps.status).toBe(201);
    const opsConvId = (await createOps.json()).conversation.id as string;

    const createPub = await fetch(`${baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: targetCookie },
      body: JSON.stringify({ assistantType: 'public', title: 'Public Thread' })
    });
    expect(createPub.status).toBe(201);
    const pubConvId = (await createPub.json()).conversation.id as string;

    // 1. Revoke email verification by changing email
    const newEmail = `m1-rev-changed-${Date.now()}@test.example`;
    const patchProf = await fetch(`${baseUrl}/api/auth/profile`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: targetCookie },
      body: JSON.stringify({ name: 'Revocable Intern', email: newEmail })
    });
    expect(patchProf.status).toBe(200);

    // Every interns_os endpoint must deny unverified email with 403 while public remains accessible
    const listFiltered = await fetch(`${baseUrl}/api/conversations`, { headers: { Cookie: targetCookie } });
    expect(listFiltered.status).toBe(200);
    expect((await listFiltered.json()).conversations.map((c: any) => c.id)).toEqual([pubConvId]);

    expect((await fetch(`${baseUrl}/api/conversations?assistantType=interns_os`, { headers: { Cookie: targetCookie } })).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/conversations/${opsConvId}`, { headers: { Cookie: targetCookie } })).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/conversations/${opsConvId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: targetCookie },
      body: JSON.stringify({ title: 'Should Fail' })
    })).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/conversations/${opsConvId}/messages`, { headers: { Cookie: targetCookie } })).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/conversations/${opsConvId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: targetCookie },
      body: JSON.stringify({ role: 'user', content: 'Should fail' })
    })).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/conversations/${opsConvId}/reset`, {
      method: 'POST',
      headers: { Cookie: targetCookie }
    })).status).toBe(403);
    expect((await fetch(`${baseUrl}/api/conversations/${opsConvId}`, {
      method: 'DELETE',
      headers: { Cookie: targetCookie }
    })).status).toBe(403);

    // Public thread remains usable
    expect((await fetch(`${baseUrl}/api/conversations/${pubConvId}`, { headers: { Cookie: targetCookie } })).status).toBe(200);

    // 2. Re-verify email, then demote role to candidate
    const verifyTok2 = verificationTokens.get(newEmail)!;
    await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: verifyTok2 })
    });
    const demoteRes = await fetch(`${baseUrl}/api/admin/interns/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ email: newEmail, role: 'candidate' })
    });
    expect(demoteRes.status).toBe(200);

    // M2-A revokes existing sessions on role demotion -> old cookie returns 401
    expect((await fetch(`${baseUrl}/api/conversations/${opsConvId}`, { headers: { Cookie: targetCookie } })).status).toBe(401);

    // Re-logging in as the now-demoted candidate session -> 403 forbidden on every interns_os endpoint
    const reloginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: newEmail, password: 'strong-pass-123' })
    });
    expect(reloginRes.status).toBe(200);
    const demotedCookie = reloginRes.headers.get('set-cookie')!.split(';')[0];

    for (const [m, p, b] of [
      ['GET', '/api/conversations?assistantType=interns_os', undefined],
      ['GET', `/api/conversations/${opsConvId}`, undefined],
      ['PATCH', `/api/conversations/${opsConvId}`, { title: 'Demoted' }],
      ['GET', `/api/conversations/${opsConvId}/messages`, undefined],
      ['POST', `/api/conversations/${opsConvId}/messages`, { role: 'user', content: 'Demoted' }],
      ['POST', `/api/conversations/${opsConvId}/reset`, undefined],
      ['DELETE', `/api/conversations/${opsConvId}`, undefined]
    ] as const) {
      const r = await fetch(`${baseUrl}${p}`, {
        method: m,
        headers: { 'Content-Type': 'application/json', Cookie: demotedCookie },
        body: b ? JSON.stringify(b) : undefined
      });
      expect(r.status).toBe(403);
      expect((await r.json()).code).toBe('forbidden');
    }

    // List endpoint hides interns_os conversations from demoted candidate while retaining public
    const demotedList = await fetch(`${baseUrl}/api/conversations`, { headers: { Cookie: demotedCookie } });
    expect(demotedList.status).toBe(200);
    expect((await demotedList.json()).conversations.map((c: any) => c.id)).toEqual([pubConvId]);

    // 3. Another user's conversation ID still returns 404 (no IDOR / existence leak)
    expect((await fetch(`${baseUrl}/api/conversations/${opsConvId}`, { headers: { Cookie: candidateCookie } })).status).toBe(404);
  });
});
