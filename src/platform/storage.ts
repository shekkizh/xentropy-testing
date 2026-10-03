import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadComponent, type ComponentDefinition } from '../component.js';
export function safeId(id: string) {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) throw new Error('Use a short ID with lowercase letters, numbers, and hyphens.');
  return id;
}
export function safeDocument(path: string) {
  if (!path || path.includes('\\') || path.split('/').some(p => !p || p === '.' || p === '..') || path === 'component.json') throw new Error('Invalid context path. Use relative document names.');
  return path;
}
export interface ComponentPackage { definition: ComponentDefinition; documents: Record<string, string> }
export class Catalog {
  constructor(readonly directory: string) {}
  async init() { await mkdir(this.directory, { recursive: true, mode: 0o700 }); }
  async ids() { return (await readdir(this.directory, { withFileTypes: true })).filter(d => d.isDirectory() && !d.name.startsWith('.')).map(d => d.name); }
  load(id: string) { return loadComponent(join(this.directory, safeId(id), 'component.json')); }
  async get(id: string): Promise<ComponentPackage & { revision: string }> {
    const component = await this.load(id);
    return { definition: component.definition, documents: Object.fromEntries(component.documents.map(d => [d.path, d.text])), revision: component.revision };
  }
  async save(pkg: ComponentPackage) {
    const id = safeId(pkg.definition.id);
    if (!pkg.documents || typeof pkg.documents !== 'object' || Array.isArray(pkg.documents)) throw new Error('Provide context documents as a path-to-text object.');
    const stage = join(this.directory, `.${randomUUID()}`);
    const destination = join(this.directory, id);
    const backup = `${stage}.backup`;
    await mkdir(stage, { mode: 0o700 });
    try {
      for (const [name, text] of Object.entries(pkg.documents)) {
        safeDocument(name);
        if (typeof text !== 'string' || Buffer.byteLength(text) > 256 * 1024) throw new Error('Context documents must be text, up to 256 KiB.');
        const path = join(stage, name);
        await mkdir(join(path, '..'), { recursive: true, mode: 0o700 });
        await writeFile(path, text, { mode: 0o600 });
      }
      await writeFile(join(stage, 'component.json'), JSON.stringify(pkg.definition, null, 2), { mode: 0o600 });
      await loadComponent(join(stage, 'component.json'));
      let replaced = false;
      try { await rename(destination, backup); replaced = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      try { await rename(stage, destination); }
      catch (error) { if (replaced) await rename(backup, destination); throw error; }
      await rm(backup, { recursive: true, force: true });
      return this.get(id);
    } finally { await rm(stage, { recursive: true, force: true }); }
  }
}
export async function saveJson(file: string, value: unknown) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  await rename(temporary, file);
}
export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return fallback; }
}
