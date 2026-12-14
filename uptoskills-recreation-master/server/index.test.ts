import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AddressInfo } from 'net';
import { createServer } from './index';

describe('REST authentication and protected task endpoint', () => {
  const adminEmail = `seed-admin-${Date.now()}@test.example`;
  const verificationTokens = new Map<string, string>();
  const server = createServer({
    seedUsers: [
      {
        name: 'Seed Admin',
        email: adminEmail,
        password: 'admin-secure-password',
        role: 'admin',
        emailVerified: true
      }
    ],
    onEmailVerificationToken: ({ email, token }) => {
      verificationTokens.set(email, token);
    }
  });
  let baseUrl = '';

  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });

  it('rejects unauthenticated task reads and public attempts to register privileged roles', async () => {
    const taskResponse = await fetch(`${baseUrl}/api/tasks`);
    expect(taskResponse.status).toBe(401);

    for (const role of ['admin', 'intern', 'team_lead'] as const) {
      const blocked = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `Attempted ${role}`,
          email: `blocked-${role}-${Date.now()}@test.example`,
          password: 'secure-password',
          role
        })
      });
      expect(blocked.status).toBe(403);
    }
  });

  it('registers candidate, provisions verified intern via admin, serves tasks, and revokes logout sessions', async () => {
    const email = `server-intern-${Date.now()}@test.example`;
    const registration = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Server Intern', email, password: 'secure-password' })
    });
    expect(registration.status).toBe(201);
    const account = await registration.json();
    expect(account.user.passwordHash).toBeUndefined();
    expect(account.user.role).toBe('candidate');
    expect(account.user.internId).toBeUndefined();

    const verifyToken = verificationTokens.get(email);
    expect(verifyToken).toBeTruthy();
    const verifyRes = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: verifyToken })
    });
    expect(verifyRes.status).toBe(200);

    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: 'admin-secure-password' })
    });
    expect(adminLogin.status).toBe(200);
    const adminCookie = adminLogin.headers.get('set-cookie')!.split(';')[0];

    const provision = await fetch(`${baseUrl}/api/admin/interns/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ email, role: 'intern' })
    });
    expect(provision.status).toBe(200);

    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'secure-password' })
    });
    expect(login.status).toBe(200);
    const { session } = await login.json();
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    expect(session.role).toBe('intern');
    expect(session.name).toBe('Server Intern');
    expect(session.internId).toMatch(/^INT-/);

    const tasksResponse = await fetch(`${baseUrl}/api/tasks`, { headers: { Cookie: cookie } });
    expect(tasksResponse.status).toBe(200);
    expect((await tasksResponse.json()).tasks).toEqual([]);

    const logout = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookie }
    });
    expect(logout.status).toBe(200);
    const afterLogout = await fetch(`${baseUrl}/api/tasks`, { headers: { Cookie: cookie } });
    expect(afterLogout.status).toBe(401);
  });
});
