import { createHmac, timingSafeEqual } from 'node:crypto';
export interface AgentIdentity { id: string; name: string; expires: number }
export const sameSecret = (a: string, b: string) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const sign = (data: string, secret: string) => createHmac('sha256', secret).update(data).digest('base64url');
export function issueAgentToken(identity: AgentIdentity, secret: string) {
  const data = Buffer.from(JSON.stringify(identity)).toString('base64url'); return `xenh_${data}.${sign(data, secret)}`;
}
export function verifyAgentToken(token: string, secret: string): AgentIdentity | undefined {
  if (!token.startsWith('xenh_')) return;
  const [data, signature, extra] = token.slice(5).split('.');
  if (!data || !signature || extra || !sameSecret(sign(data, secret), signature)) return;
  try {
    const value = JSON.parse(Buffer.from(data, 'base64url').toString()) as AgentIdentity;
    if (typeof value.id === 'string' && typeof value.name === 'string' && Number.isFinite(value.expires) && value.expires > Date.now()) return value;
  } catch { /* Invalid credentials remain unauthorized. */ }
}
