import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify } from 'jose';

export interface AuthUser {
  id: string;
  email: string | null;
}

export type TokenVerifier = (token: string) => Promise<AuthUser>;

/** Verifies Supabase access tokens signed by current asymmetric keys or the legacy HS256 secret. */
export function createSupabaseVerifier(supabaseUrl: string, jwtSecret?: string): TokenVerifier {
  const jwks = createRemoteJWKSet(new URL('/auth/v1/.well-known/jwks.json', supabaseUrl));
  const legacyKey = jwtSecret ? new TextEncoder().encode(jwtSecret) : undefined;
  return async (token) => {
    const { alg } = decodeProtectedHeader(token);
    let payload;
    if (alg === 'HS256') {
      if (!legacyKey) throw new Error('Legacy HS256 token received but SUPABASE_JWT_SECRET is not configured');
      ({ payload } = await jwtVerify(token, legacyKey, { algorithms: ['HS256'], audience: 'authenticated' }));
    } else if (alg === 'ES256' || alg === 'RS256' || alg === 'EdDSA') {
      ({ payload } = await jwtVerify(token, jwks, { algorithms: [alg], audience: 'authenticated' }));
    } else {
      throw new Error(`Unsupported Supabase token algorithm: ${alg ?? 'missing'}`);
    }
    if (!payload.sub) throw new Error('Token has no subject');
    return { id: payload.sub, email: typeof payload.email === 'string' ? payload.email : null };
  };
}
