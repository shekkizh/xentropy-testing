import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';

// Vercel's dependency tracer does not follow Eve's internal #imports reliably.
// Package the complete API dependency graph before Vercel traces its tiny loader.
await mkdir('.generated', { recursive: true });
const result = await build({
  entryPoints: ['src/graph/handler.ts'],
  outfile: '.generated/graph-api.mjs',
  bundle: true,
  metafile: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  external: ['pg-native'],
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  legalComments: 'inline',
  logLevel: 'info',
});
await writeFile('.generated/graph-api.meta.json', JSON.stringify(result.metafile, null, 2) + '\n');
