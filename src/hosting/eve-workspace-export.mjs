// Trusted root-only collector. Stop guest writers before reading artifacts.
import { readdir, lstat, readFile, writeFile, chown, chmod } from 'node:fs/promises';
import { join } from 'node:path';
const root = '/candidate';
await chown(root, 0, 0); await chmod(root, 0o500);
async function candidateProcesses() {
  const found = [];
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const status = await readFile(`/proc/${pid}/status`, 'utf8');
      if (/^Uid:\s+65534\s/m.test(status) && !/^State:\s+Z/m.test(status)) found.push(Number(pid));
    } catch { /* Process exited. */ }
  }
  return found;
}
for (let pass = 0; pass < 10; pass++) {
  const pids = await candidateProcesses();
  if (!pids.length) break;
  for (const pid of pids) { try { process.kill(pid, 'SIGSTOP'); } catch {} }
  for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  await new Promise(resolve => setTimeout(resolve, 20));
}
if ((await candidateProcesses()).length) throw new Error('Candidate processes did not stop');
const excluded = new Set(['.git', '.codex', 'node_modules', '.venv', 'venv', '__pycache__', '.cache']);
const files = []; let bytes = 0;
async function walk(directory, prefix = '') {
  for (const name of (await readdir(directory)).sort()) {
    if (excluded.has(name.normalize('NFC').toLowerCase())) continue;
    const path = join(directory, name), relative = prefix + name;
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) throw new Error('No workspace symlinks');
    if (stat.isDirectory()) await walk(path, relative + '/');
    else if (stat.isFile()) {
      bytes += stat.size;
      if (bytes > 8 * 1024 * 1024 || files.length >= 500) throw new Error('Workspace artifact limit');
      files.push({ path: relative, content: (await readFile(path)).toString('base64'), encoding: 'base64', executable: Boolean(stat.mode & 0o111) });
    } else throw new Error('Unsupported workspace artifact');
  }
}
await walk(root);
await writeFile('/root/xentropy-eve/files.json', JSON.stringify(files), {mode: 0o600});
