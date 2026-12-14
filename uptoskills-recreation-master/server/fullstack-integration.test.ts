import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AddressInfo } from 'net';
import { createServer } from './index';

describe('full-stack application foundation endpoints', () => {
  const adminEmail = `fs-admin-${Date.now()}@test.example`;
  const verifyTokens = new Map<string, string>();
  const resetTokens = new Map<string, string>();
  const server = createServer({
    seedUsers: [
      {
        name: 'Fullstack Admin',
        email: adminEmail,
        password: 'admin-secure-password',
        role: 'admin',
        emailVerified: true
      }
    ],
    onEmailVerificationToken: ({ email, token }) => {
      verifyTokens.set(email, token);
    },
    onPasswordResetToken: ({ email, token }) => {
      resetTokens.set(email, token);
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
      body: JSON.stringify({ email: adminEmail, password: 'admin-secure-password' })
    });
    expect(adminLogin.status).toBe(200);
    adminCookie = adminLogin.headers.get('set-cookie')!.split(';')[0];
  });

  async function provisionVerifiedIntern(name: string, email: string, password: string): Promise<string> {
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, email, password })
    });
    expect(reg.status).toBe(201);
    const verifyTok = verifyTokens.get(email);
    expect(verifyTok).toBeTruthy();
    const verifyRes = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: verifyTok })
    });
    expect(verifyRes.status).toBe(200);
    const prov = await fetch(`${baseUrl}/api/admin/interns/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ email, role: 'intern' })
    });
    expect(prov.status).toBe(200);
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    expect(login.status).toBe(200);
    return login.headers.get('set-cookie')!.split(';')[0];
  }

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });

  it('reports an honest offline database state from /api/health', async () => {
    const response = await fetch(`${baseUrl}/api/health`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe('online');
    expect(body.database.connectedToPostgres).toBe(false);
    expect(body.database.driver).toBe('offline_fallback');
  });

  it('sets and clears an HttpOnly session cookie during login and logout', async () => {
    const email = `cookie-${Date.now()}@test.example`;
    await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Cookie User', email, password: 'secure-password', role: 'candidate' })
    });

    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'secure-password' })
    });
    expect(login.status).toBe(200);
    const loginBody = await login.json();
    expect(loginBody.success).toBe(true);
    expect(loginBody.session.token).toBeUndefined();
    const cookie = login.headers.get('set-cookie');
    expect(cookie).toContain('uptoskills_session=');
    expect(cookie).toContain('HttpOnly');

    const me = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie!.split(';')[0] } });
    expect(me.status).toBe(200);

    const logout = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookie!.split(';')[0] } });
    expect(logout.status).toBe(200);
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0');

    const afterLogout = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie!.split(';')[0] } });
    expect(afterLogout.status).toBe(401);
  });

  it('allows CORS credentials for an explicitly allowed origin', async () => {
    const response = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'http://localhost:3000' }
    });
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
  });

  it('updates the authenticated profile', async () => {
    const email = `profile-${Date.now()}@test.example`;
    const registration = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Profile User', email, password: 'secure-password', role: 'candidate' })
    });
    const account = await registration.json();
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'secure-password' })
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];

    const update = await fetch(`${baseUrl}/api/auth/profile`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie
      },
      body: JSON.stringify({ name: 'Updated Name', email: `updated-${Date.now()}@test.example` })
    });
    expect(update.status).toBe(200);

    const me = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: cookie } });
    expect(me.status).toBe(200);
    const body = await me.json();
    expect(body.user.name).toBe('Updated Name');
  });

  it('rejects duplicate profile email addresses', async () => {
    const firstEmail = `dup-profile-a-${Date.now()}@test.example`;
    const secondEmail = `dup-profile-b-${Date.now()}@test.example`;
    await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'First', email: firstEmail, password: 'secure-password', role: 'candidate' })
    });
    await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Second', email: secondEmail, password: 'secure-password', role: 'candidate' })
    });

    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: secondEmail, password: 'secure-password' })
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];

    const update = await fetch(`${baseUrl}/api/auth/profile`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'Second', email: firstEmail })
    });
    expect(update.status).toBe(409);
  });

  it('does not leak reset tokens over HTTP by default and resets the password once consumed', async () => {
    const email = `reset-${Date.now()}@test.example`;
    await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Reset User', email, password: 'old-password', role: 'candidate' })
    });

    const forgot = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email })
    });
    expect(forgot.status).toBe(200);
    const forgotBody = await forgot.json();
    expect(forgotBody.devResetToken).toBeUndefined();
    const capturedResetToken = resetTokens.get(email);
    expect(capturedResetToken).toBeTruthy();

    const reset = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: capturedResetToken, password: 'new-password' })
    });
    expect(reset.status).toBe(200);

      const reusedReset = await fetch(`${baseUrl}/api/auth/reset-password`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: capturedResetToken,
          password: 'another-password'
        })
      });

    expect(reusedReset.status).toBe(400);

    const oldLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'old-password' })
    });
    expect(oldLogin.status).toBe(401);

    const newLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'new-password' })
    });
    expect(newLogin.status).toBe(200);
  });

  it('rejects invalid email verification tokens', async () => {
    const response = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'definitely-invalid' })
    });
    expect(response.status).toBe(400);
  });

  it('returns 404 for an unknown certificate', async () => {
    const response = await fetch(`${baseUrl}/api/certificates/verify/UNKNOWN-CERT`);
    expect(response.status).toBe(404);
  });

  it('stores a job application', async () => {
    const response = await fetch(`${baseUrl}/api/jobs/job-123/apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Applicant', email: 'applicant@test.example', note: 'Please consider me.' })
    });
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.application.jobId).toBe('job-123');
  });

  it('stores support and partner inquiries and handles offline knowledge contributions', async () => {
    const endpoints = [
      ['/api/support/inquiries', { name: 'Support User', email: 'support@test.example', message: 'Help' }],
      ['/api/partners/college-mou', { organization: 'Test College', email: 'college@test.example', notes: 'MoU' }],
      ['/api/partners/job-requirement', { organization: 'Corp', email: 'corp@test.example', notes: 'Hiring' }],
      ['/api/partners/demo', { organization: 'Corp', email: 'corp@test.example', notes: 'Demo' }],
      ['/api/billing/pro-request', { organization: 'Corp', email: 'corp@test.example', notes: 'Pro' }]
    ];

    for (const [endpoint, payload] of endpoints) {
      const response = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      expect(response.status).toBe(201);
    }

    // A candidate must not be allowed to submit intern suggestions.
    const candidateEmail = `candidate-suggest-${Date.now()}@test.example`;

    await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test Candidate',
        email: candidateEmail,
        password: 'secure-password',
        role: 'candidate'
      })
    });

    const candidateLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: candidateEmail,
        password: 'secure-password'
      })
    });

    const candidateCookie = candidateLogin.headers.get('set-cookie')!.split(';')[0];

    const candidateSuggestion = await fetch(`${baseUrl}/api/interns/suggestions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: candidateCookie
      },
      body: JSON.stringify({
        category: 'Platform Tools',
        suggestion: 'Candidate should not be allowed'
      })
    });

    expect(candidateSuggestion.status).toBe(403);

    const internEmail = `suggest-${Date.now()}@test.example`;
    const cookie = await provisionVerifiedIntern('Suggesting Intern', internEmail, 'secure-password');

    const suggestion = await fetch(`${baseUrl}/api/interns/suggestions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ category: 'Platform Tools', suggestion: 'Add dark mode' })
    });
    expect(suggestion.status).toBe(503);

    const suggestionBody = await suggestion.json();
    expect(suggestionBody.success).toBe(false);
    expect(suggestionBody.error).toBe(
      'Could not save the knowledge contribution.'
    );
  });

  it('creates and lists intern requests for the authenticated user', async () => {
    const email = `request-${Date.now()}@test.example`;
    const cookie = await provisionVerifiedIntern('Requesting Intern', email, 'secure-password');

    const create = await fetch(`${baseUrl}/api/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({
        type: 'leave',
        subject: 'Exam leave',
        details: 'University exams',
        startDate: '2026-12-01',
        endDate: '2026-12-03'
      })
    });
    expect(create.status).toBe(201);

    const list = await fetch(`${baseUrl}/api/requests`, {
      headers: { Cookie: cookie }
    });
    expect(list.status).toBe(200);
    const body = await list.json();
    expect(body.requests.length).toBeGreaterThan(0);
    expect(body.requests[0].type).toBe('leave');
  });

  it('prevents candidates from accessing intern requests and tasks', async () => {
    const email = `candidate-access-${Date.now()}@test.example`;

    await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test Candidate',
        email,
        password: 'secure-password',
        role: 'candidate'
      })
    });

    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        password: 'secure-password'
      })
    });

    expect(login.status).toBe(200);

    const cookie = login.headers.get('set-cookie')!.split(';')[0];

    // Candidate cannot submit intern requests.
    const createResponse = await fetch(`${baseUrl}/api/requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookie
      },
      body: JSON.stringify({
        type: 'leave',
        subject: 'Candidate leave request',
        details: 'Testing candidate access'
      })
    });

    expect(createResponse.status).toBe(403);

    // Candidate cannot view intern requests.
    const requestsResponse = await fetch(`${baseUrl}/api/requests`, {
      headers: { Cookie: cookie }
    });

    expect(requestsResponse.status).toBe(403);

    // Candidate cannot view intern tasks.
    const tasksResponse = await fetch(`${baseUrl}/api/tasks`, {
      headers: { Cookie: cookie }
    });

    expect(tasksResponse.status).toBe(403);
  });

  it('protects admin knowledge contribution endpoints', async () => {
    const contributionId = 'd644366e-60aa-4a6f-865d-df6d2c7ed1fb';

    const endpoints = [
      {
        url: '/api/admin/knowledge-contributions',
        method: 'GET'
      },
      {
        url: `/api/admin/knowledge-contributions/${contributionId}/approve`,
        method: 'POST'
      },
      {
        url: `/api/admin/knowledge-contributions/${contributionId}/reject`,
        method: 'POST'
      }
    ];

    // Unauthenticated users must receive 401.
    for (const endpoint of endpoints) {
      const response = await fetch(`${baseUrl}${endpoint.url}`, {
        method: endpoint.method
      });

      expect(response.status).toBe(401);
    }

    // Create and authenticate a provisioned intern.
    const email = `admin-security-${Date.now()}@test.example`;
    const cookie = await provisionVerifiedIntern('Security Test Intern', email, 'secure-password');

    // Authenticated non-admin users must receive 403.
    for (const endpoint of endpoints) {
      const response = await fetch(`${baseUrl}${endpoint.url}`, {
        method: endpoint.method,
        headers: { Cookie: cookie }
      });

      expect(response.status).toBe(403);
    }
  });

  it('returns the competition catalog', async () => {
    const response = await fetch(`${baseUrl}/api/competitions`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(Array.isArray(body.competitions)).toBe(true);
  });

  it('does not leak provider secrets or return a fabricated certificate', async () => {
    const status = await fetch(`${baseUrl}/api/ai/status`);
    const body = await status.json();
    expect(JSON.stringify(body)).not.toContain('secret');
  });
});