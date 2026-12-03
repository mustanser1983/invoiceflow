import { Global, Module } from '@nestjs/common';
import { ADMIN_AUTH_PROVIDER, AUTH_PROVIDER } from './auth-provider.js';
import { FirebaseAdminAuthProvider, FirebaseAuthProvider } from './firebase-auth.provider.js';

@Global()
@Module({
  providers: [
    { provide: AUTH_PROVIDER, useClass: FirebaseAuthProvider },
    { provide: ADMIN_AUTH_PROVIDER, useClass: FirebaseAdminAuthProvider },
  ],
  exports: [AUTH_PROVIDER, ADMIN_AUTH_PROVIDER],
})
export class AuthProviderModule {}
