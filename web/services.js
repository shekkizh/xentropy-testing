/* Service payloads remain files and native traffic. JSON is only the control-plane envelope. */
const $ = selector => document.querySelector(selector);
const storageKey = 'xentropy.service-draft.v2';
const localIntake = () => !state.remote && (Boolean(state.runtime) || document.body?.dataset.runtime === 'local');
const state = {runtime: null, records: [], selected: null, files: [], command: null, exported: null, timer: null, busy: false, remote: null, epoch: 0, operation: null, attempt: null, localModel: null, clerk: null, authConfigured: false, authKey: null, authIssuer: null, authError: null, mountedUser: null};
const active = record => ['preparing', 'running'].includes(record?.state);
const current = () => state.records.find(record => record.id === state.selected);
const validPath = path => typeof path === 'string' && path.length > 0 && path.length <= 1024 && !/^[a-z]:/i.test(path) && !/[\\\x00-\x1f]/.test(path) && !path.split('/').some(part => !part || ['.', '..', '.git', '.codex'].includes(part.normalize('NFC').toLowerCase()));
const message = (text, error = false) => {$('#message').textContent = text; $('#message').classList.toggle('error', error); $('#message').hidden = !text;};
const bytes = file => Math.floor(file.content.length * 3 / 4) - (file.content.endsWith('==') ? 2 : file.content.endsWith('=') ? 1 : 0);
const sizeLabel = size => size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1024 / 1024).toFixed(1)} MiB`;
function specification() {
  const common = {name: $('#workspace-name').value.trim(), instructions: $('#workspace-instructions').value, ...(state.command ? {command: [...state.command]} : {})};
  return localIntake() ? {...common, directory: $('#local-directory').value.trim(), paths: $('#local-paths').value.split(/\r?\n/).map(path => path.trim()).filter(Boolean)} : {...common, files: structuredClone(state.files)};
}
function restoreDraft(spec) {
  $('#workspace-name').value = spec.name; $('#workspace-instructions').value = spec.instructions;
  if (spec.directory !== undefined) {$('#local-directory').value = spec.directory; $('#local-paths').value = (spec.paths ?? []).join('\n');}
  else state.files = spec.files;
  state.command = spec.command ?? null; $('#workspace-command').value = state.command?.join('\n') ?? '';
}
function pathDrop(event) {
  event.preventDefault(); event.stopPropagation();
  const text = event.dataTransfer?.getData('text/uri-list') || event.dataTransfer?.getData('text/plain');
  if (!text) {message('This browser hides the original file path. Copy the absolute path from your file manager and paste it here; no file bytes were read.', true); return;}
  try {
    const paths = text.split(/\r?\n/).map(path => path.trim()).filter(path => path && !path.startsWith('#')).map(path => {
      if (path.startsWith('file:')) {const url = new URL(path); if (url.hostname && url.hostname !== 'localhost') throw new Error('Use a path on this machine.'); path = decodeURIComponent(url.pathname); if (/^\/[a-z]:\//i.test(path)) path = path.slice(1);}
      if (!/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(path) || /[\x00-\x1f]/.test(path)) throw new Error('Paste an absolute local path.');
      return path;
    });
    if (!paths.length) throw new Error('No local paths were supplied.');
    if (event.currentTarget.id === 'local-directory') {if (paths.length !== 1) throw new Error('Choose one working directory.'); $('#local-directory').value = paths[0];}
    else $('#local-paths').value = [...new Set([...$('#local-paths').value.split(/\r?\n/).filter(Boolean), ...paths])].join('\n');
    saveDraft(); message('Saved local path references. No files were copied.');
  } catch (error) {message(error.message, true);}
}
function saveDraft() {
  try {localStorage.setItem(storageKey, JSON.stringify(specification())); $('#draft-state').textContent = 'Draft saved on this device';}
  catch {$('#draft-state').textContent = 'Export to keep this draft';}
}
function canonicalBase64(content) {
  // Avoid repeated-group regexes: V8 can exhaust its stack on valid large files.
  if (typeof content !== 'string' || content.length > Math.ceil(8 * 1024 * 1024 / 3) * 4 || content.length % 4 || /[^A-Za-z0-9+/=]/.test(content)) return false;
  try {return btoa(atob(content)) === content;} catch {return false;}
}
function registerPath(path, paths, prefixes) {
  if (!validPath(path)) throw new Error(`Invalid relative file path: ${path}`);
  const canonical = path.normalize('NFC').toLowerCase();
  if (paths.has(canonical) || [...paths].some(existing => existing.startsWith(`${canonical}/`) || canonical.startsWith(`${existing}/`))) throw new Error(`Duplicate or overlapping file path: ${path}`);
  const parts = path.split('/');
  for (let length = 1; length <= parts.length; length++) {
    const prefix = parts.slice(0, length).join('/'), key = prefix.normalize('NFC').toLowerCase();
    if (prefixes.has(key) && prefixes.get(key) !== prefix) throw new Error(`File paths differ only in case or Unicode spelling: ${path}`);
    prefixes.set(key, prefix);
  }
  paths.add(canonical);
}
function normalizeSpec(value) {
  if (value?.directory !== undefined) {
    if (typeof value.name !== 'string' || value.name.length > 120 || typeof value.instructions !== 'string' || new TextEncoder().encode(value.instructions).length > 256 * 1024 || typeof value.directory !== 'string' || !value.directory.trim() || !Array.isArray(value.paths ?? []) || (value.paths ?? []).length > 500 || (value.paths ?? []).some(path => typeof path !== 'string') || value.files !== undefined) throw new Error('Provide a working directory and local path references, without uploaded file contents.');
    if (value.command !== undefined && (!Array.isArray(value.command) || !value.command.length || value.command.length > 128 || value.command.some(arg => typeof arg !== 'string' || arg.includes('\0') || arg.length > 65536) || !value.command[0].trim())) throw new Error('The workspace command must contain an executable and its arguments.');
    return {name: value.name, instructions: value.instructions, directory: value.directory, paths: [...(value.paths ?? [])], ...(value.command ? {command: [...value.command]} : {})};
  }
  if (!value || typeof value.name !== 'string' || typeof value.instructions !== 'string' || !Array.isArray(value.files)) throw new Error('Choose an exported service workspace.');
  if (value.name.length > 120 || new TextEncoder().encode(value.instructions).length > 256 * 1024 || value.files.length > 500) throw new Error('The workspace exceeds the name, instructions, or file limit.');
  if (value.command !== undefined && (!Array.isArray(value.command) || !value.command.length || value.command.length > 128 || value.command.some(arg => typeof arg !== 'string' || arg.includes('\0') || arg.length > 65536) || !value.command[0].trim())) throw new Error('The workspace command must contain an executable and its arguments.');
  const seen = new Set(), prefixes = new Map();
  const files = value.files.map(file => {
    if (file && typeof file.content === 'string' && (file.encoding === undefined || file.encoding === 'utf8')) {
      const buffer = new TextEncoder().encode(file.content); let binary = '';
      for (let offset = 0; offset < buffer.length; offset += 32768) binary += String.fromCharCode(...buffer.subarray(offset, offset + 32768));
      file = {...file, content: btoa(binary), encoding: 'base64'};
    }
    if (!file || file.encoding !== 'base64' || (file.executable !== undefined && typeof file.executable !== 'boolean') || !canonicalBase64(file.content)) throw new Error('The workspace contains an invalid or oversized file.');
    registerPath(file.path, seen, prefixes);
    return {path: file.path, content: file.content, encoding: 'base64', ...(file.executable !== undefined ? {executable: file.executable} : {})};
  });
  if (files.reduce((total, file) => total + bytes(file), 0) > 8 * 1024 * 1024) throw new Error('Selected files exceed the 8 MiB limit.');
  return {name: value.name, instructions: value.instructions, files, ...(value.command ? {command: [...value.command]} : {})};
}
function download(name, blob) {
  const url = URL.createObjectURL(blob), link = document.createElement('a'); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function downloadSpec(spec, name) {download(name, new Blob([JSON.stringify(spec, null, 2)], {type: 'application/json'}));}
function renderDraft() {
  const list = $('#context-list'); list.replaceChildren();
  state.files.forEach((file, index) => {
    const row = document.createElement('li'), label = document.createElement('span'), remove = document.createElement('button');
    label.className = 'file-path'; label.textContent = `${file.path} · ${sizeLabel(bytes(file))}`;
    remove.type = 'button'; remove.textContent = '×'; remove.setAttribute('aria-label', `Remove ${file.path}`);
    remove.onclick = () => {state.files.splice(index, 1); renderDraft(); saveDraft();}; row.append(label, remove); list.append(row);
  });
  $('#file-count').textContent = state.files.length ? `${state.files.length} files · ${sizeLabel(state.files.reduce((sum, file) => sum + bytes(file), 0))}` : 'No files selected';
}
const omittedDirectories = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.aws', '.ssh', '.config', '.codex', '.cache']);
const omittedFiles = new Set(['.npmrc', '.netrc', '.pypirc', 'credentials', 'credentials.json', 'credentials.ini', 'secrets.json', 'secrets.yaml', 'secrets.yml', 'id_rsa', 'id_ed25519']);
function excludedContextFile(path) {
  const parts = path.split('/').map(part => part.normalize('NFC').toLowerCase()), name = parts.at(-1);
  return parts.slice(0, -1).some(part => omittedDirectories.has(part)) || omittedFiles.has(name) || name === '.env' || name.startsWith('.env.');
}
function checkIntakeBudget(files) {
  if (state.files.length + files.length > 500) throw new Error('Choose up to 500 files. Select the files relevant to your service.');
  if (state.files.reduce((sum, file) => sum + bytes(file), 0) + files.reduce((sum, file) => sum + file.size, 0) > 8 * 1024 * 1024) throw new Error('Selected files exceed the 8 MiB limit.');
}
async function addFiles(files, omitted = {}) {
  if (localIntake()) throw new Error('Local execution accepts path references only. Paste the original paths; no file bytes were read.');
  const suppliedCount = files.length;
  files = files.filter(file => !file.webkitRelativePath || !excludedContextFile(file.webkitRelativePath.split('/').slice(1).join('/')));
  const skipped = suppliedCount - files.length + (omitted.files ?? 0);
  checkIntakeBudget(files);
  const pending = [...state.files], seen = new Set(), prefixes = new Map();
  for (const file of pending) registerPath(file.path, seen, prefixes);
  for (const file of files) {
    const path = file.webkitRelativePath ? file.webkitRelativePath.split('/').slice(1).join('/') : file.name;
    registerPath(path, seen, prefixes);
    const buffer = new Uint8Array(await file.arrayBuffer()); let binary = '';
    for (let offset = 0; offset < buffer.length; offset += 32768) binary += String.fromCharCode(...buffer.subarray(offset, offset + 32768));
    pending.push({path, content: btoa(binary), encoding: 'base64'});
  }
  state.files = pending; renderDraft(); saveDraft();
  if (skipped || omitted.folders) message(`Added ${files.length} files. Skipped ${skipped} files${omitted.folders ? ` and ${omitted.folders} ${omitted.folders === 1 ? 'folder' : 'folders'}` : ''} containing dependencies, caches, or common credentials.`);
  else if (!files.length) message('No files were found. Use Add files or Add folder to choose your service context.');
  else message(`Added ${files.length} ${files.length === 1 ? 'file' : 'files'} to the draft.`);
}
// Capture every entry/handle inside the drop event before awaiting anything:
// https://developer.mozilla.org/en-US/docs/Web/API/DataTransferItem/getAsFileSystemHandle
function captureDroppedItems(transfer) {
  const items = Array.from(transfer?.items ?? []).filter(item => item.kind === 'file');
  if (!items.length) return Array.from(transfer?.files ?? []).map(file => ({file}));
  return items.map(item => {
    const entry = (item.getAsEntry ?? item.webkitGetAsEntry)?.call(item);
    if (entry) return {entry};
    const file = item.getAsFile?.();
    if (typeof item.getAsFileSystemHandle === 'function') return {file, handle: Promise.resolve(item.getAsFileSystemHandle()).then(value => ({value}), error => ({error}))};
    if (!file) throw new Error('This browser cannot read the dropped folder. Use Add folder instead.');
    return {file};
  });
}
async function readDroppedFiles(items) {
  const files = [], omitted = {files: 0, folders: 0};
  const add = (file, path = '') => {
    files.push(path ? {name: file.name, size: file.size, webkitRelativePath: path, arrayBuffer: () => file.arrayBuffer()} : file);
    checkIntakeBudget(files);
  };
  const skip = (path, directory) => {
    if (directory && omittedDirectories.has(path.split('/').at(-1).normalize('NFC').toLowerCase())) {omitted.folders++; return true;}
    if (!directory && excludedContextFile(path.split('/').slice(1).join('/'))) {omitted.files++; return true;}
    // Reject malformed names before descending into potentially deep trees.
    if (!validPath(path)) throw new Error(`Invalid relative file path: ${path}`);
    return false;
  };
  async function entryFiles(entry, path) {
    if (skip(path, entry.isDirectory)) return;
    if (entry.isFile) {add(await new Promise((resolve, reject) => entry.file(resolve, reject)), path); return;}
    if (!entry.isDirectory) throw new Error(`Unsupported dropped entry: ${path}`);
    const reader = entry.createReader();
    // Chromium returns directory contents in batches, often 100 entries each.
    while (true) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const child of batch) await entryFiles(child, `${path}/${child.name}`);
    }
  }
  async function handleFiles(handle, path) {
    if (skip(path, handle.kind === 'directory')) return;
    if (handle.kind === 'file') {add(await handle.getFile(), path); return;}
    if (handle.kind !== 'directory' || typeof handle.values !== 'function') throw new Error('This browser cannot read the dropped folder. Use Add folder instead.');
    for await (const child of handle.values()) await handleFiles(child, `${path}/${child.name}`);
  }
  for (const item of items) {
    if (item.entry) {
      if (item.entry.isDirectory) await entryFiles(item.entry, item.entry.name);
      else if (item.entry.isFile) add(await new Promise((resolve, reject) => item.entry.file(resolve, reject)));
      else throw new Error('The dropped item is not a file or folder.');
    } else if (item.handle) {
      const {value: handle, error} = await item.handle;
      if (error || !handle) {
        if (item.file) {add(item.file); continue;}
        throw new Error('The dropped item could not be read. Use Add files or Add folder instead.');
      }
      if (handle.kind === 'directory') await handleFiles(handle, handle.name);
      else if (handle.kind === 'file') add(await handle.getFile());
      else throw new Error('The dropped item is not a file or folder.');
    } else add(item.file);
  }
  return {files, omitted};
}
function wireDropZone() {
  const zone = $('#context-dropzone'); let depth = 0;
  const isFileDrag = event => Array.from(event.dataTransfer?.types ?? []).includes('Files');
  const reset = () => {depth = 0; zone.classList.remove('is-dragging');};
  zone.onclick = () => {if (!state.busy) $('#context-files').click();};
  zone.ondragenter = event => {if (isFileDrag(event)) {event.preventDefault(); depth++; if (!state.busy) zone.classList.add('is-dragging');}};
  zone.ondragleave = event => {if (isFileDrag(event) && --depth <= 0) reset();};
  zone.ondragover = event => {if (isFileDrag(event)) {event.preventDefault(); event.dataTransfer.dropEffect = state.busy ? 'none' : 'copy';}};
  zone.ondrop = event => {
    event.preventDefault(); event.stopPropagation(); reset();
    if (state.busy) {message('Wait for the current operation before adding files.'); return;}
    let dropped; try {dropped = captureDroppedItems(event.dataTransfer);} catch (error) {message(error.message, true); return;}
    return action(async () => {
      zone.setAttribute('aria-busy', 'true');
      try {const {files, omitted} = await readDroppedFiles(dropped); await addFiles(files, omitted);}
      finally {zone.setAttribute('aria-busy', 'false');}
    });
  };
  // A missed drop must never replace the workspace page with the dropped file.
  document.addEventListener('dragover', event => {if (isFileDrag(event)) event.preventDefault();});
  document.addEventListener('drop', event => {if (isFileDrag(event)) {event.preventDefault(); reset(); message('Drop files in the marked area, or use Add files.');}});
}
function sameClerkSession(remote) {
  return Boolean(state.clerk?.session && state.clerk?.user && state.clerk.session.id === remote.sessionId && state.clerk.user.id === remote.userId);
}
function resetHostedSession() {
  if (state.remote?.authentication !== 'clerk') return;
  state.remote.controller?.abort();
  resetConnectionRecords(); state.remote = null; state.busy = false; $('#available-models').replaceChildren();
  $('#model').value = state.localModel ?? ''; state.localModel = null;
  renderConnection(); renderRecords();
  if (state.runtime) refreshRecords().catch(error => message(error.message, true));
}
function renderHostedAccount() {
  $('#hosted-account').hidden = !state.authConfigured;
  $('#hosted-credential-label').hidden = state.authConfigured;
  $('#hosted-credential').required = !state.authConfigured;
  $('#hosted-credential').disabled = state.authConfigured;
  $('#hosted-credential-help').textContent = state.authConfigured ? 'Sign in to use hosted execution. Local execution and your browser draft remain available without an account.' : 'Use the origin and bearer credential provided by your operator. The credential stays in this tab’s memory and is cleared when you disconnect or reload.';
  const signedIn = Boolean(state.clerk?.session && state.clerk?.user);
  $('#hosted-auth-status').textContent = state.authError ?? (signedIn ? 'Signed in · hosted workspaces belong to your account.' : state.clerk ? 'Sign in or create an account for hosted execution.' : 'Loading account sign-in…');
  $('#hosted-sign-in').hidden = $('#hosted-sign-up').hidden = signedIn;
  $('#hosted-sign-in').disabled = $('#hosted-sign-up').disabled = !state.clerk || Boolean(state.authError);
  $('#hosted-user-button').hidden = !signedIn;
}
function loadClerkScript(src, key) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script'); script.src = src; script.crossOrigin = 'anonymous'; script.async = true;
    if (key) script.setAttribute('data-clerk-publishable-key', key);
    const timer = setTimeout(() => reject(new Error('Account sign-in could not load. Reload to try again. Local execution remains available.')), 20000);
    script.onload = () => {clearTimeout(timer); resolve();};
    script.onerror = () => {clearTimeout(timer); reject(new Error('Account sign-in could not load. Reload to try again. Local execution remains available.'));};
    document.head.append(script);
  });
}
async function initializeHostedAuth() {
  const key = $('meta[name="xentropy-clerk-publishable-key"]')?.content?.trim();
  const origin = $('meta[name="xentropy-service-origin"]')?.content?.trim();
  if (origin) {try {$('#hosted-origin').value = remoteOrigin(origin);} catch {message('The configured hosted runtime origin is invalid.', true);}}
  if (!key) return;
  state.authConfigured = true; state.authKey = key; renderConnection();
  try {
    if (!/^pk_(test|live)_[A-Za-z0-9+/=]+$/.test(key)) throw new Error('Account sign-in is not configured correctly.');
    const decoded = atob(key.replace(/^pk_(test|live)_/, ''));
    if (!decoded.endsWith('$')) throw new Error('Account sign-in is not configured correctly.');
    const host = decoded.slice(0, -1);
    if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(host)) throw new Error('Account sign-in is not configured correctly.');
    state.authIssuer = `https://${host}`;
    await loadClerkScript(`${state.authIssuer}/npm/@clerk/ui@1/dist/ui.browser.js`);
    await loadClerkScript(`${state.authIssuer}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`, key);
    await window.Clerk.load({ui: {ClerkUI: window.__internal_ClerkUICtor}, signInFallbackRedirectUrl: location.href, signUpFallbackRedirectUrl: location.href});
    state.clerk = window.Clerk;
    $('#hosted-sign-in').onclick = () => state.clerk.openSignIn();
    $('#hosted-sign-up').onclick = () => state.clerk.openSignUp();
    state.clerk.addListener(() => {
      if (state.remote?.authentication === 'clerk' && !sameClerkSession(state.remote)) resetHostedSession();
      const mounted = state.clerk.session && state.clerk.user ? `${state.clerk.user.id}:${state.clerk.session.id}` : null;
      if (mounted !== state.mountedUser) {
        if (state.mountedUser) state.clerk.unmountUserButton($('#hosted-user-button'));
        state.mountedUser = mounted;
        if (mounted) state.clerk.mountUserButton($('#hosted-user-button'));
      }
      renderConnection();
    });
    renderConnection();
  } catch (error) {state.authError = error.message; renderConnection();}
}
function remoteOrigin(value) {
  let parsed; try {parsed = new URL(value.trim());} catch {throw new Error('Enter a valid hosted runtime origin.');}
  const loopback = ['127.0.0.1', 'localhost'].includes(parsed.hostname);
  if ((parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') throw new Error('Use an HTTPS origin without a path, credentials, query, or fragment. HTTP is allowed only on loopback.');
  return parsed.origin;
}
function remotePath(path) {
  if (path === '/capabilities') return '/v1/capabilities';
  if (path === '/subscription') return '/v1/subscription';
  if (!/^\/service-workspaces(?:\/[a-zA-Z0-9_-]+(?:\/(?:prepare|run|cancel|export))?)?$/.test(path)) throw new Error('Unsupported hosted workspace operation.');
  return path.replace('/service-workspaces', '/v1/workspaces');
}
async function apiRequest(path, method = 'GET', body, options = {}, remote = state.remote) {
  const epoch = state.epoch;
  const assertCurrent = () => {
    if (remote?.authentication === 'clerk' && (epoch !== state.epoch || !sameClerkSession(remote))) throw new Error('Your account session changed. Reconnect before using hosted execution.');
  };
  assertCurrent();
  let token = remote?.token;
  if (remote?.authentication === 'clerk') {
    try {token = await state.clerk.session.getToken({skipCache: true});}
    catch {throw new Error('Your account session could not be refreshed. Sign in again or retry when connected.');}
  }
  assertCurrent();
  if (remote?.authentication === 'clerk' && !token) {resetHostedSession(); throw new Error('Sign in again before using hosted execution.');}
  const url = remote ? new URL(remotePath(path), remote.origin).href : `/api${path}`;
  const signals = [options.signal, remote?.controller?.signal].filter(Boolean);
  const signal = signals.length ? AbortSignal.any(signals) : undefined;
  let response;
  try {
    response = await fetch(url, {method, credentials: remote ? 'omit' : 'same-origin', redirect: 'error',
      headers: {'content-type': 'application/json', ...(remote ? {authorization: `Bearer ${token}`} : {'x-xentropy-csrf': state.runtime?.csrf ?? ''}), ...(options.idempotencyKey ? {'idempotency-key': options.idempotencyKey} : {})},
      ...(body === undefined ? {} : {body: JSON.stringify(body)}), ...(signal ? {signal} : {})});
  } catch {throw new Error(remote ? 'Could not reach the hosted runtime. Check its availability and whether it permits this page’s origin.' : 'Could not reach the local runtime.');}
  assertCurrent();
  let value; try {value = await response.json();} catch {throw new Error('The runtime returned an unreadable response.');}
  assertCurrent();
  if (!response.ok) {
    if (remote?.authentication === 'clerk' && response.status === 401) resetHostedSession();
    const reason = typeof value.error === 'string' ? value.error : value.error?.message ?? `Request failed (${response.status}).`;
    const error = new Error(token ? reason.replaceAll(token, '[credential removed]') : reason); error.status = response.status;
    if (typeof value.code === 'string') error.code = value.code;
    throw error;
  }
  return value;
}
const request = (path, method = 'GET', body, options = {}) => apiRequest(path, method, body, options);
function responseRecord(value) {
  const record = value?.record ?? value;
  if (!record || typeof record.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(record.id) || typeof record.name !== 'string' || typeof record.output !== 'string' || !['draft', 'preparing', 'ready', 'running', 'passed', 'failed', 'cancelled'].includes(record.state)) throw new Error('The runtime returned an invalid workspace record.');
  return record;
}
function resetConnectionRecords() {
  clearTimeout(state.timer); state.records = []; state.selected = null; state.attempt = null; state.operation = null; state.epoch++; clearInspection();
  $('#record-hosting').hidden = true;
}
const creditAmount = value => Number.isSafeInteger(value) && value >= 0;
const creditLabel = amount => `$${(amount / 1000000).toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 6})}`;
const creditRate = value => creditAmount(value?.amountMicroUsd) && /^[a-f0-9]{64}$/.test(value?.rateVersion ?? '');
const admissionRejections = new Set(['credit_price_changed', 'service_busy', 'credit_rate_not_configured', 'hosting_disabled', 'preparation_disabled', 'model_access_not_configured']);
function operationRate(capabilities, kind, model) {
  const pricing = capabilities.pricing;
  return kind === 'prepare' ? (Array.isArray(pricing?.prepareRates) ? pricing.prepareRates.find(item => item.model === model) : null) : pricing?.runRate;
}
function pricedModels(capabilities) {
  const approved = new Set(Array.isArray(capabilities.models) ? capabilities.models : []);
  return Array.isArray(capabilities.pricing?.prepareRates) ? capabilities.pricing.prepareRates.filter(rate => approved.has(rate.model) && creditRate(rate)).map(rate => rate.model) : [];
}
function setHostedModels(capabilities, preserve = true) {
  const selected = $('#model').value, models = pricedModels(capabilities);
  $('#available-models').replaceChildren();
  for (const model of models) $('#available-models').append(new Option(model, model));
  $('#model').value = preserve ? selected : models[0] ?? '';
}
function subscriptionBalance(value) {
  const credits = value?.credits;
  if (value?.plan?.id !== 'free' || value.plan.monthlyPriceUsd !== 0 || credits?.unit !== 'micro-USD'
      || !creditAmount(credits.includedMicroUsd) || !creditAmount(credits.usedMicroUsd) || !creditAmount(credits.remainingMicroUsd)
      || credits.remainingMicroUsd !== Math.max(0, credits.includedMicroUsd - credits.usedMicroUsd)
      || typeof credits.resetsAt !== 'string' || !Number.isFinite(Date.parse(credits.resetsAt)) || credits.rollover !== false) {
    throw new Error('The hosted runtime returned an invalid subscription balance.');
  }
  return value;
}
function renderCredits() {
  const subscription = state.remote?.subscription, error = state.remote?.subscriptionError;
  $('#hosted-plan').textContent = subscription ? 'Free subscription · $0/month' : '';
  $('#hosted-monthly-credits').textContent = subscription ? creditLabel(subscription.credits.includedMicroUsd) : 'Unavailable';
  $('#hosted-remaining-credits').textContent = subscription && !error ? creditLabel(subscription.credits.remainingMicroUsd) : 'Unavailable';
  $('#hosted-credit-reset').textContent = subscription ? `${new Date(subscription.credits.resetsAt).toISOString().slice(0, 10)} UTC` : 'Unavailable';
  $('#hosted-credit-error').textContent = error ?? ''; $('#hosted-credit-error').hidden = !error;
  const pricing = state.remote?.capabilities.pricing;
  const tariff = value => pricing?.unit === 'micro-USD' && creditRate(value) ? `${creditLabel(value.amountMicroUsd)} credits` : null;
  const model = $('#model').value.trim(), prepare = Array.isArray(pricing?.prepareRates) ? pricing.prepareRates.find(rate => rate.model === model) : null;
  $('#operation-credit-help').hidden = !state.remote;
  const actualCharge = state.remote?.lastCharge;
  $('#operation-credit-help').textContent = state.remote ? `${state.remote.capabilities.serviceWorkspaces.prepareAvailable ? `Prepare${model ? ` (${model})` : ''}: ${tariff(prepare) ?? 'choose a priced model'}. ` : ''}Run: ${tariff(pricing?.runRate) ?? 'price unavailable'}. ${actualCharge ? `Last returned charge: ${creditLabel(actualCharge.amountMicroUsd)} credits${actualCharge.replayed ? ' (replayed; no additional charge)' : ''}. ` : ''}Recovering the same request adds no charge.` : '';
}
async function refreshHostedTerms(remote = state.remote, epoch = state.epoch) {
  const [capabilities, subscription] = await Promise.all([
    apiRequest('/capabilities', 'GET', undefined, {signal: AbortSignal.timeout(15000)}, remote),
    apiRequest('/subscription', 'GET', undefined, {signal: AbortSignal.timeout(15000)}, remote).then(subscriptionBalance),
  ]);
  if (state.remote !== remote || state.epoch !== epoch) return false;
  remote.capabilities = capabilities; remote.subscription = subscription; remote.subscriptionError = null;
  setHostedModels(capabilities); renderConnection(); return true;
}
async function refreshSubscription(remote = state.remote, epoch = state.epoch) {
  if (!remote) return;
  try {
    const subscription = subscriptionBalance(await apiRequest('/subscription', 'GET', undefined, {signal: AbortSignal.timeout(15000)}, remote));
    if (state.remote !== remote || state.epoch !== epoch) return;
    remote.subscription = subscription; remote.subscriptionError = null;
  } catch (error) {
    if (state.remote !== remote || state.epoch !== epoch) return;
    remote.subscriptionError = error.status === 401 || error.status === 403 ? 'Subscription access was denied. Reconnect with a valid credential.' : 'Credit balance unavailable. Refresh to check the balance before another operation.';
  }
  renderCredits();
}
function renderConnection() {
  const hosted = Boolean(state.remote);
  $('#local-intake').hidden = !localIntake(); $('#local-directory').required = localIntake(); $('#remote-intake').hidden = localIntake();
  $('#hosted-connect-form').hidden = hosted; $('#hosted-connected').hidden = !hosted;
  $('#connection-summary').textContent = hosted ? 'Hosted runtime connected' : 'Connect hosted runtime';
  $('#connect-hosted').disabled = state.busy || Boolean(state.operation) || (state.authConfigured && !state.clerk?.session);
  renderHostedAccount();
  $('#disconnect-hosted').disabled = state.busy || Boolean(state.operation);
  $('#runtime-help').hidden = hosted || Boolean(state.runtime);
  $('#execution-title').textContent = hosted ? 'Hosted execution' : state.runtime ? 'Local execution' : 'Execution';
  $('#runtime-state').textContent = hosted ? 'Connected to hosted runtime' : state.runtime ? 'Connected to local runtime' : 'Browser draft · choose a runtime';
  $('#hosted-origin-label').textContent = state.remote?.origin ?? '';
  $('#workspace-empty p').textContent = hosted && !state.remote.capabilities.serviceWorkspaces.prepareAvailable ? 'Create a workspace from runnable files. This runtime supports execution; prepare your files locally first.' : 'Create or select a workspace to prepare its files and run your tests.';
  const seconds = state.remote?.capabilities.serviceWorkspaces.seconds ?? 240;
  $('#hosted-limits').textContent = `Runs last up to ${seconds} seconds. Run your service and test client together; there is no persistent public endpoint. Recover a disconnected request without starting another run.`;
  $('#account-help').textContent = hosted ? state.remote.capabilities.serviceWorkspaces.prepareAvailable ? 'Choose a model approved by this hosted runtime. Model access is supplied by its operator.' : 'Hosted preparation is disabled on this runtime. Run supplied code using an existing launch command, or prepare locally and explicitly select the resulting files for upload.' : 'Preparation uses this machine’s Codex login. Run npx codex login if needed.';
  $('#execution-scope').textContent = hosted ? 'Prepare and Run send these workspace files to the hosted runtime. Each operation uses a fresh sandbox and consumes the displayed credits when admitted.' : 'Run uses the original working directory on this machine. Preparation may edit its files; inputs are referenced in place, without copying.';
  $('#run-explanation').textContent = hosted ? `Keep the service and test client in the same run, with the server stopped when tests finish. Runs have a ${seconds}-second limit and do not expose a persistent public service.` : 'A running service stays available for your clients until it exits or you cancel. A finished run reports the process exit result; inspect test output for behavioral results.';
  renderCredits();
}
async function connectHosted(origin, token) {
  const epoch = state.epoch;
  const remote = {origin: remoteOrigin(origin), capabilities: null};
  if (state.authConfigured) {
    if (!state.clerk?.session || !state.clerk?.user) throw new Error('Sign in before connecting to hosted execution.');
    remote.authentication = 'clerk'; remote.controller = new AbortController(); remote.userId = state.clerk.user.id; remote.sessionId = state.clerk.session.id;
    const response = await fetch(new URL('/v1/capabilities', remote.origin).href, {credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000)});
    const discovery = await response.json();
    if (!response.ok || discovery.authentication?.mode !== 'clerk' || discovery.authentication.publishableKey !== state.authKey || discovery.authentication.issuer !== state.authIssuer) throw new Error('This runtime does not use this page’s Clerk account. Choose the configured hosted runtime.');
    if (epoch !== state.epoch || !sameClerkSession(remote)) throw new Error('Your account session changed. Reconnect before using hosted execution.');
  } else {
    remote.token = token.trim();
    if (!/^xent_s_[A-Za-z0-9_-]+$/.test(remote.token)) throw new Error('Enter the operator-issued service credential beginning xent_s_.');
  }
  const [capabilities, subscription] = await Promise.all([
    apiRequest('/capabilities', 'GET', undefined, {}, remote),
    apiRequest('/subscription', 'GET', undefined, {}, remote).then(subscriptionBalance),
  ]);
  if (!capabilities.serviceWorkspaces?.available) throw new Error('This runtime does not currently offer hosted service workspaces.');
  const records = await apiRequest('/service-workspaces', 'GET', undefined, {}, remote);
  if (!Array.isArray(records)) throw new Error('The hosted runtime returned an invalid workspace list.');
  records.forEach(responseRecord);
  if (epoch !== state.epoch || (remote.authentication === 'clerk' && !sameClerkSession(remote))) throw new Error('The connection changed. Reconnect to continue.');
  if (!state.remote) state.localModel = $('#model').value;
  remote.capabilities = capabilities; remote.subscription = subscription; resetConnectionRecords(); state.remote = remote; state.records = records; state.selected = records[0]?.id ?? null;
  setHostedModels(capabilities, false); $('#hosted-connection').open = true;
  renderConnection(); renderRecords(); schedulePoll();
  message('Hosted runtime connected. Select the files to upload before creating a workspace. Local path references are not transferred; saved workspaces belong to this runtime.');
}
async function disconnectHosted() {
  const uncertain = Boolean(state.attempt?.ambiguous);
  resetConnectionRecords(); state.remote = null; $('#hosted-credential').value = ''; $('#available-models').replaceChildren();
  $('#model').value = state.localModel ?? ''; state.localModel = null;
  if (state.runtime) await refreshRecords();
  renderConnection(); renderRecords(); message(uncertain ? 'Hosted runtime disconnected. The last operation may continue on the runtime; reconnect to check its status. Your draft remains on this device.' : 'Hosted runtime disconnected. Your draft remains on this device.');
}
function acceptExecution(value) {
  const record = responseRecord(value);
  if (state.remote) state.remote.lastCharge = creditRate(value?.charge) ? {...value.charge, replayed: value.replayed === true} : null;
  updateRecord(record);
  if (value?.callId) {
    const cleanup = typeof value.hosting?.cleanup === 'string' ? ` · Sandbox cleanup: ${value.hosting.cleanup}` : '';
    $('#record-hosting').textContent = `Call ${value.callId}${value.replayed ? ' · Replayed result' : ''}${cleanup}`; $('#record-hosting').hidden = false;
  }
  if (value?.spec) {try {showExport(normalizeSpec(value.spec));} catch (error) {message(`Execution returned; workspace files could not be displayed: ${error.message}`, true);}}
  return record;
}
async function executeWorkspace(kind, recover = false) {
  if (!state.remote) return action(async () => {clearInspection(); acceptExecution(await request(`/service-workspaces/${encodeURIComponent(state.selected)}/${kind}`, 'POST', kind === 'prepare' && $('#model').value.trim() ? {model: $('#model').value.trim()} : {})); schedulePoll();});
  if (state.busy || state.operation) return;
  if (state.attempt?.ambiguous && !recover) return;
  if (!recover) {
    const displayedRate = operationRate(state.remote.capabilities, kind, $('#model').value.trim());
    state.busy = true; renderRecords();
    try {
      if (!await refreshHostedTerms()) return;
      const capabilities = state.remote.capabilities, pricing = capabilities.pricing, model = $('#model').value.trim();
      const rate = operationRate(capabilities, kind, model);
      if (!capabilities.serviceWorkspaces?.available || (kind === 'prepare' && !capabilities.serviceWorkspaces.prepareAvailable)
          || pricing?.unit !== 'micro-USD' || !creditRate(rate)) throw new Error(kind === 'prepare' ? 'Choose a model with an available preparation price.' : 'The hosted run price is unavailable. Refresh before trying again.');
      if (!creditRate(displayedRate) || displayedRate.rateVersion !== rate.rateVersion || displayedRate.amountMicroUsd !== rate.amountMicroUsd) {
        message('The credit price changed. Review the updated price, then click again to start the operation.'); return;
      }
    } catch (error) {message(error.message, true); return;}
    finally {state.busy = false; renderRecords();}
  }
  const model = $('#model').value.trim(), quote = operationRate(state.remote.capabilities, kind, model);
  const attempt = recover ? state.attempt : {id: state.selected, kind, key: crypto.randomUUID(), previous: structuredClone(current()), body: {...(kind === 'prepare' ? {model} : {}), creditRateVersion: quote.rateVersion}, epoch: state.epoch};
  if (!attempt || attempt.id !== state.selected || attempt.epoch !== state.epoch) return;
  state.attempt = attempt; state.operation = attempt; clearInspection(); message('');
  updateRecord({...current(), state: attempt.kind === 'prepare' ? 'preparing' : 'running'}); renderRecords(); schedulePoll();
  try {
    const result = await request(`/service-workspaces/${encodeURIComponent(attempt.id)}/${attempt.kind}`, 'POST', attempt.body, {idempotencyKey: attempt.key, signal: AbortSignal.timeout(285000)});
    if (attempt.epoch !== state.epoch) return;
    acceptExecution(result); state.attempt = null;
  } catch (error) {
    if (attempt.epoch !== state.epoch) return;
    if (admissionRejections.has(error.code) || (error.status && error.status < 500 && error.status !== 409)) {
      state.attempt = null; updateRecord(attempt.previous);
      try {updateRecord(responseRecord(await request(`/service-workspaces/${encodeURIComponent(attempt.id)}`)));} catch { /* Keep the last observed state if status also fails. */ }
      if (admissionRejections.has(error.code)) {
        try {await refreshHostedTerms();} catch { /* The next fresh operation must fetch a valid quote before admission. */ }
      }
      if (error.code === 'credit_price_changed') {
        message(`${error.message} Review the current price before starting another operation.`, true);
      } else message(error.message, true);
    } else {
      attempt.ambiguous = true;
      message(`${error.message} The operation may still be running. Refresh status or use Recover last request to retrieve its result without starting it again.`, true);
    }
  } finally {if (attempt.epoch === state.epoch) {await refreshSubscription(state.remote, attempt.epoch); state.operation = null; renderRecords(); schedulePoll();}}
}
function updateRecord(record) {
  const index = state.records.findIndex(item => item.id === record.id);
  if (index < 0) state.records.unshift(record); else state.records[index] = record;
  renderRecords();
}
function renderRecords() {
  const select = $('#saved-workspaces'); select.replaceChildren();
  if (!state.records.length) select.add(new Option('Create a workspace to begin', ''));
  for (const record of state.records) select.add(new Option(`${record.name} · ${record.state}`, record.id));
  const connected = Boolean(state.runtime || state.remote);
  select.value = state.selected ?? ''; select.disabled = !connected || !state.records.length || state.busy || Boolean(state.operation) || Boolean(state.attempt?.ambiguous);
  for (const selector of ['#context-dropzone', '#add-files', '#add-folder']) $(selector).disabled = state.busy;
  $('#create-workspace').disabled = !connected || state.busy || Boolean(state.operation) || Boolean(state.attempt?.ambiguous);
  $('#refresh-workspaces').disabled = !connected || state.busy;
  renderConnection();
  const record = current(); $('#workspace-empty').hidden = Boolean(record); $('#workspace-detail').hidden = !record;
  if (!record) return;
  $('#record-name').textContent = record.name; $('#record-instructions').textContent = record.instructions;
  $('#record-state').textContent = record.state; $('#record-state').dataset.state = record.state;
  $('#record-command').textContent = (record.command ?? ['sh', 'run.sh']).join(' ');
  $('#record-output').textContent = record.output || 'No output yet.';
  $('#record-error').textContent = record.error ?? ''; $('#record-error').hidden = !record.error;
  const uncertain = Boolean(state.attempt?.ambiguous && state.attempt.id === record.id);
  $('#prepare-workspace').disabled = state.busy || active(record) || Boolean(state.operation) || uncertain || (state.remote && !state.remote.capabilities.serviceWorkspaces.prepareAvailable);
  $('#run-workspace').disabled = state.busy || active(record) || Boolean(state.operation) || uncertain;
  $('#cancel-workspace').disabled = state.busy || (!active(record) && !state.operation);
  $('#recover-request').hidden = !uncertain; $('#recover-request').disabled = state.busy || Boolean(state.operation);
  $('#model').disabled = Boolean(state.operation) || Boolean(state.remote && !state.remote.capabilities.serviceWorkspaces.prepareAvailable);
  $('#inspect-files').disabled = state.busy || active(record);
}
async function action(work) {
  if (state.busy) return;
  state.busy = true; message(''); renderRecords();
  try {await work();} catch (error) {message(error.message ?? 'Something went wrong.', true);}
  finally {state.busy = false; renderRecords();}
}
async function refreshRecords() {
  const epoch = state.epoch, records = await request('/service-workspaces');
  if (epoch !== state.epoch) return;
  state.records = records;
  if (!Array.isArray(state.records)) throw new Error('The runtime returned an invalid workspace list.');
  if (!state.records.some(record => record.id === state.selected)) state.selected = state.records[0]?.id ?? null;
  if (state.remote) await refreshHostedTerms();
  renderRecords(); schedulePoll();
}
function clearInspection() {state.exported = null; $('#generated-files').hidden = true; $('#record-hosting').hidden = true;}
function schedulePoll() {
  clearTimeout(state.timer);
  if (active(current())) state.timer = setTimeout(pollRecord, 1500);
}
async function pollRecord() {
  const id = state.selected, epoch = state.epoch; if (!id) return;
  try {
    const previous = current()?.state, record = await request(`/service-workspaces/${encodeURIComponent(id)}`);
    if (epoch !== state.epoch) return;
    updateRecord(record);
    if (id === state.selected && previous === 'preparing' && record.state === 'ready') {await inspectFiles(); message('Preparation finished. Inspect the workspace files, then run the command.');}
  } catch (error) {if (epoch !== state.epoch) return; message(`Could not refresh status: ${error.message} Use Refresh to reconnect.`, true); return;}
  schedulePoll();
}
async function inspectFiles() {
  const id = state.selected, epoch = state.epoch, exported = normalizeSpec(await request(`/service-workspaces/${encodeURIComponent(id)}/export`));
  if (id !== state.selected || epoch !== state.epoch) return;
  showExport(exported);
}
function showExport(exported) {
  state.exported = exported; const select = $('#generated-file-select'); select.replaceChildren();
  $('#generated-file-select').parentElement.hidden = Boolean(exported.directory);
  $('#download-file').hidden = Boolean(exported.directory);
  for (const file of exported.files ?? []) select.add(new Option(file.path, file.path));
  $('#generated-files').hidden = false; renderPreview();
}
function fileBytes(file) {return Uint8Array.from(atob(file.content), char => char.charCodeAt(0));}
function selectedFile() {return state.exported?.files?.find(file => file.path === $('#generated-file-select').value);}
function renderPreview() {
  if (state.exported?.directory) {$('#file-preview').textContent = `Working directory: ${state.exported.directory}\n\nContext paths:\n${state.exported.paths.join('\n') || '(Use files in the working directory)'}\n\nThese are live local references. Inspect generated code in the working directory. Export saves paths only.`; return;}
  const file = selectedFile(); $('#download-file').disabled = !file;
  if (!file) {$('#file-preview').textContent = 'No files in this workspace.'; return;}
  try {
    const text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(fileBytes(file));
    if (text.includes('\0')) throw new Error('Binary');
    $('#file-preview').textContent = text.length > 100000 ? `${text.slice(0, 100000)}\n\n[Preview truncated; download the complete file.]` : text || '(Empty file)';
  } catch {$('#file-preview').textContent = `Binary file · ${sizeLabel(bytes(file))}\nDownload to inspect with an appropriate reader. Original bytes are preserved.`;}
}
function wire() {
  $('#open-runtime-settings').onclick = () => {$('#hosted-connection').open = true;};
  $('#model').oninput = renderCredits;
  wireDropZone();
  for (const selector of ['#local-directory', '#local-paths']) {$(selector).oninput = saveDraft; $(selector).ondragover = event => event.preventDefault(); $(selector).ondrop = pathDrop;}
  $('#hosted-connect-form').onsubmit = event => {event.preventDefault(); const origin = $('#hosted-origin').value, token = $('#hosted-credential').value; $('#hosted-credential').value = ''; action(() => connectHosted(origin, token));};
  $('#disconnect-hosted').onclick = () => action(disconnectHosted);
  $('#workspace-name').oninput = $('#workspace-instructions').oninput = saveDraft;
  $('#workspace-command').oninput = () => {const command = $('#workspace-command').value; state.command = command.trim() ? command.replace(/\r\n/g, '\n').split('\n') : null; saveDraft();};
  $('#add-files').onclick = () => $('#context-files').click(); $('#add-folder').onclick = () => $('#context-folder').click();
  for (const selector of ['#context-files', '#context-folder']) $(selector).onchange = event => action(async () => {try {await addFiles([...event.target.files]);} finally {event.target.value = '';}});
  $('#export-draft').onclick = () => action(() => {downloadSpec(normalizeSpec(specification()), 'xentropy-service-draft.json'); message(localIntake() ? 'Draft exported with local path references only.' : 'Draft exported with original file bytes.');});
  $('#import-draft').onclick = () => $('#draft-file').click();
  $('#draft-file').onchange = event => action(async () => {
    const file = event.target.files[0]; if (!file) return;
    try {if (file.size > 16 * 1024 * 1024) throw new Error('Draft exceeds the 16 MiB import limit.'); const spec = normalizeSpec(JSON.parse(await file.text())); if (localIntake() !== Boolean(spec.directory)) throw new Error('Choose a path-reference draft for local execution, or a files draft for remote execution.'); restoreDraft(spec); renderDraft(); saveDraft(); message('Draft imported. Create a workspace on your selected runtime when you are ready.');} finally {event.target.value = '';}
  });
  $('#workspace-form').onsubmit = event => {event.preventDefault(); action(async () => {
    const record = responseRecord(await request('/service-workspaces', 'POST', normalizeSpec(specification()))); state.selected = record.id; clearInspection(); updateRecord(record); message(state.remote && !state.remote.capabilities.serviceWorkspaces.prepareAvailable ? 'Workspace created. Hosted preparation is disabled here. Run the supplied code with its existing launch command, or prepare locally and explicitly select the resulting files for upload.' : 'Workspace created. Choose a model and prepare it with Codex.');
  });};
  $('#saved-workspaces').onchange = event => {state.selected = event.target.value; clearInspection(); renderRecords(); schedulePoll();};
  $('#refresh-workspaces').onclick = () => action(refreshRecords);
  $('#prepare-workspace').onclick = () => executeWorkspace('prepare');
  $('#run-workspace').onclick = () => executeWorkspace('run');
  $('#recover-request').onclick = () => executeWorkspace(state.attempt?.kind, true);
  $('#cancel-workspace').onclick = () => action(async () => {updateRecord(await request(`/service-workspaces/${encodeURIComponent(state.selected)}/cancel`, 'POST', {})); schedulePoll();});
  $('#inspect-files').onclick = () => action(inspectFiles); $('#generated-file-select').onchange = renderPreview;
  $('#export-workspace').onclick = () => {if (state.exported) downloadSpec(state.exported, 'xentropy-service-workspace.json');};
  $('#download-file').onclick = () => {const file = selectedFile(); if (file) download(file.path.split('/').at(-1), new Blob([fileBytes(file)], {type: 'application/octet-stream'}));};
}
async function initialize() {
  wire(); renderConnection();
  // Authentication is optional for local execution and never blocks draft editing.
  const auth = initializeHostedAuth();
  try {const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null'); if (saved) {const spec = normalizeSpec(saved); restoreDraft(spec); $('#draft-state').textContent = 'Draft restored on this device';}}
  catch {message('The saved browser draft could not be restored. Import an exported draft if you have one.', true);}
  renderDraft();
  if (location.hostname === '127.0.0.1') {
    try {
      const runtime = await request('/bootstrap'); if (typeof runtime.csrf !== 'string') throw new Error('No local runtime session.'); state.runtime = runtime;
      await refreshRecords();
      try {const models = await request('/models'); for (const model of models) $('#available-models').append(new Option(model.name ?? model.id, model.id));} catch { /* The model field also accepts an account-supported ID. */ }
      if (runtime.runtime?.provider === 'codex-cli') $('#model').value = runtime.runtime.model ?? 'codex-default';
      $('#runtime-state').textContent = 'Connected to local runtime';
    } catch (error) {state.runtime = null; message(`Local runtime unavailable: ${error.message}`, true);}
  }
  renderConnection(); renderRecords();
  await auth;
}
initialize().catch(error => message(error.message, true));
