/** Temporary account integration check. Creates and removes only its own user. */
import 'dotenv/config';
import { randomUUID } from 'crypto';
import app from '../src/app';
import { prisma } from '../src/lib/prisma';

async function main() {
  const email = `najax-auth-smoke-${randomUUID()}@example.invalid`;
  const password = `Test-${randomUUID()}!`;
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve, reject) => {
      if (server.listening) return resolve();
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test server did not start');
    const base = `http://127.0.0.1:${address.port}`;
    const post = async (path: string, body: object) => {
      const response = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      return { response, data };
    };

    const signup = await post('/api/auth/sign-up/email', { name: 'Auth smoke test', email, password });
    if (signup.response.status !== 200 || !signup.data.user?.id) {
      throw new Error(`Signup failed: ${signup.response.status} ${JSON.stringify(signup.data)}`);
    }
    console.log('Signup: passed');

    const unverified = await post('/api/auth/sign-in/email', { email, password });
    if (unverified.response.status !== 403 || unverified.data.code !== 'EMAIL_NOT_VERIFIED') {
      throw new Error(`Unverified signin: ${unverified.response.status} ${JSON.stringify(unverified.data)}`);
    }
    console.log('Unverified account gate: passed');

    await prisma.user.update({ where: { email }, data: { emailVerified: true } });
    const signin = await post('/api/auth/sign-in/email', { email, password });
    if (signin.response.status !== 200 || !signin.data.token || signin.data.user?.id !== signup.data.user.id) {
      throw new Error(`Signin failed: ${signin.response.status} ${JSON.stringify(signin.data)}`);
    }
    console.log('Verified signin: passed');
  } finally {
    const created = await prisma.user.findUnique({ where: { email }, select: { id: true } }).catch(() => null);
    if (created) await prisma.user.delete({ where: { id: created.id } });
    await prisma.$disconnect();
    server.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
