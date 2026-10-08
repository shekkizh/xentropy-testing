import {readFile, mkdir, writeFile, lstat, rm} from 'node:fs/promises';
import {resolve, dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

export async function unpackDemo(input, destination) {
  const spec = JSON.parse(await readFile(input, 'utf8'));
  if (!Array.isArray(spec.files) || !spec.files.length || spec.files.length > 500) throw new Error('Invalid workspace files.');
  const seen = new Set();
  let total = 0;
  const files = spec.files.map(file => {
    const path = file.path;
    if (typeof path !== 'string' || !path || path.length > 1024 || /^[a-z]:/i.test(path) || /[\\\x00-\x1f]/.test(path) || path.split('/').some(part => !part || ['.', '..', '.git', '.codex'].includes(part.toLowerCase()))) throw new Error('Invalid workspace path.');
    const canonical = path.normalize('NFC').toLowerCase();
    if ([...seen].some(other => other === canonical || other.startsWith(canonical + '/') || canonical.startsWith(other + '/'))) throw new Error('Duplicate or overlapping workspace path.');
    seen.add(canonical);
    if (typeof file.content !== 'string' || ![undefined, 'utf8', 'base64'].includes(file.encoding)) throw new Error('Invalid workspace content.');
    const content = Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8');
    if (file.encoding === 'base64' && content.toString('base64') !== file.content) throw new Error('Invalid base64 content.');
    total += content.length;
    if (total > 8 * 1024 * 1024) throw new Error('Workspace exceeds 8 MiB.');
    return {path, content, executable: file.executable === true};
  });
  const target = resolve(destination);
  try {await lstat(target); throw new Error('Destination already exists; choose a new folder.');} catch (error) {if (error.code !== 'ENOENT') throw error;}
  await mkdir(target, {recursive: false});
  try {
    for (const file of files) {const output = join(target, file.path); await mkdir(dirname(output), {recursive:true}); await writeFile(output, file.content, {flag:'wx',mode:file.executable?0o700:0o600});}
  } catch (error) {await rm(target, {recursive:true,force:true}); throw error;}
  return {directory:target, files:files.length};
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4) {console.error('Usage: node scripts/unpack-demo.mjs WORKSPACE.json NEW_DIRECTORY');process.exitCode=1;}
  else {try {console.log(JSON.stringify(await unpackDemo(process.argv[2],process.argv[3])));} catch(error) {console.error(error.message);process.exitCode=1;}}
}
