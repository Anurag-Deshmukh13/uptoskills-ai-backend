import { createHmac, randomBytes } from 'node:crypto';

export const CANONICAL_ROLES = ['candidate', 'intern', 'team_lead', 'admin'] as const;
export type CanonicalRole = (typeof CANONICAL_ROLES)[number];

export const PUBLIC_REGISTER_ROLES = ['candidate'] as const;
export const INTERNOPS_ROLES = ['intern', 'team_lead', 'admin'] as const;
export const PROVISIONABLE_ROLES = ['candidate', 'intern', 'team_lead'] as const;
export type ProvisionableRole = (typeof PROVISIONABLE_ROLES)[number];

const PRIVILEGED_FORBIDDEN_SIGNUP_ROLES = new Set([
  'intern',
  'team_lead',
  'admin',
  'internops',
  'corporate',
  'campus',
  'staff',
  'manager',
  'hr',
  'mentor',
  'faculty',
  'superadmin',
  'super_admin',
]);

export function normalizeCanonicalRole(raw: unknown): CanonicalRole | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if ((CANONICAL_ROLES as readonly string[]).includes(normalized)) {
    return normalized as CanonicalRole;
  }
  return null;
}

export function normalizeProvisionableRole(raw: unknown): ProvisionableRole | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if ((PROVISIONABLE_ROLES as readonly string[]).includes(normalized)) {
    return normalized as ProvisionableRole;
  }
  return null;
}

export function isPrivilegedSignupRole(raw: unknown): boolean {
  if (typeof raw !== 'string') {
    return false;
  }
  return PRIVILEGED_FORBIDDEN_SIGNUP_ROLES.has(raw.trim().toLowerCase());
}

export function isInternOpsRole(raw: unknown): boolean {
  const role = normalizeCanonicalRole(raw);
  return role !== null && (INTERNOPS_ROLES as readonly string[]).includes(role);
}

export function isAdminRole(raw: unknown): boolean {
  return normalizeCanonicalRole(raw) === 'admin';
}

export interface PythonRagAssertionClaims {
  userId?: string | null;
  sessionId?: string | null;
  roles: readonly CanonicalRole[];
  emailVerified?: boolean;
  anonymous?: boolean;
  tenantId?: string | null;
}

export interface MintPythonRagTokenOptions {
  secret?: string;
  ttlSeconds?: number;
}

function toBase64Url(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf-8') : input;
  return buf.toString('base64url');
}

export function resolveInternalRagAuthSecret(explicitSecret?: string): string {
  return (
    explicitSecret ??
    process.env.RAG_INTERNAL_AUTH_SECRET ??
    process.env.NODE_PYTHON_AUTH_SECRET ??
    ''
  ).trim();
}

/**
 * Mints a short-lived HS256 assertion verified by Python `NodeGatewayAuthProvider`.
 * Never signs uncanonical roles or unverified InternOps/admin sessions.
 */
export function mintPythonRagServiceToken(
  claims: PythonRagAssertionClaims,
  options: MintPythonRagTokenOptions = {}
): string {
  const secret = resolveInternalRagAuthSecret(options.secret);
  if (secret.length < 16) {
    throw new Error('RAG_INTERNAL_AUTH_SECRET is not configured for Node-to-Python authentication.');
  }

  const normalizedRoles = claims.roles
    .map((r) => normalizeCanonicalRole(r))
    .filter((r): r is CanonicalRole => r !== null);
  if (normalizedRoles.length === 0 || normalizedRoles.length !== claims.roles.length) {
    throw new Error('Cannot mint Node-to-Python token with non-canonical roles.');
  }

  const anonymous = claims.anonymous === true;
  if (anonymous) {
    if (normalizedRoles.some((r) => isInternOpsRole(r))) {
      throw new Error('Anonymous service assertions cannot claim privileged roles.');
    }
  } else {
    const uid = (claims.userId || '').trim();
    if (!uid) {
      throw new Error('Authenticated service assertion requires non-empty userId.');
    }
    if (normalizedRoles.some((r) => isInternOpsRole(r)) && claims.emailVerified !== true) {
      throw new Error('Verified email is required before asserting privileged InternOps roles.');
    }
  }

  const ttlSeconds = Math.max(15, Math.min(300, Math.floor(options.ttlSeconds ?? 60)));
  const nowSec = Math.floor(Date.now() / 1000);
  const headerSegment = toBase64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadSegment = toBase64Url(
    JSON.stringify({
      iss: 'uptoskills-node-api',
      aud: 'uptoskills-python-rag',
      sub: anonymous ? '' : String(claims.userId || '').trim(),
      session_id: claims.sessionId ? String(claims.sessionId).trim() : null,
      tenant_id: claims.tenantId ? String(claims.tenantId).trim() : null,
      roles: normalizedRoles,
      email_verified: claims.emailVerified === true,
      anonymous,
      iat: nowSec,
      exp: nowSec + ttlSeconds,
      jti: randomBytes(16).toString('hex'),
    })
  );

  const signingInput = `${headerSegment}.${payloadSegment}`;
  const sig = createHmac('sha256', secret).update(signingInput, 'utf-8').digest();
  return `${signingInput}.${toBase64Url(sig)}`;
}
