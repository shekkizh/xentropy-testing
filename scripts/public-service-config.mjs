// This allowlist is the only environment data emitted into the public workspace page.
export function publicServiceConfig(env = process.env) {
  const publishableKey = (env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ?? env.VITE_CLERK_PUBLISHABLE_KEY ?? env.CLERK_PUBLISHABLE_KEY ?? '').trim();
  const serviceOrigin = (env.NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN ?? '').trim();
  if (publishableKey) {
    if (!/^pk_(test|live)_[A-Za-z0-9+/=]+$/.test(publishableKey)) throw new Error('Invalid public Clerk publishable key.');
    const host = Buffer.from(publishableKey.replace(/^pk_(test|live)_/, ''), 'base64').toString('utf8');
    if (!host.endsWith('$')) throw new Error('Invalid public Clerk frontend host.');
    const hostname = host.slice(0, -1);
    if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(hostname)) throw new Error('Invalid public Clerk frontend host.');
  }
  if (serviceOrigin) {
    const url = new URL(serviceOrigin);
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
