import { cp, mkdir, rm, readFile } from 'node:fs/promises';
const evidence = JSON.parse(await readFile('showcase/evidence.json', 'utf8'));
if (!evidence.verified || !evidence.runs?.length) throw new Error('Showcase needs verified live execution evidence. Run npm run test:live and npm run evidence.');
await rm('dist', { recursive: true, force: true });
await mkdir('dist');
await cp('showcase', 'dist', { recursive: true });
await cp('web/theme.css', 'dist/theme.css');
await cp('workflows', 'dist/workflows', { recursive: true });
console.log(`Built static showcase with ${evidence.runs.length} verified live workflows.`);
