import {readFile, writeFile, mkdir, lstat, cp, rm} from 'node:fs/promises';
import {resolve, join, basename} from 'node:path';
import {fileURLToPath} from 'node:url';

export const demoIds = ['astronomy-checkout', 'order-fulfillment'];
const repository = fileURLToPath(new URL('../', import.meta.url));
export async function demoWorkspace(id) {
  if (!demoIds.includes(id)) throw new Error('Unknown workflow demo.');
  const root = join(repository, 'demos', id);
  const manifest = JSON.parse(await readFile(join(root, 'workspace.json'), 'utf8'));
  if (!Array.isArray(manifest.files) || !manifest.files.length || manifest.files.length > 500 || !Array.isArray(manifest.starterExclude) || !Array.isArray(manifest.command)) throw new Error('Invalid demo manifest.');
  const seen = new Set(); let total = 0;
  const files = [];
  for (const path of manifest.files) {
    if (typeof path !== 'string' || !path || /^[a-z]:/i.test(path) || /[\\\x00-\x1f]/.test(path) || path.split('/').some(part => !part || (part.startsWith('.') && part !== '.gitignore') || ['node_modules','__pycache__'].includes(part))) throw new Error('Unsafe demo file.');
    const canonical = path.normalize('NFC').toLowerCase();
    if (seen.has(canonical)) throw new Error('Duplicate demo file.'); seen.add(canonical);
    let partPath = root;
    for (const part of path.split('/')) {partPath = join(partPath, part); if ((await lstat(partPath)).isSymbolicLink()) throw new Error('Demo symlinks are not allowed.');}
    const stat = await lstat(partPath); if (!stat.isFile()) throw new Error('Demo entry is not a file.');
    const bytes = await readFile(partPath); total += bytes.length; if (total > 8 * 1024 * 1024) throw new Error('Demo exceeds upload limit.');
    files.push({path, content:bytes.toString('base64'), encoding:'base64', executable:Boolean(stat.mode & 0o111)});
  }
  const instructions = files.find(file => file.path === manifest.instructionsFile);
  if (!instructions) throw new Error('Demo instructions missing from manifest.');
  const starterFiles = files.filter(file => !manifest.starterExclude.some(path => file.path === path || file.path.startsWith(path + '/')));
  return {manifest, files, spec:{name:manifest.name, instructions:Buffer.from(instructions.content,'base64').toString('utf8'), command:manifest.command, files:starterFiles}};
}
export async function buildWorkflowDemos(destination = join(repository,'dist/resources/demos')) {
  await mkdir(destination, {recursive:true});
  for (const id of demoIds) {
    const {spec} = await demoWorkspace(id);
    // Remove retired archives when rebuilding an existing output directory.
    await rm(join(destination,`${id}.zip`),{force:true});
    await writeFile(join(destination,`${id}.workspace.json`),JSON.stringify(spec,null,2)+'\n');
  }
}
export async function buildPublicEvidence(destination = join(repository,'dist/resources/evidence')) {
  // Recorded source evidence is immutable. Publish reports and traces without
  // offering the historical prepared workspaces as customer download handoffs.
  await rm(destination,{recursive:true,force:true});
  await cp(join(repository,'docs/evidence'),destination,{
    recursive:true,
    filter:path => !basename(path).endsWith('.workspace.json') && basename(path) !== 'README.md',
  });
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildWorkflowDemos();
