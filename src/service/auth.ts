import { createClerkClient } from '@clerk/backend';

export interface ClerkServiceAuthentication {
  publishableKey: string;
  secretKey: string;
  jwtKey?: string;
  authorizedParties: readonly string[];
  allowLocalOrigins?: boolean;
}
export interface ClerkServiceIdentity { provider: 'clerk'; issuer: string; userId: string }

/** The publishable key identifies exactly one Clerk Frontend API/issuer. */
export function clerkIssuer(publishableKey: string) {
  const encoded = /^pk_(?:test|live)_([A-Za-z0-9+/=_-]+)$/.exec(publishableKey)?.[1];
  if (!encoded) throw new Error('Configure a valid Clerk publishable key.');
  const decoded = Buffer.from(encoded, 'base64').toString('utf8');
  if (!decoded.endsWith('$')) throw new Error('Configure a valid Clerk publishable key.');
  const hostname = decoded.slice(0, -1);
  const url = new URL(`https://${hostname}`);
  if (!hostname || url.hostname !== hostname || url.origin !== `https://${hostname}` || url.username || url.password) throw new Error('Configure a valid Clerk publishable key.');
  return url.origin;
}
export function clerkAuthorizedParties(configuration: ClerkServiceAuthentication) {
  if (!configuration.authorizedParties.length) throw new Error('Clerk authentication requires exact authorized frontend origins.');
  return [...new Set(configuration.authorizedParties.map(value => {
    let url;
    try { url = new URL(value); } catch { throw new Error('Clerk authorized parties must be exact HTTPS origins.'); }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (value.includes('*') || value !== url.origin || url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local && configuration.allowLocalOrigins))) {
      throw new Error('Clerk authorized parties must be exact HTTPS origins; localhost HTTP requires explicit development configuration.');
    }
    return value;
  }))];
}
export function createClerkServiceAuthenticator(configuration: ClerkServiceAuthentication) {
  const issuer = clerkIssuer(configuration.publishableKey);
  const authorizedParties = clerkAuthorizedParties(configuration);
  if (!configuration.secretKey?.trim()) throw new Error('Clerk authentication requires a secret key.');
  const client = createClerkClient({ publishableKey: configuration.publishableKey, secretKey: configuration.secretKey });
  return async (authorization: string | undefined): Promise<ClerkServiceIdentity | null> => {
    // Cross-origin remote requests must carry a session JWT explicitly. Never
    // accept operator credentials, machine tokens, or browser cookies here.
    if (!authorization || authorization.length > 32_768 || !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(authorization)) return null;
    try {
      const state = await client.authenticateRequest(new Request('https://service.invalid/v1', { headers: { authorization } }), {
        acceptsToken: 'session_token', authorizedParties, jwtKey: configuration.jwtKey,
      });
      if (!state.isAuthenticated) return null;
      const auth = state.toAuth();
      if (!auth || !('sessionClaims' in auth) || !auth.userId || !auth.sessionId) return null;
      const claims = auth.sessionClaims;
      // SDK verifies signature/time/authorized parties; additionally require an
      // explicit authorized party and the configured instance's exact issuer.
      if (claims.iss !== issuer || typeof claims.azp !== 'string' || !authorizedParties.includes(claims.azp)) return null;
      return { provider: 'clerk', issuer, userId: auth.userId };
    } catch {
      // Provider errors can include token details. Return only an auth failure.
      return null;
    }
  };
}
