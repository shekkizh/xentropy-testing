// This allowlist is the only environment data emitted into the public workspace page.
export function publicServiceConfig(env = process.env) {
  const publishableKey = (env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ?? env.VITE_CLERK_PUBLISHABLE_KEY ?? env.CLERK_PUBLISHABLE_KEY ?? '').trim();
  const serviceOrigin = (env.NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN ?? '').trim();
  // A loopback endpoint is an explicit operator development setting, never a customer mode.
  const development = env.VERCEL_ENV !== 'production' && (env.VERCEL_ENV === 'development' || ['development', 'test'].includes(env.NODE_ENV));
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
    if (!development && (url.protocol !== 'https:' || loopback)) throw new Error('The platform endpoint requires a non-loopback HTTPS origin outside operator development.');
    if ((url.protocol !== 'https:' && !(development && loopback && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Invalid public platform service origin.');
  }
  return {publishableKey, serviceOrigin};
}
export function configureServiceHtml(html, env = process.env) {
  const config = publicServiceConfig(env);
  const escape = value => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return html.replace('<meta name="xentropy-clerk-publishable-key" content="">', `<meta name="xentropy-clerk-publishable-key" content="${escape(config.publishableKey)}">`)
    .replace('<meta name="xentropy-service-origin" content="">', `<meta name="xentropy-service-origin" content="${escape(config.serviceOrigin)}">`);
}
