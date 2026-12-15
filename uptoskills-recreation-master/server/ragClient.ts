import { CanonicalRole, mintPythonRagServiceToken, resolveInternalRagAuthSecret } from './rbac';

export interface PythonRagChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface ClarificationStatePayload {
  pending: boolean;
  reason: string | null;
  candidate_domains: string[];
  candidate_record_ids: string[];
  original_query: string | null;
  clarification_turns: number;
}

export interface PythonRagAuthAssertionInput {
  userId?: string | null;
  sessionId?: string | null;
  roles: CanonicalRole[];
  emailVerified?: boolean;
  anonymous: boolean;
}

export interface PythonRagChatInput {
  assistant: 'public' | 'interns_os';
  messages: PythonRagChatTurn[];
  conversationId?: string;
  documentIds?: string[];
  topK?: number;
  clarificationState?: ClarificationStatePayload | null;
  authContext: PythonRagAuthAssertionInput;
}

export interface PythonRagProviderInfo {
  id: string;
  name: string;
  mode: string;
  generation_provider?: string | null;
  generation_model?: string | null;
  storage_backend?: string | null;
}

export interface PythonRagChatResult {
  success: boolean;
  answer: string;
  response_status?: string;
  grounded: boolean;
  model: string;
  provider: PythonRagProviderInfo;
  citations: Array<Record<string, unknown>>;
  retrieved_sources?: Array<Record<string, unknown>>;
  limitations?: string[];
  needs_clarification?: boolean;
  clarification_questions?: string[];
  effective_query?: string;
  original_query?: string;
  resolved_from_context?: boolean;
  clarification_state?: ClarificationStatePayload | null;
  latencyMs: number;
}

export interface PythonRagClient {
  isConfigured(): boolean;
  chat(input: PythonRagChatInput): Promise<PythonRagChatResult>;
}

function normalizeReturnedClarificationState(raw: unknown): ClarificationStatePayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const candidateDomains = Array.isArray(obj.candidate_domains)
    ? obj.candidate_domains.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  const candidateRecordIds = Array.isArray(obj.candidate_record_ids)
    ? obj.candidate_record_ids.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  const turnsRaw = typeof obj.clarification_turns === 'number' && Number.isFinite(obj.clarification_turns)
    ? Math.max(0, Math.floor(obj.clarification_turns))
    : 0;
  return {
    pending: obj.pending === true,
    reason: typeof obj.reason === 'string' && obj.reason.trim().length > 0 ? obj.reason : null,
    candidate_domains: candidateDomains,
    candidate_record_ids: candidateRecordIds,
    original_query:
      typeof obj.original_query === 'string' && obj.original_query.trim().length > 0
        ? obj.original_query
        : null,
    clarification_turns: turnsRaw,
  };
}

export class PythonRagUnavailableError extends Error {
  readonly statusCode: number;
  readonly errorCode: string;

  constructor(statusCode: number, message: string, errorCode = 'rag_service_unavailable') {
    super(message);
    this.name = 'PythonRagUnavailableError';
    this.statusCode = statusCode;
    this.errorCode = errorCode;
  }
}

