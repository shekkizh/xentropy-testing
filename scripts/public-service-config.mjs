// This allowlist is the only environment data emitted into the public workspace page.
export function publicServiceConfig(env = process.env) {
  const publishableKey = (env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ?? env.VITE_CLERK_PUBLISHABLE_KEY ?? env.CLERK_PUBLISHABLE_KEY ?? '').trim();
  const runtimeMode = (env.NEXT_PUBLIC_XENTROPY_RUNTIME_MODE ?? 'production').trim();
  if (!['production', 'local'].includes(runtimeMode)) throw new Error('NEXT_PUBLIC_XENTROPY_RUNTIME_MODE must be production or local.');
  if (env.VERCEL_ENV === 'production' && runtimeMode === 'local') throw new Error('A production deployment cannot select the local runtime.');
  const serviceOrigin = runtimeMode === 'local'
    ? (env.NEXT_PUBLIC_XENTROPY_LOCAL_SERVICE_ORIGIN ?? 'http://127.0.0.1:4318').trim()
    : (env.NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN ?? '').trim();
  if (runtimeMode === 'local' && !serviceOrigin) throw new Error('Local runtime origin must not be empty.');
  if (publishableKey) {
    if (!/^pk_(test|live)_[A-Za-z0-9+/=]+$/.test(publishableKey)) throw new Error('Invalid public Clerk publishable key.');
    const host = Buffer.from(publishableKey.replace(/^pk_(test|live)_/, ''), 'base64').toString('utf8');
    if (!host.endsWith('$')) throw new Error('Invalid public Clerk frontend host.');
    const hostname = host.slice(0, -1);
    if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(hostname)) throw new Error('Invalid public Clerk frontend host.');
  }
  if (serviceOrigin) {
    const url = new URL(serviceOrigin);
    const loopback = url.hostname === '[::1]' || /^127\./.test(url.hostname) || /^(?:.*\.)?localhost\.?$/.test(url.hostname);
    if (runtimeMode === 'production' && (url.protocol !== 'https:' || loopback)) throw new Error('Production runtime requires a non-loopback HTTPS origin.');
    if (runtimeMode === 'local' && !['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('Local runtime requires localhost or 127.0.0.1.');
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Invalid public hosted service origin.');
  }
  return {publishableKey, serviceOrigin};
}
export function configureServiceHtml(html, env = process.env) {
  const config = publicServiceConfig(env);
  const escape = value => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return html.replace('<meta name="xentropy-clerk-publishable-key" content="">', `<meta name="xentropy-clerk-publishable-key" content="${escape(config.publishableKey)}">`)
    .replace('<meta name="xentropy-service-origin" content="">', `<meta name="xentropy-service-origin" content="${escape(config.serviceOrigin)}">`);
}
