import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { siteOrigin } from './build-public-site.mjs';

const sitemap = await readFile('dist/sitemap.xml', 'utf8');
const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => match[1]);
assert.equal(new Set(urls).size, urls.length, 'Sitemap URLs must be unique');
assert.equal(urls.length, 14, 'Include every public page, excluding editor routes and aliases');
const titles = new Set(), descriptions = new Set();
const read = async path => readFile(`dist${path === '/' ? '' : path}/index.html`, 'utf8');
const idCache = new Map();
const failures = [];
let links = 0;
for (const url of urls) {
  const path = new URL(url).pathname;
  assert.ok(url.startsWith(siteOrigin), 'Use the live canonical host');
  const html = await read(path);
  const title = html.match(/<title>([^<]+)<\/title>/)?.[1];
  const description = html.match(/<meta name="description" content="([^"]+)"/)?.[1];
  assert.ok(title && !titles.has(title), `Unique title: ${path}`); titles.add(title);
  assert.ok(description && !descriptions.has(description), `Unique description: ${path}`); descriptions.add(description);
  assert.equal((html.match(/<h1(?:\s|>)/g) || []).length, 1, `One H1: ${path}`);
  assert.equal((html.match(/rel="canonical"/g) || []).length, 1, `One canonical: ${path}`);
  assert.ok(html.includes(`rel="canonical" href="${url}"`), `Self canonical: ${path}`);
  assert.ok(html.includes('content="index,follow,max-image-preview:large"'), `Indexable: ${path}`);
  assert.ok(html.includes(`property="og:url" content="${url}"`), `Sharing URL: ${path}`);
  assert.ok(html.includes('name="twitter:card" content="summary_large_image"'), `Sharing card: ${path}`);
  assert.ok(html.includes('<html lang="en">'), `Language: ${path}`);
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>\s*[^<\s]/.test(html), `No inline scripts requiring weaker CSP: ${path}`);
  const main = html.match(/<main[^>]*>([\s\S]*?)<\/main>/)?.[1] || '';
  assert.ok(main.replace(/<[^>]*>/g, '').length > 250, `Useful content without JavaScript: ${path}`);
  if (path.startsWith('/docs/')) assert.ok(html.includes('https://schema.org/BreadcrumbList'), `Structured breadcrumbs: ${path}`);
  for (const match of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    const target = new URL(match[1].replaceAll('&amp;', '&'), url);
    if (target.origin !== siteOrigin) continue;
    links++;
    const targetPath = decodeURIComponent(target.pathname);
    const file = `dist${targetPath}`;
    try {
      const info = await stat(file);
      if (info.isDirectory()) await stat(`${file}/index.html`);
      if (target.hash && !['/services','/demo'].includes(targetPath)) {
        if (!idCache.has(file)) idCache.set(file, await readFile(info.isDirectory() ? `${file}/index.html` : file, 'utf8'));
        assert.ok(idCache.get(file).includes(`id="${decodeURIComponent(target.hash.slice(1))}"`), 'Missing fragment');
      }
    } catch (error) { failures.push(`${path} -> ${match[1]} (${error.message})`); }
  }
}
assert.deepEqual(failures, [], 'All public internal links, downloads, assets, and fragments must resolve');
const robots = await readFile('dist/robots.txt', 'utf8');
assert.ok(robots.includes(`Sitemap: ${siteOrigin}/sitemap.xml`));
assert.ok(!robots.includes('Disallow:'), 'Allow crawlers to read noindex directives');
for (const path of ['/services','/demo']) {
  assert.ok((await read(path)).includes('content="noindex,follow"'));
  assert.ok(!urls.includes(`${siteOrigin}${path}`));
}
const notFound = await readFile('dist/404.html','utf8');
assert.ok(notFound.includes('noindex,follow') && !notFound.includes('rel="canonical"'));
const home = await read('/');
assert.ok(home.includes('src="/public-site.js"'));
assert.ok(!home.includes('/ui/app.js'));
assert.ok((await readFile('dist/public-site.js')).length < 2048, 'Public navigation must stay lightweight');
assert.ok(home.includes('https://schema.org/SoftwareApplication'));
assert.ok(home.includes('https://schema.org/Organization'));
const card = await readFile('dist/social-card.png');
assert.equal(card.readUInt32BE(16), 1200); assert.equal(card.readUInt32BE(20), 630);
console.log(`SEO audit passed: ${urls.length} unique indexable pages, ${links} internal references, static content, metadata, structured data, crawl controls, and social image.`);
