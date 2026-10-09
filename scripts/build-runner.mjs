import { build } from 'esbuild';
await build({entryPoints:['src/graph/cli.ts'],outfile:'dist/resources/xentropy-runner.mjs',bundle:true,platform:'node',format:'esm',target:'node24',packages:'external'});
