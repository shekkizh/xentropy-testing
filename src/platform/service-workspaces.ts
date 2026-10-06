import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile, lstat, realpath, stat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';

export interface ServiceWorkspaceFile { path: string; content: string; encoding?: 'utf8' | 'base64'; executable?: boolean }
export interface ServiceWorkspaceSpec { name: string; instructions: string; files: ServiceWorkspaceFile[]; command?: string[] }
export interface LocalWorkspaceSpec { name: string; instructions: string; directory: string; paths?: string[]; command?: string[] }
export interface ServiceRecord {
  local?: { directory: string; paths: string[] };
  id: string; name: string; instructions: string; command: string[];
  state: 'draft' | 'preparing' | 'ready' | 'running' | 'passed' | 'failed' | 'cancelled';
  output: string; error?: string; startedAt?: string; finishedAt?: string;
}
export interface WorkspaceAgent { prepare(directory: string, instructions: string, signal: AbortSignal): Promise<string> }
interface ActiveOperation { controller: AbortController; done: Promise<void> }
export const SERVICE_FILE_LIMIT = 8 * 1024 * 1024;
const MAX_FILES = 500;
const DEFAULT_COMMAND = ['sh', 'run.sh'];
const reserved = new Set(['.git', '.codex']);
const exportExcluded = new Set(['.git', '.codex', 'node_modules', '.venv', 'venv', '__pycache__', '.cache']);

/** Only operational runtime variables reach supplied service commands, never model or platform credentials. */
export function serviceProcessEnvironment(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const keys = ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'PATHEXT', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'TMP', 'TEMP'];
  return Object.fromEntries(keys.flatMap(key => typeof source[key] === 'string' ? [[key, source[key]!]] : []));
}
function filePath(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value || value.length > 1024 || isAbsolute(value) || /^[a-z]:/i.test(value)
      || /[\\\x00-\x1f]/.test(value) || value.split('/').some(part => !part || part === '.' || part === '..' || reserved.has(part.normalize('NFC').toLowerCase()))) {
    throw new Error('Use relative file paths without traversal, .git, or .codex directories.');
  }
}
function validateSpec(value: ServiceWorkspaceSpec): { spec: ServiceWorkspaceSpec; files: { path: string; bytes: Buffer; executable: boolean }[] } {
  if (!value || typeof value !== 'object' || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 120
      || typeof value.instructions !== 'string' || Buffer.byteLength(value.instructions) > 256 * 1024
      || !Array.isArray(value.files) || value.files.length > MAX_FILES) throw new Error('Provide a name, instructions up to 256 KiB, and up to 500 workspace files.');
  if (Object.keys(value).some(key => !['name', 'instructions', 'files', 'command'].includes(key))) throw new Error('Uploaded workspaces accept file contents, not local path references.');
  const command = value.command ?? DEFAULT_COMMAND;
  if (!Array.isArray(command) || !command.length || command.length > 128 || command.some(arg => typeof arg !== 'string' || /\0/.test(arg) || arg.length > 65536) || !command[0].trim()) {
    throw new Error('The launch command must be a nonempty array of executable and argument strings.');
  }
  let total = 0;
  const names = new Set<string>();
  const prefixes = new Map<string, string>();
  const files = value.files.map(file => {
    if (!file || typeof file !== 'object') throw new Error('Each workspace file needs a path and content.');
    filePath(file.path);
    const segments = file.path.split('/');
    for (let depth = 1; depth <= segments.length; depth++) {
      const prefix = segments.slice(0, depth).join('/');
      const canonical = prefix.normalize('NFC').toLowerCase();
      if (prefixes.has(canonical) && prefixes.get(canonical) !== prefix) throw new Error('Workspace file paths must use unique, consistent directory spelling.');
      prefixes.set(canonical, prefix);
    }
    const canonicalPath = file.path.normalize('NFC').toLowerCase();
    if (names.has(canonicalPath) || [...names].some(name => name.startsWith(`${canonicalPath}/`) || canonicalPath.startsWith(`${name}/`))) throw new Error('Workspace file paths must be unique and cannot overlap directories.');
    names.add(canonicalPath);
    if (file.executable !== undefined && typeof file.executable !== 'boolean') throw new Error('File executable must be a boolean.');
    if (typeof file.content !== 'string' || (file.encoding !== undefined && !['utf8', 'base64'].includes(file.encoding))) throw new Error('File content must be UTF-8 text or base64-encoded bytes.');
    if (file.encoding === 'base64' && file.content.length % 4 !== 0) throw new Error('Invalid base64 file content.');
    if (file.encoding === 'base64' && file.content.length > Math.ceil(SERVICE_FILE_LIMIT / 3) * 4) throw new Error('Workspace files exceed the 8 MiB total limit.');
    const bytes = Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8');
    if (file.encoding === 'base64' && bytes.toString('base64') !== file.content) throw new Error('Invalid base64 file content.');
    total += bytes.length;
    if (total > SERVICE_FILE_LIMIT) throw new Error('Workspace files exceed the 8 MiB total limit.');
    return { path: file.path, bytes, executable: file.executable ?? false };
  });
  return { spec: { name: value.name.trim(), instructions: value.instructions, files: structuredClone(value.files), command: [...command] }, files };
}

