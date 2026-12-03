import { Injectable, Logger } from '@nestjs/common';
import type { App } from 'firebase-admin/app';
import type { Auth } from 'firebase-admin/auth';
import { loadEnv } from '../../config/env.js';
import {
  AuthProviderNotConfiguredError,
  InvalidTokenError,
  type AuthProvider,
  type VerifiedIdentity,
} from './auth-provider.js';

/**
 * Verifies Firebase ID tokens for one Firebase project. Verification needs only the project id
 * (public signing keys); revoking sessions needs service-account credentials via
 * GOOGLE_APPLICATION_CREDENTIALS.
 *
 * firebase-admin is loaded on first use: it isn't needed when Firebase isn't configured, and
 * its dependencies include ES-module-only packages that Jest on Node 22 can't load.
 */
abstract class FirebaseProvider implements AuthProvider {
  private readonly logger = new Logger(this.constructor.name);
  private readonly hasCredentials = Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS);
  private auth: Promise<Auth> | undefined;

  protected constructor(
    private readonly projectId: string | undefined,
    private readonly appName: string,
    private readonly providerName: string,
    setting: string,
  ) {
    if (!projectId) this.logger.warn(`${setting} is not set; this sign-in is disabled.`);
  }

  private getAuth(): Promise<Auth> {
    if (!this.projectId) {
      return Promise.reject(new AuthProviderNotConfiguredError('Firebase is not configured'));
    }
    this.auth ??= (async () => {
      const { applicationDefault, getApps, initializeApp } = await import('firebase-admin/app');
      const { getAuth } = await import('firebase-admin/auth');
      const app: App =
        getApps().find((a) => a.name === this.appName) ??
        initializeApp(
          {
            projectId: this.projectId,
            ...(this.hasCredentials ? { credential: applicationDefault() } : {}),
          },
          this.appName,
        );
      return getAuth(app);
    })();
    return this.auth;
  }

  async verifyToken(token: string): Promise<VerifiedIdentity> {
    const auth = await this.getAuth();
    try {
      // checkRevoked needs credentials; without them we rely on short token lifetimes.
      const decoded = await auth.verifyIdToken(token, this.hasCredentials);
      return {
        provider: this.providerName,
        providerUserId: decoded.uid,
        email: decoded.email,
        emailVerified: decoded.email_verified === true,
        name: typeof decoded.name === 'string' ? decoded.name : undefined,
        // Set by Firebase/Identity Platform when the sign-in used a second factor.
        mfa: Boolean(decoded.firebase?.sign_in_second_factor),
      };
    } catch {
      throw new InvalidTokenError('Invalid or expired token');
    }
  }

  async revokeSessions(providerUserId: string): Promise<void> {
    if (!this.hasCredentials) {
      throw new AuthProviderNotConfiguredError('Firebase admin credentials are not configured');
    }
    const auth = await this.getAuth();
    await auth.revokeRefreshTokens(providerUserId);
  }
}

/** Business users (FIREBASE_PROJECT_ID). */
@Injectable()
export class FirebaseAuthProvider extends FirebaseProvider {
  constructor() {
    super(loadEnv().FIREBASE_PROJECT_ID, 'invoiceflow', 'firebase', 'FIREBASE_PROJECT_ID');
  }
}

/**
 * Super Admins (ADMIN_FIREBASE_PROJECT_ID): a separate project, so tenant tokens are never
 * accepted by the admin API and vice versa. MFA is enforced by the admin API.
 */
@Injectable()
export class FirebaseAdminAuthProvider extends FirebaseProvider {
  constructor() {
    super(
      loadEnv().ADMIN_FIREBASE_PROJECT_ID,
      'invoiceflow-admin',
      'firebase-admin',
      'ADMIN_FIREBASE_PROJECT_ID',
    );
  }
}
