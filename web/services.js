/* Service payloads remain files and native traffic. JSON is only the control-plane envelope. */
const $ = selector => document.querySelector(selector);
const storageKey = 'xentropy.service-draft.v1';
const state = {runtime: null, records: [], selected: null, files: [], command: null, exported: null, timer: null, busy: false};
const active = record => ['preparing', 'running'].includes(record?.state);
const current = () => state.records.find(record => record.id === state.selected);
const validPath = path => typeof path === 'string' && path.length > 0 && path.length <= 1024 && !/^[a-z]:/i.test(path) && !/[\\\x00-\x1f]/.test(path) && !path.split('/').some(part => !part || ['.', '..', '.git', '.codex'].includes(part.normalize('NFC').toLowerCase()));
const message = (text, error = false) => {$('#message').textContent = text; $('#message').classList.toggle('error', error); $('#message').hidden = !text;};
const bytes = file => Math.floor(file.content.length * 3 / 4) - (file.content.endsWith('==') ? 2 : file.content.endsWith('=') ? 1 : 0);
const sizeLabel = size => size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${(size / 1024).toFixed(1)} KiB` : `${(size / 1024 / 1024).toFixed(1)} MiB`;
function specification() { return {name: $('#workspace-name').value.trim(), instructions: $('#workspace-instructions').value, files: structuredClone(state.files), ...(state.command ? {command: [...state.command]} : {})}; }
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
async function addFiles(files) {
  const omitDirectories = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.aws', '.ssh', '.config', '.codex', '.cache']);
  const omitFiles = new Set(['.npmrc', '.netrc', '.pypirc', 'credentials', 'credentials.json', 'credentials.ini', 'secrets.json', 'secrets.yaml', 'secrets.yml', 'id_rsa', 'id_ed25519']);
  const suppliedCount = files.length;
  files = files.filter(file => {
    if (!file.webkitRelativePath) return true;
    const parts = file.webkitRelativePath.split('/').slice(1).map(part => part.toLowerCase()), name = parts.at(-1);
    return !parts.slice(0, -1).some(part => omitDirectories.has(part)) && !omitFiles.has(name) && name !== '.env' && !name.startsWith('.env.') && !/\.(pem|key|p12|pfx)$/.test(name);
  });
  const skipped = suppliedCount - files.length;
  if (state.files.length + files.length > 500) throw new Error('Choose up to 500 files. Select the files relevant to your service.');
  if (state.files.reduce((sum, file) => sum + bytes(file), 0) + files.reduce((sum, file) => sum + file.size, 0) > 8 * 1024 * 1024) throw new Error('Selected files exceed the 8 MiB limit.');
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
  if (skipped) message(`Added ${files.length} files. Skipped ${skipped} dependency, cache, or common credential files from the folder.`);
}
async function request(path, method = 'GET', body) {
  const response = await fetch(`/api${path}`, {method, credentials: 'same-origin', headers: {'content-type': 'application/json', 'x-xentropy-csrf': state.runtime?.csrf ?? ''}, ...(body === undefined ? {} : {body: JSON.stringify(body)})});
  let value; try {value = await response.json();} catch {throw new Error('Open this page from your running local Xentropy platform.');}
  if (!response.ok) throw new Error(typeof value.error === 'string' ? value.error : value.error?.message ?? `Request failed (${response.status}).`);
  return value;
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
  select.value = state.selected ?? ''; select.disabled = !state.runtime || !state.records.length || state.busy;
  $('#create-workspace').disabled = !state.runtime || state.busy;
  $('#refresh-workspaces').disabled = !state.runtime || state.busy;
  const record = current(); $('#workspace-empty').hidden = Boolean(record); $('#workspace-detail').hidden = !record;
  if (!record) return;
  $('#record-name').textContent = record.name; $('#record-instructions').textContent = record.instructions;
  $('#record-state').textContent = record.state; $('#record-state').dataset.state = record.state;
  $('#record-command').textContent = (record.command ?? ['sh', 'run.sh']).join(' ');
  $('#record-output').textContent = record.output || 'No output yet.';
  $('#record-error').textContent = record.error ?? ''; $('#record-error').hidden = !record.error;
  $('#prepare-workspace').disabled = state.busy || active(record);
  $('#run-workspace').disabled = state.busy || active(record);
  $('#cancel-workspace').disabled = state.busy || !active(record);
  $('#inspect-files').disabled = state.busy || active(record);
}
async function action(work) {
  if (state.busy) return;
  state.busy = true; message(''); renderRecords();
  try {await work();} catch (error) {message(error.message ?? 'Something went wrong.', true);}
  finally {state.busy = false; renderRecords();}
}
async function refreshRecords() {
  state.records = await request('/service-workspaces');
  if (!Array.isArray(state.records)) throw new Error('The local runtime returned an invalid workspace list.');
  if (!state.records.some(record => record.id === state.selected)) state.selected = state.records[0]?.id ?? null;
  renderRecords(); schedulePoll();
}
function clearInspection() {state.exported = null; $('#generated-files').hidden = true;}
function schedulePoll() {
  clearTimeout(state.timer);
  if (active(current())) state.timer = setTimeout(pollRecord, 1500);
}
async function pollRecord() {
  const id = state.selected; if (!id) return;
  try {
    const previous = current()?.state, record = await request(`/service-workspaces/${encodeURIComponent(id)}`);
    updateRecord(record);
    if (id === state.selected && previous === 'preparing' && record.state === 'ready') {await inspectFiles(); message('Preparation finished. Inspect the workspace files, then run the command.');}
  } catch (error) {message(`Could not refresh status: ${error.message} Use Refresh to reconnect.`, true); return;}
  schedulePoll();
}
async function inspectFiles() {
  const id = state.selected, exported = normalizeSpec(await request(`/service-workspaces/${encodeURIComponent(id)}/export`));
  if (id !== state.selected) return;
  state.exported = exported; const select = $('#generated-file-select'); select.replaceChildren();
  for (const file of exported.files) select.add(new Option(file.path, file.path));
  $('#generated-files').hidden = false; renderPreview();
}
function fileBytes(file) {return Uint8Array.from(atob(file.content), char => char.charCodeAt(0));}
function selectedFile() {return state.exported?.files.find(file => file.path === $('#generated-file-select').value);}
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
  $('#workspace-name').oninput = $('#workspace-instructions').oninput = saveDraft;
  $('#workspace-command').oninput = () => {const command = $('#workspace-command').value; state.command = command.trim() ? command.replace(/\r\n/g, '\n').split('\n') : null; saveDraft();};
  $('#add-files').onclick = () => $('#context-files').click(); $('#add-folder').onclick = () => $('#context-folder').click();
  for (const selector of ['#context-files', '#context-folder']) $(selector).onchange = event => action(async () => {try {await addFiles([...event.target.files]);} finally {event.target.value = '';}});
  $('#export-draft').onclick = () => action(() => {downloadSpec(normalizeSpec(specification()), 'xentropy-service-draft.json'); message('Draft exported with original file bytes.');});
  $('#import-draft').onclick = () => $('#draft-file').click();
  $('#draft-file').onchange = event => action(async () => {
    const file = event.target.files[0]; if (!file) return;
    try {if (file.size > 16 * 1024 * 1024) throw new Error('Draft exceeds the 16 MiB import limit.'); const spec = normalizeSpec(JSON.parse(await file.text())); $('#workspace-name').value = spec.name; $('#workspace-instructions').value = spec.instructions; state.files = spec.files; state.command = spec.command ?? null; $('#workspace-command').value = state.command?.join('\n') ?? ''; renderDraft(); saveDraft(); message('Draft imported. Create a local workspace when you are ready.');} finally {event.target.value = '';}
  });
  $('#workspace-form').onsubmit = event => {event.preventDefault(); action(async () => {
    const record = await request('/service-workspaces', 'POST', normalizeSpec(specification())); state.selected = record.id; clearInspection(); updateRecord(record); message('Workspace created. Choose a model and prepare it with Codex.');
  });};
  $('#saved-workspaces').onchange = event => {state.selected = event.target.value; clearInspection(); renderRecords(); schedulePoll();};
  $('#refresh-workspaces').onclick = () => action(refreshRecords);
  $('#prepare-workspace').onclick = () => action(async () => {
    const model = $('#model').value.trim(); clearInspection();
    updateRecord(await request(`/service-workspaces/${encodeURIComponent(state.selected)}/prepare`, 'POST', model ? {model} : {})); schedulePoll();
  });
  $('#run-workspace').onclick = () => action(async () => {updateRecord(await request(`/service-workspaces/${encodeURIComponent(state.selected)}/run`, 'POST', {})); schedulePoll();});
  $('#cancel-workspace').onclick = () => action(async () => {updateRecord(await request(`/service-workspaces/${encodeURIComponent(state.selected)}/cancel`, 'POST', {})); schedulePoll();});
  $('#inspect-files').onclick = () => action(inspectFiles); $('#generated-file-select').onchange = renderPreview;
  $('#export-workspace').onclick = () => {if (state.exported) downloadSpec(state.exported, 'xentropy-service-workspace.json');};
  $('#download-file').onclick = () => {const file = selectedFile(); if (file) download(file.path.split('/').at(-1), new Blob([fileBytes(file)], {type: 'application/octet-stream'}));};
}
async function initialize() {
  wire();
  try {const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null'); if (saved) {const spec = normalizeSpec(saved); $('#workspace-name').value = spec.name; $('#workspace-instructions').value = spec.instructions; state.files = spec.files; state.command = spec.command ?? null; $('#workspace-command').value = state.command?.join('\n') ?? ''; $('#draft-state').textContent = 'Draft restored on this device';}}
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
  if (!state.runtime) {$('#runtime-state').textContent = 'Browser draft · local execution'; $('#runtime-help').hidden = false;}
  renderRecords();
}
initialize().catch(error => message(error.message, true));
