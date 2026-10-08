/* Service payloads remain files and native traffic. JSON is only the control-plane envelope. */
const $ = selector => document.querySelector(selector);
const storageKey = 'xentropy.service-draft.v2';
const state = {serviceOrigin: null, connecting: false, pendingRemote: null, actionId: 0, draftRevision: 0, autoSession: null, connectionError: null, sessionExpired: false, requestedAuth: null, records: [], selected: null, files: [], command: null, inspectedFiles: null, timer: null, busy: false, remote: null, epoch: 0, operation: null, attempt: null, clerk: null, authConfigured: false, authKey: null, authIssuer: null, authError: null, mountedUser: null};
const active = record => ['preparing', 'running'].includes(record?.state);
const current = () => state.records.find(record => record.id === state.selected);
const validPath = path => typeof path === 'string' && path.length > 0 && path.length <= 1024 && !/^[a-z]:/i.test(path) && !/[\\\x00-\x1f]/.test(path) && !path.split('/').some(part => !part || ['.', '..', '.git', '.codex'].includes(part.normalize('NFC').toLowerCase()));
const message = (text, error = false) => {$('#message').textContent = text; $('#message').classList.toggle('error', error); $('#message').hidden = !text;};
const bytes = file => Math.floor(file.content.length * 3 / 4) - (file.content.endsWith('==') ? 2 : file.content.endsWith('=') ? 1 : 0);
const sizeLabel = size => size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1024 / 1024).toFixed(1)} MiB`;
function specification() {
  const common = {name: $('#workspace-name').value.trim(), instructions: $('#workspace-instructions').value, ...(state.command ? {command: [...state.command]} : {})};
  return {...common, files: structuredClone(state.files)};
}
function restoreDraft(spec) {
  $('#workspace-name').value = spec.name; $('#workspace-instructions').value = spec.instructions;
  state.files = spec.files;
  state.command = spec.command ?? null; $('#workspace-command').value = state.command?.join('\n') ?? '';
}
function saveDraft() {
  state.draftRevision++;
  try {localStorage.setItem(storageKey, JSON.stringify(specification())); $('#draft-state').textContent = 'Draft saved on this device';}
  catch {$('#draft-state').textContent = 'Draft could not be saved on this device';}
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
  if (value?.directory !== undefined || value?.paths !== undefined) throw new Error('Workspaces use uploaded files. Local path references are not supported.');
  if (!value || typeof value.name !== 'string' || typeof value.instructions !== 'string' || !Array.isArray(value.files)) throw new Error('Provide a workspace name, instructions, and files.');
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
  // Protect the current draft before reading bytes, while an example may be loading.
  state.draftRevision++;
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
      // Folder traversal can await many batches before addFiles starts.
      state.draftRevision++;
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
function resetHostedSession(reason = null, expired = false) {
  if (state.remote?.authentication !== 'clerk' && state.pendingRemote?.authentication !== 'clerk') return;
  state.remote?.controller?.abort(); state.pendingRemote?.controller?.abort();
  state.pendingRemote = null; state.connecting = false; state.actionId++;
  state.connectionError = reason; state.sessionExpired = expired;
  resetConnectionRecords(); state.remote = null; state.busy = false; $('#available-models').replaceChildren();
  $('#model').value = '';
  renderConnection(); renderRecords();
}
function renderHostedAccount() {
  const signedIn = Boolean(state.clerk?.session && state.clerk?.user), ready = Boolean(state.clerk && !state.authError);
  $('#hosted-account').hidden = !state.authConfigured || (signedIn && !state.sessionExpired) || Boolean(state.authError);
  $('#hosted-sign-up').hidden = state.sessionExpired;
  $('#hosted-sign-in').textContent = state.sessionExpired ? 'Sign in again' : 'Sign in';
  $('#hosted-sign-in').classList.toggle('primary', state.sessionExpired);
  $('#hosted-sign-in').disabled = $('#hosted-sign-up').disabled = !ready;
  $('#reload-sign-in').hidden = !state.authError;
  $('#hosted-user-button').hidden = !signedIn;
  $('#account-identity').hidden = !signedIn;
  const user = state.clerk?.user;
  $('#account-identity').textContent = signedIn ? user.primaryEmailAddress?.emailAddress || user.fullName || user.username || 'Your account' : '';
  $('#account-title').textContent = !state.authConfigured ? state.serviceOrigin ? 'Operator workspace' : 'Account access unavailable' : state.authError ? 'Account sign-in unavailable' : state.sessionExpired ? 'Sign in again to continue' : signedIn ? 'Welcome back' : 'Build with Xentropy';
  $('#hosted-auth-status').textContent = !state.authConfigured ? state.serviceOrigin ? 'This deployment uses operator access. Your draft stays on this device until you create a workspace.' : 'Account sign-in is not configured for this deployment. You can still explore examples and edit a draft.' : state.authError ?? (state.sessionExpired ? 'Your account session has expired. Sign in again; your draft is still here.' : signedIn ? 'Signed in. Your workspaces are private to this account.' : ready ? 'Create an account to save workspaces and run your tests. Already have an account? Sign in.' : 'Loading secure account sign-in…');
  $('#hosted-credential-label').hidden = state.authConfigured;
  $('#hosted-credential').required = !state.authConfigured;
  $('#hosted-credential').disabled = state.authConfigured;
}
function consumeAuthIntent() {
  const url = new URL(location.href), intent = url.searchParams.get('auth');
  if (!['sign-in', 'sign-up'].includes(intent)) return;
  state.requestedAuth = intent;
  url.searchParams.delete('auth'); history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
}
function openAuth(intent) {
  if (!state.clerk || state.authError || (state.clerk.session && state.clerk.user && !state.sessionExpired)) return;
  const failed = () => {state.authError = 'Account sign-in could not open. Reload sign-in to try again. Your draft is still here.'; renderConnection();};
  try {Promise.resolve(intent === 'sign-up' ? state.clerk.openSignUp() : state.clerk.openSignIn()).catch(failed);} catch {failed();}
}
function openRequestedAuth() {
  const intent = state.requestedAuth; state.requestedAuth = null;
  if (intent) openAuth(intent);
}
function loadClerkScript(src, key) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script'); script.src = src; script.crossOrigin = 'anonymous'; script.async = true;
    if (key) script.setAttribute('data-clerk-publishable-key', key);
    const timer = setTimeout(() => reject(new Error('Account sign-in could not load. Reload to try again. Your draft remains on this device.')), 20000);
    script.onload = () => {clearTimeout(timer); resolve();};
    script.onerror = () => {clearTimeout(timer); reject(new Error('Account sign-in could not load. Reload to try again. Your draft remains on this device.'));};
    document.head.append(script);
  });
}
async function initializeHostedAuth() {
  const key = $('meta[name="xentropy-clerk-publishable-key"]')?.content?.trim();
  const origin = $('meta[name="xentropy-service-origin"]')?.content?.trim();
  if (origin) {try {state.serviceOrigin = remoteOrigin(origin);} catch {message('The configured platform endpoint is invalid. Execution is unavailable.', true);}}
  renderConnection();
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
    let accountTimer;
    try {await Promise.race([window.Clerk.load({ui: {ClerkUI: window.__internal_ClerkUICtor}, signInFallbackRedirectUrl: location.href, signUpFallbackRedirectUrl: location.href}), new Promise((_, reject) => {accountTimer = setTimeout(() => reject(new Error('Account sign-in could not load. Reload sign-in to try again. Your draft is still here.')), 20000);})]);}
    finally {clearTimeout(accountTimer);}
    state.clerk = window.Clerk;
    state.clerk.addListener(() => {
      if ((state.remote?.authentication === 'clerk' && !sameClerkSession(state.remote)) || (state.pendingRemote?.authentication === 'clerk' && !sameClerkSession(state.pendingRemote))) resetHostedSession();
      const mounted = state.clerk.session && state.clerk.user ? `${state.clerk.user.id}:${state.clerk.session.id}` : null;
      if (mounted !== state.mountedUser) {
        message(mounted ? '' : 'Signed out. Your draft is still on this device.');
        state.sessionExpired = false; state.connectionError = null; state.autoSession = null;
        if (state.mountedUser) state.clerk.unmountUserButton($('#hosted-user-button'));
        state.mountedUser = mounted;
        if (mounted) state.clerk.mountUserButton($('#hosted-user-button'));
      }
      renderConnection();
      autoConnectHosted();
    });
    renderConnection();
    autoConnectHosted();
    openRequestedAuth();
  } catch (error) {state.authError = error.message; renderConnection();}
}
function autoConnectHosted() {
  const session = state.clerk?.session && state.clerk?.user ? `${state.clerk.user.id}:${state.clerk.session.id}` : null;
  if (!session || state.sessionExpired || state.authError || !state.serviceOrigin || state.remote || state.connecting || state.busy || state.autoSession === session) return;
  state.autoSession = session;
  action(() => connectHosted()).finally(() => {
    const currentSession = state.clerk?.session && state.clerk?.user ? `${state.clerk.user.id}:${state.clerk.session.id}` : null;
    if (currentSession !== session) autoConnectHosted();
  });
}
function remoteOrigin(value) {
  let parsed; try {parsed = new URL(value.trim());} catch {throw new Error('The configured platform endpoint is invalid.');}
  const loopback = parsed.hostname === '[::1]' || /^127\./.test(parsed.hostname) || /^(?:.*\.)?localhost\.?$/.test(parsed.hostname);
  if ((parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') throw new Error('Use an HTTPS origin without a path, credentials, query, or fragment. HTTP is allowed only on loopback.');
  return parsed.origin;
}
function remotePath(path) {
  if (path === '/capabilities') return '/v1/capabilities';
  if (path === '/subscription') return '/v1/subscription';
  if (!/^\/service-workspaces(?:\/[a-zA-Z0-9_-]+(?:\/(?:prepare|run|cancel|files))?)?$/.test(path)) throw new Error('Unsupported hosted workspace operation.');
  return path.replace('/service-workspaces', '/v1/workspaces');
}
async function apiRequest(path, method = 'GET', body, options = {}, remote = state.remote) {
  if (!remote) throw new Error('Sign in or connect to the configured platform before continuing.');
  const epoch = state.epoch;
  const assertCurrent = () => {
    if (remote?.authentication === 'clerk' && (epoch !== state.epoch || !sameClerkSession(remote))) throw new Error('Your account session changed. Reconnect before using hosted execution.');
  };
  assertCurrent();
  let token = remote?.token;
  if (remote?.authentication === 'clerk') {
    try {token = await state.clerk.session.getToken();}
    catch {assertCurrent(); throw new Error('Your account connection could not be refreshed. Retry the request.');}
  }
  assertCurrent();
  if (remote?.authentication === 'clerk' && !token) {resetHostedSession(null, true); throw new Error('Your account session has expired. Sign in again to continue.');}
  const url = new URL(remotePath(path), remote.origin).href;
  const signals = [options.signal, remote?.controller?.signal].filter(Boolean);
  const signal = signals.length ? AbortSignal.any(signals) : undefined;
  let response;
  try {
    response = await fetch(url, {method, credentials: 'omit', redirect: 'error',
      headers: {'content-type': 'application/json', authorization: `Bearer ${token}`, ...(options.idempotencyKey ? {'idempotency-key': options.idempotencyKey} : {})},
      ...(body === undefined ? {} : {body: JSON.stringify(body)}), ...(signal ? {signal} : {})});
  } catch {throw new Error('Could not reach the platform. Try again when it is available.');}
  assertCurrent();
  let value; try {value = await response.json();} catch {throw new Error('The platform returned an unreadable response.');}
  assertCurrent();
  if (!response.ok) {
    if (remote?.authentication === 'clerk' && response.status === 401) resetHostedSession('The platform could not verify your account. Retry connection.');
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
  if (!record || typeof record.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(record.id) || typeof record.name !== 'string' || typeof record.output !== 'string' || !['draft', 'preparing', 'ready', 'running', 'passed', 'failed', 'cancelled'].includes(record.state)) throw new Error('The platform returned an invalid workspace record.');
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
    throw new Error('The platform returned an invalid subscription balance.');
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
  const hosted = Boolean(state.remote), configured = Boolean(state.serviceOrigin), signedIn = Boolean(state.clerk?.session && state.clerk?.user);
  const operator = configured && !state.authConfigured;
  $('#hosted-connection').hidden = !operator;
  $('#hosted-connect-form').hidden = hosted || !operator;
  $('#hosted-connected').hidden = !hosted;
  $('#credits-help').hidden = hosted;
  $('#connection-summary').textContent = hosted ? 'Operator access connected' : 'Operator access';
  $('#connect-hosted').textContent = state.connecting ? 'Connecting…' : 'Connect';
  $('#connect-hosted').disabled = !operator || state.busy || state.connecting || Boolean(state.operation);
  $('#disconnect-hosted').hidden = !operator || !hosted;
  $('#disconnect-hosted').disabled = state.busy || Boolean(state.operation);
  renderHostedAccount();
  $('#runtime-help').hidden = hosted || (configured && !state.connecting && !state.connectionError);
  $('#runtime-help strong').textContent = !configured ? 'Platform execution is unavailable.' : state.connecting ? 'Connecting to your workspaces…' : 'The platform connection failed.';
  $('#runtime-help p').textContent = !configured ? 'This deployment does not have a platform endpoint configured. You can edit a draft, but creating, preparing, and running workspaces is unavailable.' : state.connecting ? 'Your account is ready. Loading your workspaces and credits.' : `${state.connectionError} Your draft is still on this device.`;
  $('#retry-connection').hidden = !state.authConfigured || Boolean(state.authError) || !signedIn || state.sessionExpired || !configured || !state.connectionError || state.connecting;
  $('#retry-connection').disabled = state.busy || state.connecting || Boolean(state.operation);
  $('#execution-title').textContent = 'Platform execution';
  $('#runtime-state').textContent = hosted ? 'Connected to Xentropy' : !configured ? 'Platform unavailable' : state.connecting ? 'Connecting to Xentropy…' : state.sessionExpired ? 'Session expired' : state.connectionError ? 'Platform connection failed' : signedIn ? 'Waiting for platform connection' : state.authError ? 'Account sign-in unavailable' : state.authConfigured ? 'Sign in to continue' : 'Operator access required';
  $('#workspace-empty p').textContent = hosted && !state.remote.capabilities.serviceWorkspaces.prepareAvailable ? 'Create a workspace from runnable files and run its command on the platform. Preparation is currently unavailable.' : 'Create or select a workspace to prepare its files and run your tests on the platform.';
  const seconds = state.remote?.capabilities.serviceWorkspaces.seconds ?? 240;
  $('#hosted-limits').textContent = `Runs last up to ${seconds} seconds. Run your service and test client together; there is no persistent public endpoint. Recover a disconnected request without starting another run.`;
  $('#account-help').textContent = hosted && !state.remote.capabilities.serviceWorkspaces.prepareAvailable ? 'Platform preparation is unavailable. You can run uploaded code using its existing launch command.' : 'Choose an available model to prepare your workspace on the platform.';
  $('#execution-scope').textContent = 'Prepare and Run use workspace files on the platform. Each operation uses a fresh sandbox and consumes the displayed credits when admitted.';
  $('#run-explanation').textContent = `Keep the service and test client in the same run, with the server stopped when tests finish. Runs have a ${seconds}-second limit and do not expose a persistent public service.`;
  renderCredits();
}
async function connectHosted(token = '') {
  if (!state.serviceOrigin) throw new Error('Platform execution is unavailable: no endpoint is configured.');
  if (state.connecting) return;
  const remote = {origin: state.serviceOrigin, capabilities: null, controller: new AbortController()};
  state.pendingRemote = remote; state.connecting = true; state.connectionError = null; renderConnection();
  try {
    const epoch = state.epoch;
    if (state.authConfigured) {
      if (!state.clerk?.session || !state.clerk?.user) throw new Error('Sign in before connecting to hosted execution.');
      remote.authentication = 'clerk'; remote.userId = state.clerk.user.id; remote.sessionId = state.clerk.session.id;
      state.autoSession = `${remote.userId}:${remote.sessionId}`;
      const response = await fetch(new URL('/v1/capabilities', remote.origin).href, {credentials: 'omit', redirect: 'error', signal: AbortSignal.any([remote.controller.signal, AbortSignal.timeout(15000)])});
      const discovery = await response.json();
      if (!response.ok || discovery.authentication?.mode !== 'clerk' || discovery.authentication.publishableKey !== state.authKey || discovery.authentication.issuer !== state.authIssuer) throw new Error('The configured platform does not use this page’s Clerk account. Contact the platform operator.');
      if (epoch !== state.epoch || !sameClerkSession(remote)) throw new Error('Your account session changed. Reconnect before using hosted execution.');
    } else {
      remote.token = token.trim();
      if (!/^xent_s_[A-Za-z0-9_-]+$/.test(remote.token)) throw new Error('Enter the operator-issued service credential beginning xent_s_.');
    }
    const [capabilities, subscription] = await Promise.all([
      apiRequest('/capabilities', 'GET', undefined, {signal: AbortSignal.timeout(15000)}, remote),
      apiRequest('/subscription', 'GET', undefined, {signal: AbortSignal.timeout(15000)}, remote).then(subscriptionBalance),
    ]);
    if (!capabilities.serviceWorkspaces?.available) throw new Error('This platform does not currently offer service workspaces.');
    const records = await apiRequest('/service-workspaces', 'GET', undefined, {signal: AbortSignal.timeout(15000)}, remote);
    if (!Array.isArray(records)) throw new Error('The platform returned an invalid workspace list.');
    records.forEach(responseRecord);
    if (epoch !== state.epoch || (remote.authentication === 'clerk' && !sameClerkSession(remote))) throw new Error('The connection changed. Reconnect to continue.');
    remote.capabilities = capabilities; remote.subscription = subscription; resetConnectionRecords(); state.remote = remote; state.records = records; state.selected = records[0]?.id ?? null;
    setHostedModels(capabilities, false); if (!state.authConfigured) $('#hosted-connection').open = true;
    renderConnection(); renderRecords(); schedulePoll();
    message('Connected to Xentropy. Create a workspace when your instructions and files are ready.');
  } catch (error) {if (state.pendingRemote === remote) state.connectionError = error.message || 'Could not reach the platform. Try again.'; throw error;}
  finally {if (state.pendingRemote === remote) {state.pendingRemote = null; state.connecting = false; renderConnection();}}
}
async function disconnectHosted() {
  const uncertain = Boolean(state.attempt?.ambiguous);
  state.remote?.controller?.abort();
  resetConnectionRecords(); state.remote = null; $('#hosted-credential').value = ''; $('#available-models').replaceChildren();
  $('#model').value = '';
  renderConnection(); renderRecords(); message(uncertain ? 'Platform disconnected. The last operation may continue on the platform; reconnect to check its status. Your draft remains on this device.' : 'Platform disconnected. Your draft remains on this device.');
}
function acceptExecution(value) {
  const record = responseRecord(value);
  if (state.remote) state.remote.lastCharge = creditRate(value?.charge) ? {...value.charge, replayed: value.replayed === true} : null;
  updateRecord(record);
  if (value?.callId) {
    const cleanup = typeof value.hosting?.cleanup === 'string' ? ` · Sandbox cleanup: ${value.hosting.cleanup}` : '';
    $('#record-hosting').textContent = `Call ${value.callId}${value.replayed ? ' · Replayed result' : ''}${cleanup}`; $('#record-hosting').hidden = false;
  }
  if (value?.spec) {try {showFiles(normalizeSpec(value.spec).files);} catch (error) {message(`Execution returned; workspace files could not be displayed: ${error.message}`, true);}}
  return record;
}
async function executeWorkspace(kind, recover = false) {
  if (!state.remote) {message('Connect to the platform before running a workspace.', true); return;}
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
  const connected = Boolean(state.remote);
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
  const actionId = ++state.actionId;
  state.busy = true; message(''); renderRecords();
  try {await work();} catch (error) {if (state.actionId === actionId) message(error.message ?? 'Something went wrong.', true);}
  finally {if (state.actionId === actionId) {state.busy = false; renderRecords(); autoConnectHosted();}}
}
async function refreshRecords() {
  const epoch = state.epoch, records = await request('/service-workspaces');
  if (epoch !== state.epoch) return;
  state.records = records;
  if (!Array.isArray(state.records)) throw new Error('The platform returned an invalid workspace list.');
  if (!state.records.some(record => record.id === state.selected)) state.selected = state.records[0]?.id ?? null;
  if (state.remote) await refreshHostedTerms();
  renderRecords(); schedulePoll();
}
function clearInspection() {state.inspectedFiles = null; $('#generated-files').hidden = true; $('#record-hosting').hidden = true;}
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
  const id = state.selected, epoch = state.epoch;
  const result = await request(`/service-workspaces/${encodeURIComponent(id)}/files`);
  const files = normalizeSpec({name: '', instructions: '', files: result?.files}).files;
  if (id !== state.selected || epoch !== state.epoch) return;
  showFiles(files);
}
function showFiles(files) {
  state.inspectedFiles = files; const select = $('#generated-file-select'); select.replaceChildren();
  for (const file of files) select.add(new Option(file.path, file.path));
  $('#generated-files').hidden = false; renderPreview();
}
function fileBytes(file) {return Uint8Array.from(atob(file.content), char => char.charCodeAt(0));}
function selectedFile() {return state.inspectedFiles?.find(file => file.path === $('#generated-file-select').value);}
function renderPreview() {
  const file = selectedFile(); $('#download-file').disabled = !file;
  if (!file) {$('#file-preview').textContent = 'No files in this workspace.'; return;}
  try {
    const text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(fileBytes(file));
    if (text.includes('\0')) throw new Error('Binary');
    $('#file-preview').textContent = text.length > 100000 ? `${text.slice(0, 100000)}\n\n[Preview truncated; download the complete file.]` : text || '(Empty file)';
  } catch {$('#file-preview').textContent = `Binary file · ${sizeLabel(bytes(file))}\nDownload to inspect with an appropriate reader. Original bytes are preserved.`;}
}
function wire() {
  $('#hosted-sign-in').onclick = () => openAuth('sign-in');
  $('#hosted-sign-up').onclick = () => openAuth('sign-up');
  $('#reload-sign-in').onclick = () => {saveDraft(); location.reload();};
  $('#retry-connection').onclick = () => action(() => connectHosted());
  $('#model').oninput = renderCredits;
  wireDropZone();
  $('#hosted-connect-form').onsubmit = event => {event.preventDefault(); const token = $('#hosted-credential').value; $('#hosted-credential').value = ''; action(() => connectHosted(token));};
  $('#disconnect-hosted').onclick = () => action(disconnectHosted);
  $('#workspace-name').oninput = $('#workspace-instructions').oninput = saveDraft;
  $('#workspace-command').oninput = () => {const command = $('#workspace-command').value; state.command = command.trim() ? command.replace(/\r\n/g, '\n').split('\n') : null; saveDraft();};
  $('#add-files').onclick = () => $('#context-files').click(); $('#add-folder').onclick = () => $('#context-folder').click();
  for (const selector of ['#context-files', '#context-folder']) $(selector).onchange = event => action(async () => {try {await addFiles([...event.target.files]);} finally {event.target.value = '';}});
  $('#workspace-form').onsubmit = event => {event.preventDefault(); action(async () => {
    const record = responseRecord(await request('/service-workspaces', 'POST', normalizeSpec(specification()))); state.selected = record.id; clearInspection(); updateRecord(record); message(state.remote && !state.remote.capabilities.serviceWorkspaces.prepareAvailable ? 'Workspace created. Preparation is unavailable. Run the uploaded code with its existing launch command.' : 'Workspace created. Choose a model and prepare it on the platform.');
  });};
  $('#saved-workspaces').onchange = event => {state.selected = event.target.value; clearInspection(); renderRecords(); schedulePoll();};
  $('#refresh-workspaces').onclick = () => action(refreshRecords);
  $('#prepare-workspace').onclick = () => executeWorkspace('prepare');
  $('#run-workspace').onclick = () => executeWorkspace('run');
  $('#recover-request').onclick = () => executeWorkspace(state.attempt?.kind, true);
  $('#cancel-workspace').onclick = () => action(async () => {updateRecord(await request(`/service-workspaces/${encodeURIComponent(state.selected)}/cancel`, 'POST', {})); schedulePoll();});
  $('#inspect-files').onclick = () => action(inspectFiles); $('#generated-file-select').onchange = renderPreview;
  $('#download-file').onclick = () => {const file = selectedFile(); if (file) download(file.path.split('/').at(-1), new Blob([fileBytes(file)], {type: 'application/octet-stream'}));};
}
async function loadExample() {
  const url = new URL(location.href), id = url.searchParams.get('example');
  if (!id) return;
  if (!['astronomy-checkout', 'order-fulfillment'].includes(id)) {message('This example is not available. Choose an example from the demo page.', true); return;}
  // Consume the launch request so a reload restores subsequent draft edits.
  url.searchParams.delete('example'); history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  const revision = state.draftRevision;
  try {
    const response = await fetch(`/resources/demos/${id}.workspace.json`, {credentials: 'same-origin', redirect: 'error'});
    if (!response.ok) throw new Error('The example could not be loaded. Open it again from the demo page to retry.');
    const text = await response.text();
    if (new TextEncoder().encode(text).length > 16 * 1024 * 1024) throw new Error('The example exceeds the workspace size limit.');
    const spec = normalizeSpec(JSON.parse(text));
    if (state.draftRevision !== revision) {message('Your draft changed while the example loaded, so your edits were kept. Open the example again from the demo page when ready.'); return;}
    restoreDraft(spec); renderDraft(); saveDraft();
    message('Example loaded as a draft. Review it and create a workspace when ready. Nothing has run and no credits have been spent.');
  } catch (error) {message(error.message ?? 'The example could not be loaded.', true);}
}
async function initialize() {
  wire(); consumeAuthIntent(); renderConnection();
  try {const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null'); if (saved) {const spec = normalizeSpec(saved); restoreDraft(spec); $('#draft-state').textContent = 'Draft restored on this device';}}
  catch {message('The saved browser draft could not be restored. Add your instructions and files to begin again.', true);}
  renderDraft();
  const auth = initializeHostedAuth();
  await loadExample();
  renderConnection(); renderRecords();
  await auth;
}
initialize().catch(error => message(error.message, true));
