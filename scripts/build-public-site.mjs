import { build } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const siteOrigin = 'https://www.xentropy.tech';
const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export function metadata(html, { path, title, description, index = true }) {
  const url = `${siteOrigin}${path}`;
  const head = `
  <noscript><link rel="stylesheet" href="/no-js.css"></noscript>
  <title>${escape(title)}</title>
  <meta name="description" content="${escape(description)}">
  <link rel="canonical" href="${url}">
  <meta name="robots" content="${index ? 'index,follow,max-image-preview:large' : 'noindex,follow'}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="Xentropy">
  <meta property="og:locale" content="en_US">
  <meta property="og:title" content="${escape(title)}">
  <meta property="og:description" content="${escape(description)}">
  <meta property="og:url" content="${url}">
  <meta property="og:image" content="${siteOrigin}/social-card.png">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="Xentropy — service simulation and API workflow testing">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escape(title)}">
  <meta name="twitter:description" content="${escape(description)}">
  <meta name="twitter:image" content="${siteOrigin}/social-card.png">
  <meta name="twitter:image:alt" content="Xentropy — service simulation and API workflow testing">`;
  return html.replace(/<title>[^<]*<\/title>/g, '').replace(/<meta name="description"[^>]*>/g, '').replace(/<link rel="canonical"[^>]*>/g, '').replace('</head>', () => `${head}\n</head>`);
}

/** Render the same React components used by the browser, including Markdown. */
export async function buildPublicSite() {
  const outfile = resolve('.generated/site-render.mjs');
  await build({ entryPoints: ['frontend/prerender.tsx'], outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external', jsx: 'automatic', loader: { '.css': 'empty', '.md': 'text' }, plugins: [{
    name: 'raw-documents', setup(builder) {
      builder.onResolve({ filter: /\.md\?raw$/ }, args => ({ path: resolve(args.resolveDir, args.path.slice(0, -4)) }));
    },
  }] });
  const { render, documents } = await import(pathToFileURL(outfile).href);
  const pages = [
    { path: '/', title: 'Service Simulation & API Workflow Testing | Xentropy', description: 'Simulate unavailable services with agents. Connect real and simulated APIs, run workflow tests in your browser or local runner, and inspect actual results.' },
    { path: '/gallery', title: 'Workflow Gallery & Service Simulation Examples | Xentropy', description: 'Explore editable API workflow templates, stateful service simulations, and historical agent trajectories. Inspect an example and fork it into your own tests.' },
    { path: '/resources', title: 'Service Simulation & API Testing Guides | Xentropy', description: 'Learn to create service agents, test connected API workflows, use the local runner, and understand the boundaries of simulated service responses.' },
    { path: '/docs', title: 'Service Simulation Documentation | Xentropy', description: 'Set up service agents, connect workflow graphs, and run browser or local API tests. Explore Xentropy setup guides, execution boundaries, and API documentation.' },
    ...Object.entries(documents).map(([slug, doc]) => ({ path: `/docs/${slug}`, title: `${doc.title} | Xentropy Docs`, description: doc.description })),
  ];
  // Public content is static; only the navigation needs client-side interaction.
  const template = (await readFile('showcase/index.html', 'utf8')).replace('/ui/app.js', '/public-site.js');
  for (const page of pages) {
    const pageTemplate = page.path === '/gallery' ? template.replace('/public-site.js', '/ui/app.js') : template;
    const html = metadata(pageTemplate.replace(/<div id="app">[\s\S]*<\/div>/, () => `<div id="app" data-prerendered="true">${render(page.path)}</div>`), page);
    await mkdir(`dist${page.path}`, { recursive: true });
    await writeFile(`dist${page.path === '/' ? '' : page.path}/index.html`, html);
  }
  for (const page of [
    { path: '/agents', title: 'Coding Agent Setup & Local Workflow Runner | Xentropy', description: 'Install the Xentropy agent skill, download the local runner, and automate API workflow tests with scoped credentials and real or simulated service nodes.' },
    { path: '/terms', title: 'Terms of Service | Xentropy', description: 'Terms for Xentropy service simulation and workflow testing, including account access, simulation credits, execution limits, and responsibilities.' },
    { path: '/privacy', title: 'Privacy Policy | Xentropy', description: 'How Xentropy and Detextit process accounts, service instructions, workflow data, simulation requests, credentials, and retained execution evidence.' },
    { path: '/services', title: 'API Workflow Editor | Xentropy', description: 'Create service agents, connect real and simulated APIs in a workflow graph, and run end-to-end tests.', index: false },
    { path: '/demo', title: 'Workflow Example Editor | Xentropy', description: 'Explore and edit a service simulation workflow, configure your test cases, and inspect API results.', index: false },
  ]) {
    const file = `dist${page.path}/index.html`;
    await writeFile(file, metadata(await readFile(file, 'utf8'), page));
    if (page.index !== false) pages.push(page);
  }
  // List only canonical, indexable HTML. Never block editors in robots.txt:
  // crawlers must be able to fetch their noindex directives.
  await writeFile('dist/robots.txt', `User-agent: *\nAllow: /\n\nSitemap: ${siteOrigin}/sitemap.xml\n`);
  await writeFile('dist/sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${pages.map(page => `  <url><loc>${siteOrigin}${page.path}</loc></url>`).join('\n')}\n</urlset>\n`);
  await writeFile('dist/404.html', metadata(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/theme.css"><link rel="stylesheet" href="/legal.css"></head><body><main class="legal-main"><h1>Page not found</h1><p>This address does not match a Xentropy page.</p><p><a href="/">Xentropy home</a> · <a href="/docs">Documentation</a> · <a href="/resources">Guides</a></p></main></body></html>`, {path:'/404',title:'Page not found | Xentropy',description:'Find Xentropy service simulation guides and documentation.',index:false}).replace(/<link rel="canonical"[^>]*>/, ''));
  console.log(`Prerendered ${pages.length} indexable pages with canonical metadata and sitemap.`);
}
