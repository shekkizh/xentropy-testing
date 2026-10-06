// Uploaded by the trusted host after the preparation turn has ended.
import { readdir, lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const files = []; let size = 0;
async function walk(directory, prefix = '') {
  for (const name of (await readdir(directory)).sort()) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    const path = join(directory, name), stat = await lstat(path), relative = prefix + name;
    if (stat.isSymbolicLink()) throw new Error('No candidate symlinks');
    if (stat.isDirectory()) await walk(path, relative + '/');
    else if (stat.isFile()) {
      size += stat.size;
      if (size > 2 * 1024 * 1024 || files.length >= 100) throw new Error('Candidate artifact limit');
      files.push({ path: relative, content: await readFile(path, 'utf8') });
    } else throw new Error('Unsupported candidate artifact');
  }
}
await walk('/candidate');
await writeFile('/tmp/candidate.json', JSON.stringify(files));