export interface HttpPythonRagClientOptions {
  baseUrl?: string;
  sharedSecret?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export class HttpPythonRagClient implements PythonRagClient {
  private readonly explicitBaseUrl?: string;
  private readonly explicitSecret?: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: HttpPythonRagClientOptions = {}) {
    this.explicitBaseUrl = options.baseUrl;
    this.explicitSecret = options.sharedSecret;
    this.timeoutMs = Math.max(1000, options.timeoutMs ?? 20_000);
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private getBaseUrl(): string {
    return (
      this.explicitBaseUrl ??
      process.env.PYTHON_RAG_URL ??
      process.env.RAG_INTERNAL_API_URL ??
      ''
    )
      .trim()
      .replace(/\/+$/, '');
  }

  private getSecret(): string {
    return resolveInternalRagAuthSecret(this.explicitSecret);
  }

  isConfigured(): boolean {
    return this.getBaseUrl().length > 0 && this.getSecret().length >= 16;
  }

  async chat(input: PythonRagChatInput): Promise<PythonRagChatResult> {
    const baseUrl = this.getBaseUrl();
    const secret = this.getSecret();
    if (!baseUrl || secret.length < 16) {
      throw new PythonRagUnavailableError(
        503,
        'Python RAG service is not configured; fail-closed without direct LLM bypass.',
        'rag_service_unconfigured'
      );
    }

    let s2sToken: string;
    try {
      s2sToken = mintPythonRagServiceToken(
        {
          userId: input.authContext.userId,
          sessionId: input.authContext.sessionId,
          roles: input.authContext.roles,
          emailVerified: input.authContext.emailVerified,
          anonymous: input.authContext.anonymous,
        },
        { secret }
      );
    } catch (err) {
      throw new PythonRagUnavailableError(
        403,
        err instanceof Error ? err.message : 'Unable to issue trusted Python RAG identity assertion.',
        'rag_auth_assertion_rejected'
      );
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchFn(`${baseUrl}/internal/v1/rag/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Service-Token': s2sToken,
        },
        body: JSON.stringify({
          assistant: input.assistant,
          messages: input.messages,
          conversation_id: input.conversationId ?? null,
          document_ids: input.documentIds ?? null,
          top_k: input.topK ?? null,
          clarification_state: input.clarificationState ?? null,
        }),
        signal: controller.signal,
      });

      const rawText = await response.text();
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
      } catch {
        parsed = null;
      }

      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          throw new PythonRagUnavailableError(
            403,
            typeof parsed?.detail === 'string' ? parsed.detail : 'Access denied by Python RAG authorization policy.',
            'rag_authorization_denied'
          );
        }
        throw new PythonRagUnavailableError(
          response.status >= 500 ? 503 : 502,
          typeof parsed?.detail === 'string'
            ? parsed.detail
            : `Python RAG service returned status ${response.status}.`,
          'rag_service_unavailable'
        );
      }

      if (!parsed || typeof parsed.answer !== 'string' || typeof parsed.grounded !== 'boolean') {
        throw new PythonRagUnavailableError(
          502,
          'Python RAG service returned an invalid response contract.',
          'rag_invalid_response'
        );
      }

      const providerObj =
        parsed.provider && typeof parsed.provider === 'object'
          ? (parsed.provider as Record<string, unknown>)
          : {};

      return {
        success: parsed.success !== false,
        answer: parsed.answer,
        response_status: typeof parsed.response_status === 'string' ? parsed.response_status : undefined,
        grounded: parsed.grounded,
        model: typeof parsed.model === 'string' ? parsed.model : 'python-rag-orchestrator',
        provider: {
          id: typeof providerObj.id === 'string' ? providerObj.id : 'python_rag',
          name: typeof providerObj.name === 'string' ? providerObj.name : 'UpToSkills Python RAG Pipeline',
          mode: typeof providerObj.mode === 'string' ? providerObj.mode : 'python-rag',
          generation_provider:
            typeof providerObj.generation_provider === 'string' ? providerObj.generation_provider : null,
          generation_model:
            typeof providerObj.generation_model === 'string' ? providerObj.generation_model : null,
          storage_backend: typeof providerObj.storage_backend === 'string' ? providerObj.storage_backend : null,
        },
        citations: Array.isArray(parsed.citations) ? (parsed.citations as Array<Record<string, unknown>>) : [],
        retrieved_sources: Array.isArray(parsed.retrieved_sources)
          ? (parsed.retrieved_sources as Array<Record<string, unknown>>)
          : [],
        limitations: Array.isArray(parsed.limitations) ? (parsed.limitations as string[]) : [],
        needs_clarification: parsed.needs_clarification === true,
        clarification_questions: Array.isArray(parsed.clarification_questions)
          ? (parsed.clarification_questions as string[])
          : [],
        effective_query: typeof parsed.effective_query === 'string' ? parsed.effective_query : undefined,
        original_query: typeof parsed.original_query === 'string' ? parsed.original_query : undefined,
        resolved_from_context: parsed.resolved_from_context === true,
        clarification_state: normalizeReturnedClarificationState(parsed.clarification_state),
        latencyMs: typeof parsed.latencyMs === 'number' ? parsed.latencyMs : 0,
      };
    } catch (err) {
      if (err instanceof PythonRagUnavailableError) {
        throw err;
      }
      throw new PythonRagUnavailableError(
        503,
        'Python RAG service is unreachable; fail-closed without direct LLM fallback.',
        'rag_service_unavailable'
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
