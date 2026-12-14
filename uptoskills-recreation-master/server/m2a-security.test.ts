import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AddressInfo } from 'net';
import { createServer } from './index';
import { mintPythonRagServiceToken } from './rbac';
import { PythonRagChatInput, PythonRagChatResult, PythonRagClient } from './ragClient';

class StubPythonRagClient implements PythonRagClient {
  lastCall: PythonRagChatInput | null = null;
  isConfigured(): boolean {
    return true;
  }
  async chat(input: PythonRagChatInput): Promise<PythonRagChatResult> {
    this.lastCall = input;
    return {
      success: true,
      answer: 'Verified RAG answer [C1].',
      response_status: 'answered',
      grounded: true,
      model: 'nvidia/nemotron-3.5-super-vl:free',
      provider: { id: 'python_rag', name: 'UpToSkills Python RAG Pipeline', mode: 'python-rag' },
      citations: [],
      retrieved_sources: [],
      limitations: [],
      latencyMs: 5
    };
  }
}

describe('M2-A privilege escalation, provisioning, session, and chat security controls', () => {
  const adminEmail = `m2a-admin-${Date.now()}@test.example`;
  const verificationTokens = new Map<string, string>();
  const stubRag = new StubPythonRagClient();
  const server = createServer({
    pythonRagClient: stubRag,
    seedUsers: [
      {
        name: 'M2A Admin',
        email: adminEmail,
        password: 'admin-strong-password',
        role: 'admin',
        emailVerified: true
      }
    ],
    onEmailVerificationToken: ({ email, token }) => {
      verificationTokens.set(email, token);
    }
  });
  let baseUrl = '';
  let adminCookie = '';

  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;

    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: 'admin-strong-password' })
    });
    expect(adminLogin.status).toBe(200);
    adminCookie = adminLogin.headers.get('set-cookie')!.split(';')[0];
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });

  async function signupCandidate(suffix: string) {
    const email = `m2a-${suffix}-${Date.now()}@test.example`;
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: `User ${suffix}`, email, password: 'candidate-password' })
    });
    expect(reg.status).toBe(201);
    const body = await reg.json();
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'candidate-password' })
    });
    expect(login.status).toBe(200);
    return {
      userId: body.user.id as string,
      email,
      cookie: login.headers.get('set-cookie')!.split(';')[0]
    };
  }

  async function verifyEmail(email: string) {
    const token = verificationTokens.get(email);
    expect(token).toBeTruthy();
    const res = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    });
    expect(res.status).toBe(200);
    // Token is single-use.
    const replay = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    });
    expect(replay.status).toBe(400);
  }

  it('rejects privileged and spoofed roles on public /api/auth/register', async () => {
    for (const badRole of ['intern', 'team_lead', 'admin', 'corporate', 'campus', 'staff', 'unknown_role']) {
      const res = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Privilege Attacker',
          email: `priv-${badRole}-${Date.now()}@test.example`,
          password: 'secure-password',
          role: badRole,
          internId: 'INT-FORGED-999'
        })
      });
      expect(res.status).toBe(403);
      const json = await res.json();
      expect(json.code).toBe('forbidden_role_registration');
      expect(json.user).toBeUndefined();
    }
  });

  it('blocks non-admin provisioning, unverified intern promotion, and admin self-promotion', async () => {
    const candidate = await signupCandidate('unverified');

    // Unauthenticated provisioning attempt -> 401
    const unauth = await fetch(`${baseUrl}/api/admin/interns/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: candidate.email, role: 'intern' })
    });
    expect(unauth.status).toBe(401);

    // Candidate cannot call admin provisioning -> 403
    const selfProv = await fetch(`${baseUrl}/api/admin/interns/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: candidate.cookie },
      body: JSON.stringify({ email: candidate.email, role: 'intern' })
    });
    expect(selfProv.status).toBe(403);

    // Even admin cannot promote an UNVERIFIED account to intern -> 403
    const unverifiedProv = await fetch(`${baseUrl}/api/admin/interns/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ email: candidate.email, role: 'intern' })
    });
    expect(unverifiedProv.status).toBe(403);
    expect((await unverifiedProv.json()).code).toBe('email_not_verified');

    // Admin cannot mint another admin through intern provisioning -> 403
    await verifyEmail(candidate.email);
    const adminProv = await fetch(`${baseUrl}/api/admin/interns/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ email: candidate.email, role: 'admin' })
    });
    expect(adminProv.status).toBe(403);
    expect((await adminProv.json()).code).toBe('forbidden_provision_role');
  });

  it('supports controlled single-use email-bound intern invite redemption and blocks forged redemption', async () => {
    const invitee = await signupCandidate('invitee');
    const attacker = await signupCandidate('attacker');
    await verifyEmail(attacker.email);

    const inviteRes = await fetch(`${baseUrl}/api/admin/interns/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ email: invitee.email, role: 'team_lead', internId: 'INT-LEAD-2026' })
    });
    expect(inviteRes.status).toBe(201);
    const { inviteToken } = await inviteRes.json();
    expect(inviteToken).toBeTruthy();

    // Unverified invitee cannot redeem invite yet.
    const unverifiedRedeem = await fetch(`${baseUrl}/api/auth/accept-intern-invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: invitee.cookie },
      body: JSON.stringify({ token: inviteToken })
    });
    expect(unverifiedRedeem.status).toBe(403);
    expect((await unverifiedRedeem.json()).code).toBe('email_not_verified');

    // Verified attacker with a DIFFERENT email cannot hijack invite.
    const hijackRedeem = await fetch(`${baseUrl}/api/auth/accept-intern-invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: attacker.cookie },
      body: JSON.stringify({ token: inviteToken })
    });
    expect(hijackRedeem.status).toBe(403);
    expect((await hijackRedeem.json()).code).toBe('invite_email_mismatch');

    // Invitee verifies email, attempts forged role override (rejected 400), then claims validly.
    await verifyEmail(invitee.email);
    const forgedRoleRedeem = await fetch(`${baseUrl}/api/auth/accept-intern-invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: invitee.cookie },
      body: JSON.stringify({ token: inviteToken, role: 'admin' })
    });
    expect(forgedRoleRedeem.status).toBe(400);

    const okRedeem = await fetch(`${baseUrl}/api/auth/accept-intern-invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: invitee.cookie },
      body: JSON.stringify({ token: inviteToken })
    });
    expect(okRedeem.status).toBe(200);
    const okBody = await okRedeem.json();
    expect(okBody.user.role).toBe('team_lead');
    expect(okBody.user.internId).toBe('INT-LEAD-2026');

    // Existing invitee session immediately reflects team_lead access across tasks and interns_os chat.
    const tasksRes = await fetch(`${baseUrl}/api/tasks`, { headers: { Cookie: invitee.cookie } });
    expect(tasksRes.status).toBe(200);
    const chatRes = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: invitee.cookie },
      body: JSON.stringify({
        assistant: 'interns_os',
        messages: [{ role: 'user', content: 'Show my tasks' }]
      })
    });
    expect(chatRes.status).toBe(200);
    expect(stubRag.lastCall?.authContext.roles).toEqual(['team_lead']);

    // Changing email resets email_verified and immediately suspends InternOps access until re-verified.
    const changedEmail = `changed-${Date.now()}@test.example`;
    const profRes = await fetch(`${baseUrl}/api/auth/profile`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: invitee.cookie },
      body: JSON.stringify({ name: 'Changed Email Lead', email: changedEmail })
    });
    expect(profRes.status).toBe(200);
    expect((await profRes.json()).emailVerified).toBe(false);

    const suspendedChat = await fetch(`${baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: invitee.cookie },
      body: JSON.stringify({
        assistant: 'interns_os',
        messages: [{ role: 'user', content: 'Show my tasks' }]
      })
    });
    expect(suspendedChat.status).toBe(403);
    expect((await suspendedChat.json()).code).toBe('email_not_verified');

    // Re-verify then demote back to candidate: active session must be revoked immediately.
    await verifyEmail(changedEmail);
    const demote = await fetch(`${baseUrl}/api/admin/interns/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ email: changedEmail, role: 'candidate' })
    });
    expect(demote.status).toBe(200);
    const revokedMe = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: invitee.cookie } });
    expect(revokedMe.status).toBe(401);
  });

  it('blocks cross-origin cookie mutations (CSRF) and validates S2S JWT signer invariants', async () => {
    const candidate = await signupCandidate('csrf');
    const csrfRes = await fetch(`${baseUrl}/api/auth/profile`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: candidate.cookie,
        Origin: 'https://evil-attacker.example',
        'Sec-Fetch-Site': 'cross-site'
      },
      body: JSON.stringify({ name: 'Pwned', email: candidate.email })
    });
    expect(csrfRes.status).toBe(403);
    expect((await csrfRes.json()).code).toBe('csrf_forbidden');

    // S2S token minter fails closed when secret is missing or emailVerified=false on privileged role.
    expect(() =>
      mintPythonRagServiceToken(
        { userId: 'u1', roles: ['intern'], emailVerified: true },
        { secret: 'too-short' }
      )
    ).toThrow();
    expect(() =>
      mintPythonRagServiceToken(
        { userId: 'u1', roles: ['intern'], emailVerified: false },
        { secret: 'valid-signing-secret-123456' }
      )
    ).toThrow();
    const token = mintPythonRagServiceToken(
      { userId: 'u1', sessionId: 'sess1', roles: ['team_lead'], emailVerified: true },
      { secret: 'valid-signing-secret-123456' }
    );
    const [hdr, pay, sig] = token.split('.');
    const expectedSig = createHmac('sha256', 'valid-signing-secret-123456')
      .update(`${hdr}.${pay}`)
      .digest('base64url');
    expect(sig).toBe(expectedSig);
    const decodedPayload = JSON.parse(Buffer.from(pay, 'base64url').toString('utf-8'));
    expect(decodedPayload.roles).toEqual(['team_lead']);
    expect(decodedPayload.iss).toBe('uptoskills-node-api');
    expect(decodedPayload.aud).toBe('uptoskills-python-rag');
  });
});