// A small supervisor keeps the command's process group alive only while the
// platform owns its stdin pipe. This also cleans up on an abrupt platform exit.
// This is lifecycle management for trusted local code, not OS isolation.
const SUPERVISOR = String.raw`
const { spawn } = require('node:child_process');
const args = JSON.parse(process.argv[1]);
const windows = process.platform === 'win32';
const child = spawn(args[0], args.slice(1), { stdio: ['ignore', 'inherit', 'inherit'], detached: !windows });
let ending = false;
function signal(sig) { try { if (child.pid) windows ? child.kill(sig) : process.kill(-child.pid, sig); } catch (error) { if (error.code !== 'ESRCH') process.stderr.write('Could not stop all service processes.\n'); } }
function finish(code) {
  if (ending) return;
  ending = true;
  signal('SIGTERM');
  setTimeout(() => { signal('SIGKILL'); process.exit(code); }, 250);
}
child.on('error', error => { process.stderr.write(error.message + '\n'); finish(1); });
child.on('exit', (code, sig) => finish(code === null ? 1 : code));
process.stdin.resume();
process.stdin.on('end', () => finish(1));
process.stdin.on('error', () => finish(1));
process.on('SIGTERM', () => finish(1));
process.on('SIGINT', () => finish(1));
`;

export class ServiceWorkspaceManager {
  private readonly records = new Map<string, ServiceRecord>();
  private readonly active = new Map<string, ActiveOperation>();
  private initialized = false;
  private closing = false;
  private readonly timeoutMs: number;
  private readonly prepareTimeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly runtimeEnvironment: Record<string, string>;
  constructor(readonly root: string, options: { timeoutMs?: number; prepareTimeoutMs?: number; maxOutputBytes?: number; runtimeEnvironment?: Record<string, string> } = {}) {
    this.timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
    this.prepareTimeoutMs = options.prepareTimeoutMs ?? 10 * 60 * 1000;
    this.maxOutputBytes = options.maxOutputBytes ?? 64 * 1024;
    // Runtime-supplied transport configuration, never accepted from an imported
    // workspace. Hosted execution uses this for the VM's public TLS trust paths.
    this.runtimeEnvironment = { ...options.runtimeEnvironment };
    if ([this.timeoutMs, this.prepareTimeoutMs, this.maxOutputBytes].some(value => !Number.isSafeInteger(value) || value <= 0)) throw new Error('Service limits must be positive integers.');
  }
  async init() {
    if (this.initialized) return;
    await mkdir(join(this.root, 'records'), { recursive: true, mode: 0o700 });
    await mkdir(join(this.root, 'workspaces'), { recursive: true, mode: 0o700 });
    for (const file of await readdir(join(this.root, 'records'))) {
      if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
      const record = JSON.parse(await readFile(join(this.root, 'records', file), 'utf8')) as ServiceRecord;
      if (`${record.id}.json` !== file) throw new Error('Invalid service workspace metadata.');
      if (record.state === 'running' || record.state === 'preparing') {
        record.state = 'failed'; record.error = 'The platform stopped before this operation completed.'; record.finishedAt = new Date().toISOString();
        await this.persist(record);
      }
      this.records.set(record.id, record);
    }
    this.initialized = true;
  }
  private record(id: string) {
    if (!this.initialized) throw new Error('Initialize service workspaces first.');
    const record = this.records.get(id);
    if (!record) throw new Error('Service workspace not found.');
    return record;
  }
  private directory(id: string) { return this.records.get(id)?.local?.directory ?? join(this.root, 'workspaces', id); }
  private async verifyLocal(record: ServiceRecord) {
    if (!record.local) return;
    for (const [index, path] of [record.local.directory, ...record.local.paths].entries()) {
      const canonical = await realpath(path);
      const info = await stat(canonical);
      if (canonical !== path || (index === 0 ? !info.isDirectory() : !info.isDirectory() && !info.isFile())) throw new Error('A referenced local path changed or is unavailable. Create the workspace again with its current path.');
    }
  }
  private async persist(record: ServiceRecord) {
    const path = join(this.root, 'records', `${record.id}.json`);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try { await writeFile(temporary, JSON.stringify(record, null, 2), { mode: 0o600 }); await rename(temporary, path); }
    finally { await rm(temporary, { force: true }); }
  }
  private append(record: ServiceRecord, text: string) {
    const bytes = Buffer.from(record.output + text).subarray(-this.maxOutputBytes);
    let start = 0;
    while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
    record.output = bytes.subarray(start).toString('utf8');
  }
  private available(id: string) {
    const record = this.record(id);
    if (this.closing) throw new Error('Service workspaces are shutting down.');
    if (this.active.has(id) || (record.local && [...this.active.keys()].some(other => this.record(other).local?.directory === record.local!.directory))) throw new Error('This workspace or its local directory already has an active operation.');
    return record;
  }
  async create(value: ServiceWorkspaceSpec): Promise<ServiceRecord> {
    if (!this.initialized) throw new Error('Initialize service workspaces first.');
    if (this.closing) throw new Error('Service workspaces are shutting down.');
    const { spec, files } = validateSpec(value);
    const id = randomUUID();
    const directory = this.directory(id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      for (const file of files) {
        const target = join(directory, file.path);
        await mkdir(join(target, '..'), { recursive: true, mode: 0o700 });
        await writeFile(target, file.bytes, { mode: file.executable ? 0o700 : 0o600 });
      }
      const record: ServiceRecord = { id, name: spec.name, instructions: spec.instructions, command: spec.command!, state: 'draft', output: '' };
      await this.persist(record); this.records.set(id, record);
      return structuredClone(record);
    } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  }
  async createLocal(value: LocalWorkspaceSpec): Promise<ServiceRecord> {
    if (!this.initialized || this.closing) throw new Error('Service workspaces are not available.');
    if (!value || typeof value !== 'object' || Object.keys(value).some(key => !['name', 'instructions', 'command', 'directory', 'paths'].includes(key))) throw new Error('Local workspaces accept paths only; file uploads are for remote execution.');
    const { spec } = validateSpec({ name: value.name, instructions: value.instructions, command: value.command, files: [] });
    const paths = value.paths ?? [];
    if (!Array.isArray(paths) || paths.length > 500) throw new Error('Provide up to 500 local file or folder references.');
    const resolved: string[] = [];
    for (const [index, path] of [value.directory, ...paths].entries()) {
      if (typeof path !== 'string' || !isAbsolute(path) || path.length > 4096 || /[\x00-\x1f]/.test(path)) throw new Error('Provide absolute local filesystem paths.');
      const canonical = await realpath(path);
      const info = await stat(canonical);
      if (index === 0 ? !info.isDirectory() : !info.isDirectory() && !info.isFile()) throw new Error('Choose an existing working directory and regular files or folders.');
      resolved.push(canonical);
    }
    const record: ServiceRecord = { id: randomUUID(), name: spec.name, instructions: spec.instructions, command: spec.command!, state: 'draft', output: '',
      local: { directory: resolved[0], paths: [...new Set(resolved.slice(1))] } };
    // Only references are persisted. Never materialize, scan, copy, or remove the user's directory.
    await this.persist(record); this.records.set(record.id, record);
    return structuredClone(record);
  }
  async exportLocal(id: string): Promise<LocalWorkspaceSpec> {
    const record = this.record(id);
    if (!record.local) throw new Error('This workspace does not contain local path references.');
    return { name: record.name, instructions: record.instructions, command: [...record.command], directory: record.local.directory, paths: [...record.local.paths] };
  }
  async get(id: string): Promise<ServiceRecord> {
    const record = this.record(id);
    if (!['preparing', 'running'].includes(record.state)) await this.active.get(id)?.done;
    return structuredClone(record);
  }
  async list(): Promise<ServiceRecord[]> { return Promise.all([...this.records.keys()].map(id => this.get(id))); }
  async export(id: string): Promise<ServiceWorkspaceSpec> {
    const record = this.record(id);
    if (record.local) throw new Error('Local workspaces export path references only. Select files explicitly for remote upload.');
    if (this.active.has(id)) throw new Error('Stop this workspace before exporting its files.');
    const files: ServiceWorkspaceFile[] = [];
    let bytes = 0;
    const walk = async (relative = '') => {
      for (const entry of await readdir(join(this.directory(id), relative), { withFileTypes: true })) {
        // Installed dependencies and local agent configuration are reproducible
        // or private, rather than workspace source artifacts.
        if (exportExcluded.has(entry.name.normalize('NFC').toLowerCase())) continue;
        const path = relative ? `${relative}/${entry.name}` : entry.name;
        filePath(path);
        if (entry.isSymbolicLink()) throw new Error(`Cannot export a symbolic link: ${path}`);
        if (entry.isDirectory()) { await walk(path); continue; }
        if (!entry.isFile()) throw new Error(`Cannot export a non-file artifact: ${path}`);
        const stat = await lstat(join(this.directory(id), path));
        bytes += stat.size;
        if (bytes > SERVICE_FILE_LIMIT || files.length >= MAX_FILES) throw new Error('Export exceeds 500 files or 8 MiB. Remove generated bulk artifacts before exporting.');
        const content = await readFile(join(this.directory(id), path));
        // A uniform base64 envelope preserves bytes and bounds JSON overhead,
        // including UTF-8-valid binary data such as large NUL-filled fixtures.
        files.push({ path, content: content.toString('base64'), encoding: 'base64', executable: Boolean(stat.mode & 0o111) });
      }
    };
    await walk();
    return { name: record.name, instructions: record.instructions, command: [...record.command], files };
  }
  private async begin(id: string, state: 'preparing' | 'running', timeout: number, operation: (record: ServiceRecord, signal: AbortSignal) => Promise<void>): Promise<ServiceRecord> {
    const record = this.available(id);
    const controller = new AbortController();
    record.state = state; record.output = ''; delete record.error; delete record.finishedAt; record.startedAt = new Date().toISOString();
    let launch!: () => void;
    const started = new Promise<void>(resolve => { launch = resolve; });
    const active: ActiveOperation = { controller, done: Promise.resolve() };
    this.active.set(id, active);
    active.done = (async () => {
      await started;
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; controller.abort(new Error('Service operation timed out.')); }, timeout);
      try {
        controller.signal.throwIfAborted();
        await operation(record, controller.signal);
        controller.signal.throwIfAborted();
        record.state = state === 'preparing' ? 'ready' : 'passed';
      } catch (error) {
        record.state = controller.signal.aborted && !timedOut ? 'cancelled' : 'failed';
        record.error = timedOut ? 'Service operation timed out.' : controller.signal.aborted ? 'Service operation cancelled.' : error instanceof Error ? error.message : 'Service operation failed.';
      } finally {
        clearTimeout(timer); record.finishedAt = new Date().toISOString();
        try { await this.persist(record); } finally { this.active.delete(id); }
      }
    })();
    void active.done.catch(() => {});
    try { await this.persist(record); }
    catch (error) { controller.abort(); launch(); await active.done.catch(() => {}); throw error; }
    const snapshot = structuredClone(record); launch();
    return snapshot;
  }
  async prepare(id: string, agent: WorkspaceAgent): Promise<ServiceRecord> {
    return this.begin(id, 'preparing', this.prepareTimeoutMs, async (record, signal) => {
      await this.verifyLocal(record);
      const references = record.local ? `\n\nLOCAL EXECUTION: Work directly in ${JSON.stringify(record.local.directory)}. Use these original context paths in place, without copying or importing their contents into another workspace: ${JSON.stringify(record.local.paths)}. You may read the selected external context paths, but write generated software only in the working directory. Local changes affect the original files.` : '';
      const output = await agent.prepare(this.directory(id), `${record.instructions}\n\nConfigured launch command (argument array): ${JSON.stringify(record.command)}${references}`, signal);
      this.append(record, output);
      if (JSON.stringify(record.command) === JSON.stringify(DEFAULT_COMMAND)) {
        const script = await lstat(join(this.directory(id), 'run.sh')).catch(() => undefined);
        if (!script?.isFile()) throw new Error('The agent did not create run.sh. Supply a launch command or prepare again with clearer instructions.');
      }
    });
  }
  async start(id: string): Promise<ServiceRecord> {
    return this.begin(id, 'running', this.timeoutMs, async (record, signal) => {
      await this.verifyLocal(record);
      const directory = this.directory(id);
      const runtimeHome = join(this.root, 'runtime-homes', id);
      await mkdir(runtimeHome, { recursive: true, mode: 0o700 });
      signal.throwIfAborted();
      const child = spawn(process.execPath, ['-e', SUPERVISOR, JSON.stringify(record.command)], {
        cwd: directory, env: { ...serviceProcessEnvironment(), ...this.runtimeEnvironment, HOME: runtimeHome, USERPROFILE: runtimeHome }, stdio: ['pipe', 'pipe', 'pipe']
      });
      await this.trackProcess(child, record, signal);
    });
  }
  private async trackProcess(child: ChildProcessWithoutNullStreams, record: ServiceRecord, signal: AbortSignal) {
    await new Promise<void>((resolve, reject) => {
      let force: NodeJS.Timeout | undefined;
      const abort = () => {
        child.stdin.end(); child.kill('SIGTERM');
        force ??= setTimeout(() => child.kill('SIGKILL'), 2000);
      };
      child.stdin.on('error', () => {});
      child.stdout.on('data', chunk => this.append(record, chunk.toString('utf8')));
      child.stderr.on('data', chunk => this.append(record, chunk.toString('utf8')));
      child.once('error', error => { if (force) clearTimeout(force); signal.removeEventListener('abort', abort); reject(error); });
      child.once('close', (code, processSignal) => {
        if (force) clearTimeout(force); signal.removeEventListener('abort', abort);
        if (signal.aborted) reject(signal.reason);
        else if (code === 0) resolve();
        else reject(new Error(`Service command exited ${processSignal ? `with signal ${processSignal}` : `with code ${code}`}.`));
      });
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }
  async cancel(id: string): Promise<ServiceRecord> {
    this.record(id);
    const operation = this.active.get(id);
    if (operation) { operation.controller.abort(); await operation.done; }
    return this.get(id);
  }
  async close() {
    this.closing = true;
    await Promise.all([...this.active.keys()].map(id => this.cancel(id)));
  }
}
