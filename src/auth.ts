import { jwtVerify } from 'jose';

export interface AuthUser {
  id: string;
  email: string | null;
}

export type TokenVerifier = (token: string) => Promise<AuthUser>;

/** Verifies a Supabase Auth access token (HS256, audience "authenticated"). */
export function createSupabaseVerifier(jwtSecret: string): TokenVerifier {
  const key = new TextEncoder().encode(jwtSecret);
  return async (token) => {
    const { payload } = await jwtVerify(token, key, { algorithms: ['HS256'], audience: 'authenticated' });
    if (!payload.sub) throw new Error('Token has no subject');
    return { id: payload.sub, email: typeof payload.email === 'string' ? payload.email : null };
  };
}
