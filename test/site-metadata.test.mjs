import test from 'node:test';
import assert from 'node:assert/strict';
import { metadata } from '../scripts/build-public-site.mjs';

test('metadata replaces stale homepage tags and escapes supplied content', () => {
 const html = metadata('<html><head><title>Old</title><meta name="description" content="Old"><link rel="canonical" href="https://old.invalid/"></head></html>', {path:'/docs',title:'Docs & "API" $&',description:'Use <contracts> & APIs'});
 assert.equal((html.match(/<title>/g) || []).length, 1);
 assert.equal((html.match(/name="description"/g) || []).length, 1);
 assert.ok(html.includes('Docs &amp; &quot;API&quot; $&amp;'));
 assert.ok(html.includes('Use &lt;contracts&gt; &amp; APIs'));
 assert.ok(html.includes('href="https://www.xentropy.tech/docs"'));
 assert.ok(!html.includes('old.invalid'));
});
test('editor metadata explicitly excludes indexing without blocking link following', () => {
 const html = metadata('<head></head>', {path:'/services',title:'Editor',description:'Workflow editor',index:false});
 assert.ok(html.includes('content="noindex,follow"'));
});
