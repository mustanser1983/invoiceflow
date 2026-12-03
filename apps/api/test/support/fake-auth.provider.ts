import {
  InvalidTokenError,
  type AuthProvider,
  type VerifiedIdentity,
} from '../../src/infrastructure/auth/auth-provider.js';

/**
 * Test-only provider. Tokens look like `test|<uid>|<email>|<verified 0/1>`.
 * Never registered outside tests.
 */
export class FakeAuthProvider implements AuthProvider {
  readonly revoked: string[] = [];

  async verifyToken(token: string): Promise<VerifiedIdentity> {
    const [kind, uid, email, verified] = token.split('|');
    if (kind !== 'test' || !uid) throw new InvalidTokenError('bad test token');
    return {
      provider: 'test',
      providerUserId: uid,
      email: email || undefined,
      emailVerified: verified === '1',
      name: undefined,
    };
  }

  async revokeSessions(providerUserId: string): Promise<void> {
    this.revoked.push(providerUserId);
  }
}

export function token(uid: string, email = `${uid}@example.test`, verified = true): string {
  return `Bearer test|${uid}|${email}|${verified ? '1' : '0'}`;
}

/**
 * Test-only admin provider. Tokens look like `test-admin|<uid>|<email>|<mfa 0/1>`; tenant tokens
 * (`test|…`) are rejected, like a different Firebase project would.
 */
export class FakeAdminAuthProvider implements AuthProvider {
  async verifyToken(token: string): Promise<VerifiedIdentity> {
    const [kind, uid, email, mfa] = token.split('|');
    if (kind !== 'test-admin' || !uid) throw new InvalidTokenError('bad admin token');
    return {
      provider: 'firebase-admin',
      providerUserId: uid,
      email: email || undefined,
      emailVerified: true,
      name: undefined,
      mfa: mfa === '1',
    };
  }

  async revokeSessions(): Promise<void> {}
}

export function adminToken(uid: string, mfa = true): string {
  return `Bearer test-admin|${uid}|${uid}@invoiceflow.test|${mfa ? '1' : '0'}`;
}
