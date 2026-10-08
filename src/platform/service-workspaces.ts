import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile, lstat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export interface ServiceWorkspaceFile { path: string; content: string; encoding?: 'utf8' | 'base64'; executable?: boolean }
export interface ServiceWorkspaceSpec { name: string; instructions: string; files: ServiceWorkspaceFile[]; command?: string[] }
export interface ServiceRecord {
  id: string; name: string; instructions: string; command: string[];
  state: 'draft' | 'preparing' | 'ready' | 'running' | 'passed' | 'failed' | 'cancelled';
  output: string; error?: string; startedAt?: string; finishedAt?: string;
  logs?: WorkspaceLog[]; outputTruncated?: boolean;
  createdBy?: { type: 'human' } | { type: 'agent'; agentId: string; name: string };
}
export interface WorkspaceLog { at: string; stream: 'stdout' | 'stderr' | 'agent'; text: string }
export function normalizeWorkspaceLogs(value: unknown, scrub: (text: string) => string = text => text, secrets: readonly string[] = []): WorkspaceLog[] {
  if (!Array.isArray(value) || value.length > 256) throw new Error('Invalid workspace stream logs.');
  let size = 0;
  const logs: WorkspaceLog[] = value.map(log => {
    if (!log || typeof log.at !== 'string' || log.at.length > 40 || !Number.isFinite(Date.parse(log.at)) || !['stdout', 'stderr', 'agent'].includes(log.stream)
        || typeof log.text !== 'string' || (size += Buffer.byteLength(log.text)) > 64 * 1024) throw new Error('Invalid workspace stream logs.');
    return { at: log.at, stream: log.stream, text: log.text };
  });
  const hidden = new Set<number>();
  // Keys can span chunks or be interrupted by the other stream. Scan both the
  // captured arrival order and each individual stream before mapping spans back.
  const groups = [logs.map((_, index) => index), ...(['stdout', 'stderr', 'agent'] as const).map(stream => logs.flatMap((log, index) => log.stream === stream ? [index] : []))];
  for (const indices of groups) {
    const text = indices.map(index => logs[index].text).join('');
    for (const secret of secrets.filter(Boolean)) {
      let match = text.indexOf(secret);
      while (match >= 0) {
        let offset = 0;
        for (const index of indices) {
          const end = offset + logs[index].text.length;
          if (offset < match + secret.length && end > match) hidden.add(index);
          offset = end;
        }
        match = text.indexOf(secret, match + 1);
      }
    }
  }
  const sanitized = logs.map((log, index) => ({ ...log, text: hidden.has(index) ? '[redacted]' : scrub(log.text) }));
  const sizes = sanitized.map((log, index) => ({ index, bytes: Buffer.byteLength(log.text) }));
  let sanitizedBytes = sizes.reduce((total, entry) => total + entry.bytes, 0);
  // Replacing short credential fragments with markers can increase the total.
  // Redact complete entries rather than silently cutting text or returning logs
  // that the next validation boundary would reject.
  if (sanitizedBytes > 64 * 1024) for (const entry of sizes.sort((a, b) => b.bytes - a.bytes || a.index - b.index)) {
    if (sanitizedBytes <= 64 * 1024) break;
    if (entry.bytes <= '[redacted]'.length) continue;
    sanitized[entry.index].text = '[redacted]';
    sanitizedBytes -= entry.bytes - '[redacted]'.length;
  }
  return sanitized;
}
export function scrubWorkspaceOutput(output: string, originalLogs: unknown, logs: WorkspaceLog[] | undefined, scrub: (text: string) => string) {
  const marker = '[redacted]', limit = 64 * 1024;
  if (Buffer.byteLength(output) > limit) return marker;
  const fragments = new Set<string>();
  if (Array.isArray(originalLogs) && logs) for (const [index, log] of logs.entries()) {
    const original = originalLogs[index]?.text;
    if (log.text === marker && typeof original === 'string' && original && original !== marker) fragments.add(original);
  }
  // Match only the original text. Replacing one-character chunks sequentially
  // would repeatedly match letters in newly inserted redaction markers.
  const coverage = new Int32Array(output.length + 1);
  for (const fragment of fragments) {
    let at = output.indexOf(fragment);
    while (at >= 0) {
      coverage[at]++; coverage[at + fragment.length]--;
      at = output.indexOf(fragment, at + 1);
    }
  }
  const preserved = new Uint8Array(output.length);
  for (let at = output.indexOf(marker); at >= 0; at = output.indexOf(marker, at + marker.length)) preserved.fill(1, at, at + marker.length);
  const parts: string[] = [];
  let bytes = 0, active = 0, start = 0, kind = -1;
  const append = (end: number) => {
    const text = kind === 1 ? marker : kind === 2 ? output.slice(start, end) : scrub(output.slice(start, end));
    bytes += Buffer.byteLength(text);
    if (bytes > limit) return false;
    parts.push(text); return true;
  };
  for (let index = 0; index <= output.length; index++) {
    active += coverage[index];
    const next = index === output.length ? -1 : preserved[index] ? 2 : active > 0 ? 1 : 0;
    if (next === kind) continue;
    if (index > start && !append(index)) return marker;
    start = index; kind = next;
  }
  return parts.join('');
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
// OS isolation is supplied by the hosted sandbox; this supervisor manages process lifetime.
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
      // Retired path-reference records must never surface or resume against host files.
      // Leave their metadata untouched so upgrade does not alter the original sources.
      if (Object.hasOwn(record, 'local')) continue;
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
  private directory(id: string) { return join(this.root, 'workspaces', id); }
  private async persist(record: ServiceRecord) {
    const path = join(this.root, 'records', `${record.id}.json`);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try { await writeFile(temporary, JSON.stringify(record, null, 2), { mode: 0o600 }); await rename(temporary, path); }
    finally { await rm(temporary, { force: true }); }
  }
  private append(record: ServiceRecord, text: string, stream: WorkspaceLog['stream']) {
    if (!text) return;
    const full = Buffer.from(record.output + text);
    const bytes = full.subarray(-this.maxOutputBytes);
    if (full.length > this.maxOutputBytes) record.outputTruncated = true;
    let start = 0;
    while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
    record.output = bytes.subarray(start).toString('utf8');
    const logs = record.logs ??= [];
    logs.push({ at: new Date().toISOString(), stream, text });
    let size = logs.reduce((sum, log) => sum + Buffer.byteLength(log.text), 0);
    while (logs.length > 256 || size > this.maxOutputBytes) {
      record.outputTruncated = true;
      const excess = size - this.maxOutputBytes;
      if (logs.length > 1) { size -= Buffer.byteLength(logs.shift()!.text); continue; }
      const tail = Buffer.from(logs[0].text).subarray(Math.max(0, excess));
      let offset = 0; while (offset < tail.length && (tail[offset] & 0xc0) === 0x80) offset++;
      logs[0].text = tail.subarray(offset).toString('utf8'); break;
    }
  }
  private available(id: string) {
    const record = this.record(id);
    if (this.closing) throw new Error('Service workspaces are shutting down.');
    if (this.active.has(id)) throw new Error('This workspace already has an active operation.');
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
  async get(id: string): Promise<ServiceRecord> {
    const record = this.record(id);
    if (!['preparing', 'running'].includes(record.state)) await this.active.get(id)?.done;
    return structuredClone(record);
  }
  async list(): Promise<ServiceRecord[]> { return Promise.all([...this.records.keys()].map(id => this.get(id))); }
  async export(id: string): Promise<ServiceWorkspaceSpec> {
    const record = this.record(id);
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
    record.state = state; record.output = ''; record.logs = []; record.outputTruncated = false; delete record.error; delete record.finishedAt; record.startedAt = new Date().toISOString();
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
      const output = await agent.prepare(this.directory(id), `${record.instructions}\n\nConfigured launch command (argument array): ${JSON.stringify(record.command)}`, signal);
      this.append(record, output, 'agent');
      if (JSON.stringify(record.command) === JSON.stringify(DEFAULT_COMMAND)) {
        const script = await lstat(join(this.directory(id), 'run.sh')).catch(() => undefined);
        if (!script?.isFile()) throw new Error('The agent did not create run.sh. Supply a launch command or prepare again with clearer instructions.');
      }
    });
  }
  async start(id: string): Promise<ServiceRecord> {
    return this.begin(id, 'running', this.timeoutMs, async (record, signal) => {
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
      const stdout = new StringDecoder('utf8'), stderr = new StringDecoder('utf8');
      child.stdout.on('data', chunk => this.append(record, stdout.write(chunk), 'stdout'));
      child.stderr.on('data', chunk => this.append(record, stderr.write(chunk), 'stderr'));
      child.stdout.on('end', () => this.append(record, stdout.end(), 'stdout'));
      child.stderr.on('end', () => this.append(record, stderr.end(), 'stderr'));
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
