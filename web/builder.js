/* The editor and agents share the same portable component/workflow contract. */
const $ = selector => document.querySelector(selector);
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pretty = value => JSON.stringify(value, null, 2);
const clone = value => structuredClone(value);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const idPattern = /^[a-z][a-z0-9-]{0,63}$/;
const storageKey = 'xentropy.builder.workspace.v1';
const state = {
  components: [], workflow: {name: 'Untitled workflow', steps: []}, selected: null,
  inspectorTab: 'step', runtime: null, models: [], model: '', templates: null,
  dirty: false, busy: false, run: null, polling: null, dragged: null, draft: null,
  caseEditor: null, suite: null, suitePolling: null, pendingCaseIds: null, editor: null, filter: '', inspectorDraft: null, toastTimer: null, storageAvailable: true,
  hosted: {available: false}, hostedSession: null, hostedModels: [], hostedModel: '', execution: 'local', hostedActive: false, hostedController: null
};
let lastFocusedDialog = null;
document.addEventListener('focusin', event => {const dialog = event.target.closest('dialog[open]'); if (dialog) lastFocusedDialog = dialog;});

// All network execution is isolated here so another authorized runtime can implement
// the same transport without changing the flow editor or its exported format.
const transport = {
  async request(path, {method = 'GET', body} = {}) {
    const response = await fetch(`/api${path}`, {
      method, credentials: 'same-origin', headers: {'content-type': 'application/json', 'x-xentropy-csrf': state.runtime?.csrf ?? ''},
      ...(body === undefined ? {} : {body: JSON.stringify(body)})
    });
    let data;
    try { data = await response.json(); } catch { throw new Error('The local runtime did not return JSON. Open the builder from your running Xentropy workspace.'); }
    if (!response.ok) throw new Error(typeof data.error === 'string' ? data.error : data.error?.message ?? `Runtime request failed (${response.status}).`);
    return data;
  },
  importWorkspace: bundle => transport.request('/workspaces/import', {method: 'POST', body: bundle}),
  startRun: (workflow, model) => transport.request('/runs', {method: 'POST', body: {workflow, ...(model ? {model} : {})}}),
  getRun: id => transport.request(`/runs/${encodeURIComponent(id)}`),
  cancelRun: () => transport.request('/runs/cancel', {method: 'POST', body: {}})
};

const hostedSessionKey = 'xentropy.builder.hosted-session.v1';
async function hostedRequest(route, {method = 'GET', body, invite, signal} = {}) {
  const response = await fetch(`/api/hosted?route=${encodeURIComponent(route)}`, {
    method, credentials: 'omit', signal,
    headers: {'content-type': 'application/json', ...(state.hostedSession?.token ? {authorization: `Bearer ${state.hostedSession.token}`} : {}), ...(invite ? {'x-xentropy-invite': invite} : {})},
    ...(body === undefined ? {} : {body: JSON.stringify(body)})
  });
  let data;
  try { data = await response.json(); } catch { throw new Error('The hosted runtime did not return a valid response.'); }
  if (!response.ok) {
    const error = new Error(typeof data.error === 'string' ? data.error : data.error?.message ?? `Hosted request failed (${response.status}).`);
    error.status = response.status;
    if (response.status === 401 && route !== 'register') clearHostedSession();
    throw error;
  }
  return data;
}
function clearHostedSession() {
  state.hostedSession = null; state.hostedModels = [];
  try { sessionStorage.removeItem(hostedSessionKey); } catch { /* No persistent credentials when browser storage is unavailable. */ }
}
async function loadHostedModels() {
  const result = await hostedRequest('models');
  state.hostedModels = Array.isArray(result.models) ? result.models.filter(model => typeof model.id === 'string').map(model => ({id: model.id, name: model.name ?? model.id})) : [];
}

const component = id => state.components.find(pkg => pkg.definition.id === id);
const metadata = id => state.templates?.catalog?.find(item => item.id === id);
const currentStep = () => state.workflow.steps.find(step => step.id === state.selected);
const modeLabel = mode => ({simulate: 'Codex', real: 'Real service', auto: 'Real → Codex'}[mode] ?? mode);
const isCli = () => state.runtime?.runtime?.provider === 'codex-cli';
const ready = () => isCli() || Boolean(state.runtime?.auth?.accounts?.find(account => account.id === state.runtime.auth.active && account.connected && account.planAuthorized));
function bundle() {
  return {format: 'xentropy-workspace', version: 1,
    components: state.components.map(pkg => ({definition: clone(pkg.definition), documents: clone(pkg.documents)})),
    workflow: clone(state.workflow)};
}
function toast(message, error = false) {
  const el = $('#toast'); const modal = document.activeElement?.closest('dialog[open]') ?? (lastFocusedDialog?.open ? lastFocusedDialog : [...document.querySelectorAll('dialog[open]')].at(-1)); (modal ?? document.body).append(el); el.textContent = message; el.classList.toggle('error', error); el.hidden = false;
  clearTimeout(state.toastTimer); state.toastTimer = setTimeout(() => { el.hidden = true; }, error ? 8500 : 4500);
}
async function action(work) { try { await work(); } catch (error) { toast(error.message ?? 'Something went wrong.', true); } }
function saveDraft() {
  state.dirty = true;
  try {
    localStorage.setItem(storageKey, JSON.stringify({workspace: bundle(), model: state.model, inspectorDraft: state.inspectorDraft, savedAt: new Date().toISOString()}));
    state.storageAvailable = true; $('#save-state').textContent = 'Draft saved on this device';
  } catch {
    state.storageAvailable = false; $('#save-state').textContent = 'Export to keep this draft';
  }
}
function download(name, data) {
  const url = URL.createObjectURL(new Blob([pretty(data)], {type: 'application/json'}));
  const link = document.createElement('a'); link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function exportWorkspace() {
  captureStep(); download('xentropy-workspace.json', bundle());
  toast('Workspace exported with component contracts, context, and workflow.');
}
function safeDocument(path) { return typeof path === 'string' && path.length > 0 && !path.includes('\\') && !path.includes('\0') && path !== 'component.json' && !path.split('/').some(part => !part || part === '.' || part === '..'); }
function objectJson(value, label) {
  let parsed; try { parsed = JSON.parse(value); } catch { throw new Error(`${label} must be valid JSON.`); }
  if (!isObject(parsed)) throw new Error(`${label} must be a JSON object.`);
  return parsed;
}
function packageIssues(pkg) {
  const errors = [];
  if (!isObject(pkg) || !isObject(pkg.definition) || !isObject(pkg.documents)) return ['Each component needs a definition and context documents.'];
  const d = pkg.definition, prefix = d.id || 'Component';
  if (!idPattern.test(d.id)) errors.push(`${prefix}: use an ID of up to 64 lowercase letters, numbers, and hyphens, starting with a letter.`);
  if (typeof d.version !== 'string' || !d.version.trim()) errors.push(`${prefix}: version is required.`);
  if (typeof d.description !== 'string') errors.push(`${prefix}: description must be text.`);
  if (!Array.isArray(d.context) || !d.context.length) errors.push(`${prefix}: add at least one context document.`);
  else for (const path of d.context) {
    if (!safeDocument(path)) errors.push(`${prefix}: invalid document path.`);
    else if (typeof pkg.documents[path] !== 'string' || !Object.hasOwn(pkg.documents, path)) errors.push(`${prefix}: missing context document ${path}.`);
  }
  if (Object.entries(pkg.documents).some(([path, text]) => !safeDocument(path) || typeof text !== 'string')) errors.push(`${prefix}: documents must map valid relative paths to text.`);
  if (Object.values(pkg.documents).reduce((size, text) => size + (typeof text === 'string' ? new TextEncoder().encode(text).length : 0), 0) > 256 * 1024) errors.push(`${prefix}: context exceeds 256 KiB.`);
  if (!isObject(d.operation)) errors.push(`${prefix}: operation is required.`);
  else {
    if (typeof d.operation.name !== 'string' || !d.operation.name.trim()) errors.push(`${prefix}: operation name is required.`);
    if (typeof d.operation.path !== 'string' || !/^\/[^:*]*$/.test(d.operation.path)) errors.push(`${prefix}: operation path must start with / and cannot contain : or *.`);
    if (!isObject(d.operation.inputSchema)) errors.push(`${prefix}: input schema must be an object.`);
    if (!isObject(d.operation.responses) || !Object.keys(d.operation.responses).length || Object.entries(d.operation.responses).some(([status, schema]) => !/^[2-5][0-9]{2}$/.test(status) || !isObject(schema))) errors.push(`${prefix}: responses must map HTTP status codes to JSON Schema objects.`);
  }
  if (d.scenarios !== undefined && (!isObject(d.scenarios) || Object.values(d.scenarios).some(item => !isObject(item) || typeof item.description !== 'string' || !item.description.trim()))) errors.push(`${prefix}: every scenario needs a description.`);
  if (d.real !== undefined) {
    if (!isObject(d.real)) errors.push(`${prefix}: real service configuration must be an object.`);
    else {
      try { if (!['http:', 'https:'].includes(new URL(d.real.url).protocol)) throw new Error(); } catch { errors.push(`${prefix}: real endpoint must be an HTTP(S) URL.`); }
      if (!Number.isInteger(d.real.timeoutMs) || d.real.timeoutMs < 1 || d.real.timeoutMs > 60000) errors.push(`${prefix}: timeout must be from 1 to 60000 ms.`);
      if (!Array.isArray(d.real.fallbackStatuses) || d.real.fallbackStatuses.some(status => !Number.isInteger(status) || status < 500 || status > 599)) errors.push(`${prefix}: fallback statuses must be 5xx HTTP codes.`);
      if (typeof d.real.safeToFallback !== 'boolean') errors.push(`${prefix}: choose whether fallback is safe.`);
    }
  }
  return errors;
}
function normalizeBundle(value) {
  if (!isObject(value)) throw new Error('Choose a workspace JSON file.');
  if (value.format !== 'xentropy-workspace' || value.version !== 1) throw new Error('Expected an xentropy-workspace file with version 1.');
  if (!Array.isArray(value.components) || value.components.length > 40) throw new Error('A workspace can contain up to 40 components.');
  const errors = value.components.flatMap(packageIssues);
  const ids = value.components.map(pkg => pkg.definition?.id);
  if (new Set(ids).size !== ids.length) errors.push('Component IDs must be unique.');
  const wf = value.workflow;
  if (!isObject(wf) || typeof wf.name !== 'string' || !Array.isArray(wf.steps) || wf.steps.length > 20) errors.push('A workflow needs a name and up to 20 steps.');
  else if (wf.steps.some(step => !isObject(step) || typeof step.id !== 'string' || typeof step.component !== 'string' || !['real','simulate','auto'].includes(step.mode) || !isObject(step.input) || !isObject(step.expect) || !Number.isInteger(step.expect.status) || (step.expect.source !== undefined && !['real','codex'].includes(step.expect.source)) || (step.expect.body !== undefined && !isObject(step.expect.body)) || (step.bindings !== undefined && (!isObject(step.bindings) || Object.values(step.bindings).some(b => !isObject(b) || typeof b.step !== 'string' || typeof b.field !== 'string'))))) errors.push('One or more workflow steps have an invalid structure.');
  if (wf?.testCases !== undefined && (!Array.isArray(wf.testCases) || wf.testCases.length > 50)) errors.push('Provide up to 50 test cases.');
  if (errors.length) throw new Error(errors.slice(0, 3).join(' '));
  const stepIds = new Set();
  for (const step of wf.steps) {
    if (!idPattern.test(step.id) || stepIds.has(step.id)) throw new Error('Workflow steps need unique lowercase IDs of up to 64 characters.');
    if (!ids.includes(step.component)) throw new Error(`${step.id}: include the component contract for ${step.component}.`);
    for (const [target, binding] of Object.entries(step.bindings ?? {})) {
      if (!target.trim() || !binding.field.trim() || !stepIds.has(binding.step)) throw new Error(`${step.id}: bindings must name an input field and an output from an earlier step.`);
    }
    stepIds.add(step.id);
  }
  validateTestCases(wf, value.components);
  return {format: 'xentropy-workspace', version: 1, components: value.components.map(pkg => ({definition: clone(pkg.definition), documents: clone(pkg.documents)})), workflow: clone(wf)};
}
function workflowIssues() {
  const errors = [], steps = state.workflow.steps, seen = new Set();
  if (!state.workflow.name.trim() || state.workflow.name.length > 120) errors.push('Give the workflow a name of 1–120 characters.');
  if (!steps.length) errors.push('Add at least one component to the flow.');
  if (steps.length > 20) errors.push('Use no more than 20 steps in one flow.');
  for (const step of steps) {
    const d = component(step.component)?.definition;
    if (!idPattern.test(step.id)) errors.push(`${step.id || 'Step'}: use a short lowercase ID with letters, numbers, and hyphens.`);
    if (seen.has(step.id)) errors.push(`Duplicate step ID: ${step.id}.`);
    if (!d) { errors.push(`${step.id}: component ${step.component} is missing.`); seen.add(step.id); continue; }
    if (!['simulate','real','auto'].includes(step.mode)) errors.push(`${step.id}: select an execution mode.`);
    if (step.mode !== 'simulate' && !d.real) errors.push(`${step.id}: configure a real endpoint before using Real or Auto mode.`);
    if (step.scenario && step.mode !== 'simulate') errors.push(`${step.id}: scenarios require Codex mode.`);
    if (step.scenario && !Object.hasOwn(d.scenarios ?? {}, step.scenario)) errors.push(`${step.id}: unknown scenario ${step.scenario}.`);
    if (!Number.isInteger(step.expect.status) || step.expect.status < 200 || step.expect.status > 599) errors.push(`${step.id}: expected status must be from 200 to 599.`);
    if (step.expect.source !== undefined && !['real','codex'].includes(step.expect.source)) errors.push(`${step.id}: choose an expected execution source.`);
    if (!Object.hasOwn(d.operation.responses, String(step.expect.status))) errors.push(`${step.id}: expected status ${step.expect.status} is not in its response contract.`);
    if (step.expect.body !== undefined && !isObject(step.expect.body)) errors.push(`${step.id}: expected body must be an object.`);
    for (const [target, binding] of Object.entries(step.bindings ?? {})) {
      if (!target.trim() || !binding.field.trim()) errors.push(`${step.id}: each binding needs an input field and an output field.`);
      if (!seen.has(binding.step)) errors.push(`${step.id}: binding ${target} must come from an earlier step (${binding.step}).`);
    }
    for (const required of d.operation.inputSchema.required ?? []) if (!Object.hasOwn(step.input, required) && !Object.hasOwn(step.bindings ?? {}, required)) errors.push(`${step.id}: provide or bind required input ${required}.`);
    seen.add(step.id);
  }
  return [...new Set(errors)];
}
function showValidation() {
  captureStep(); const errors = [...(state.components.length > 40 ? ['A workspace can contain up to 40 components.'] : []), ...state.components.flatMap(packageIssues), ...workflowIssues()];
  try {validateTestCases(state.workflow);} catch (error) {errors.push(error.message);}
  const el = $('#validation-message'); el.hidden = false; el.classList.toggle('error', errors.length > 0);
  el.innerHTML = errors.length ? `<strong>${errors.length} ${errors.length === 1 ? 'issue' : 'issues'} to resolve</strong><ul>${errors.map(error => `<li>${escapeHtml(error)}</li>`).join('')}</ul>` : '<strong>Flow structure is valid.</strong> Bindings and required inputs are connected. The runtime validates complete JSON Schemas before execution.';
  return errors;
}
function clearValidation() { $('#validation-message').hidden = true; }

function render() {
  $('#workspace').setAttribute('aria-busy', 'false');
  $('#workflow-name').value = state.workflow.name;
  renderLibrary(); renderCanvas(); renderInspector(); renderEnvironment(); renderLatestRun(); renderPresets(); renderBench();
}
function renderLibrary() {
  const packages = state.components.filter(pkg => `${pkg.definition.id} ${pkg.definition.description} ${metadata(pkg.definition.id)?.title ?? ''}`.toLowerCase().includes(state.filter.toLowerCase()));
  $('#component-count').textContent = state.components.length;
  $('#component-library').innerHTML = packages.map(pkg => {
    const d = pkg.definition, meta = metadata(d.id);
    return `<article class="library-card" draggable="true" data-drag-component="${escapeHtml(d.id)}" aria-label="${escapeHtml(d.id)} component"><div class="library-card-top"><span class="component-symbol" aria-hidden="true">${meta?.category === 'AWS' ? '☁' : '◇'}</span><span class="library-card-title">${escapeHtml(meta?.title?.split(' · ')[0] ?? d.id)}</span><span class="drag-handle" aria-hidden="true">⠿</span></div><p>${escapeHtml(d.description)}</p><div class="library-card-bottom"><span>${Object.keys(pkg.documents).length} context ${Object.keys(pkg.documents).length === 1 ? 'file' : 'files'}</span><button class="text-button" data-edit-component="${escapeHtml(d.id)}" aria-label="Edit ${escapeHtml(d.id)} contract">Edit</button><button class="text-button add-button" data-add-component="${escapeHtml(d.id)}" aria-label="Add ${escapeHtml(d.id)} to flow">+ Add</button></div></article>`;
  }).join('') || '<p class="hint">No components match your search.</p>';
}
function renderCanvas() {
  const steps = state.workflow.steps;
  const edges = steps.flatMap(step => [...new Set(Object.values(step.bindings ?? {}).map(binding => binding.step))]);
  $('#flow-summary').textContent = `${steps.length} ${steps.length === 1 ? 'step' : 'steps'} · ${steps.filter(s => s.mode === 'simulate').length} simulated`;
  $('#binding-count').textContent = `${edges.length} ${edges.length === 1 ? 'dependency' : 'dependencies'}`;
  const drop = index => `<div class="drop-zone" data-drop-index="${index}"><span>Drop component here</span></div>`;
  $('#flow-canvas').innerHTML = `<svg class="dependency-lines" id="dependency-lines" aria-hidden="true"></svg><div class="flow-marker"><span aria-hidden="true">↳</span> Workflow input</div>${steps.length ? drop(0) + steps.map((step, index) => {
    const d = component(step.component)?.definition;
    const bindings = Object.entries(step.bindings ?? {});
    return `<article class="flow-node${step.id === state.selected ? ' selected' : ''}" data-select-step="${escapeHtml(step.id)}" data-drag-step="${escapeHtml(step.id)}" draggable="true"><span class="node-port" aria-hidden="true"></span><button type="button" class="node-main" data-select-node="${escapeHtml(step.id)}" aria-label="Configure ${escapeHtml(step.id)}, ${modeLabel(step.mode)}" aria-pressed="${step.id === state.selected}"><span class="node-number">${String(index + 1).padStart(2, '0')}</span><div class="node-info"><span class="node-title">${escapeHtml(step.id)}</span><span class="node-operation">POST ${escapeHtml(d?.operation.path ?? step.component)}</span></div><span class="node-mode ${escapeHtml(step.mode)}">${escapeHtml(modeLabel(step.mode))}</span><span class="drag-handle" aria-hidden="true">⠿</span></button><div class="node-bottom"><span>${bindings.length ? `${bindings.length} bound ${bindings.length === 1 ? 'field' : 'fields'}` : 'Request parameters'}${step.scenario ? ` · ${escapeHtml(step.scenario)}` : ''}</span><div class="node-actions"><button class="icon-button" data-move-step="${escapeHtml(step.id)}" data-direction="-1" aria-label="Move ${escapeHtml(step.id)} up" ${index === 0 ? 'disabled' : ''}>↑</button><button class="icon-button" data-move-step="${escapeHtml(step.id)}" data-direction="1" aria-label="Move ${escapeHtml(step.id)} down" ${index === steps.length - 1 ? 'disabled' : ''}>↓</button></div></div></article>${drop(index + 1)}`;
  }).join('') : '<div class="empty-canvas" data-drop-index="0"><span aria-hidden="true">+</span><h3>Your flow starts here</h3><p>Drag in a component from the library,<br>or use its Add button.</p></div>'}<div class="flow-marker"><span aria-hidden="true">✓</span> Verify response assertions</div>`;
  requestAnimationFrame(drawDependencies);
}
function drawDependencies() {
  const canvas = $('#flow-canvas'), svg = $('#dependency-lines'); if (!svg) return;
  const origin = canvas.getBoundingClientRect();
  const nodes = new Map([...canvas.querySelectorAll('[data-select-step]')].map(el => [el.dataset.selectStep, el.getBoundingClientRect()]));
  let index = 0; const paths = [];
  for (const step of state.workflow.steps) {
    const target = nodes.get(step.id); if (!target) continue;
    for (const sourceId of new Set(Object.values(step.bindings ?? {}).map(binding => binding.step))) {
      const source = nodes.get(sourceId); if (!source) continue;
      const x1 = source.left - origin.left, y1 = source.top - origin.top + 31;
      const x2 = target.left - origin.left, y2 = target.top - origin.top + 31;
      const bend = Math.max(10, Math.min(x1, x2) - 13 - (index % 4) * 6);
      paths.push(`<path d="M ${x1} ${y1} H ${bend + 5} Q ${bend} ${y1} ${bend} ${y1 + (y2 > y1 ? 5 : -5)} V ${y2 - (y2 > y1 ? 5 : -5)} Q ${bend} ${y2} ${bend + 5} ${y2} H ${x2}" class="${step.id === state.selected || sourceId === state.selected ? 'highlight' : ''}"/>`); index++;
    }
  }
  svg.innerHTML = paths.join('');
}
function renderInspector() {
  const step = currentStep();
  if (!step) { $('#inspector').innerHTML = '<div class="inspector-empty"><span class="component-symbol" aria-hidden="true">◇</span><h2>Make it your workflow</h2><p>Select a step to set its inputs, connect upstream outputs, and choose a real service or Codex simulation.</p></div>'; return; }
  const pkg = component(step.component), d = pkg?.definition;
  const index = state.workflow.steps.indexOf(step);
  $('#inspector').innerHTML = `<div class="inspector-heading"><div><span class="eyebrow">STEP ${String(index + 1).padStart(2,'0')}</span><h2>${escapeHtml(step.id)}</h2></div><button class="icon-button mobile-inspector-close" data-close="mobile-inspector-dialog" aria-label="Close step configuration">×</button></div><p class="inspector-description">${escapeHtml(d?.description ?? 'This component is missing from your workspace.')}</p><div class="inspector-tabs" role="tablist" aria-label="Step configuration"><button role="tab" id="step-tab" aria-controls="step-panel" tabindex="${state.inspectorTab === 'step' ? 0 : -1}" aria-selected="${state.inspectorTab === 'step'}" class="${state.inspectorTab === 'step' ? 'active' : ''}" data-inspector-tab="step">Configuration</button><button role="tab" id="contract-tab" aria-controls="contract-panel" tabindex="${state.inspectorTab === 'contract' ? 0 : -1}" aria-selected="${state.inspectorTab === 'contract'}" class="${state.inspectorTab === 'contract' ? 'active' : ''}" data-inspector-tab="contract">Contract & context</button></div>${state.inspectorTab === 'contract' ? renderContract(pkg) : `<div id="step-panel" role="tabpanel" aria-labelledby="step-tab"><label>Step ID<input id="step-id" value="${escapeHtml(step.id)}" maxlength="64" spellcheck="false"></label><div class="field"><label>Implementation</label><div class="mode-select" role="group" aria-label="Execution mode">${['simulate','real','auto'].map(mode => `<button data-step-mode="${mode}" ${mode !== 'simulate' && !d?.real ? 'disabled title="Configure a real endpoint first"' : ''} aria-pressed="${step.mode === mode}">${mode === 'simulate' ? '◇ Codex' : mode === 'real' ? '↗ Real' : '⇄ Auto'}</button>`).join('')}</div><p class="mode-hint">${step.mode === 'simulate' ? 'Codex generates a response from this component’s contract and context.' : step.mode === 'real' ? 'Call the real service. Validate its response against the same contract.' : 'Try the real endpoint, then use Codex on eligible failures when fallback is safe.'}</p>${!d?.real ? `<div class="mode-warning">Configure an endpoint to use Real or Auto. <button data-edit-component="${escapeHtml(step.component)}">Configure endpoint →</button></div>` : ''}</div><label class="field">Simulation scenario<select id="step-scenario" ${step.mode !== 'simulate' ? 'disabled' : ''}><option value="">Normal conditions</option>${Object.keys(d?.scenarios ?? {}).map(name => `<option value="${escapeHtml(name)}" ${name === step.scenario ? 'selected' : ''}>${escapeHtml(name)}</option>`).join('')}</select></label><div class="section-heading"><h3>Request input</h3><span class="hint">JSON</span></div><textarea class="code-input" id="step-input" aria-label="Request input JSON" rows="4" spellcheck="false">${escapeHtml(pretty(step.input))}</textarea><div class="section-heading"><h3>Upstream bindings</h3><button class="text-button" id="add-binding" ${index === 0 ? 'disabled' : ''}>+ Add binding</button></div><div id="bindings-editor">${renderBindings(step, index)}</div><div class="section-heading"><h3>Response assertions</h3><span class="hint">Test only</span></div><p class="hint">Expected values are checked after execution and never given to Codex.</p><div class="field-pair"><label>HTTP status<input type="number" id="expect-status" min="200" max="599" value="${escapeHtml(step.expect.status)}"></label><label>Actual source<select id="expect-source"><option value="" ${step.expect.source === undefined ? 'selected' : ''}>Either implementation</option><option value="codex" ${step.expect.source === 'codex' ? 'selected' : ''}>Codex</option><option value="real" ${step.expect.source === 'real' ? 'selected' : ''}>Real service</option></select></label></div><label class="field">Expected body fields<textarea class="code-input" id="expect-body" rows="4" spellcheck="false">${escapeHtml(pretty(step.expect.body ?? {}))}</textarea></label><div class="inspector-bottom"><button class="text-button" data-edit-component="${escapeHtml(step.component)}">Edit component context ↗</button><button class="text-button" data-remove-step="${escapeHtml(step.id)}">Remove step</button></div></div>`}`;
  restoreInspectorDraft();
}
function renderContract(pkg) {
  if (!pkg) return '<p class="hint">Import or create this component before running.</p>';
  const d = pkg.definition, meta = metadata(d.id);
  return `<div id="contract-panel" class="contract-summary" role="tabpanel" aria-labelledby="contract-tab"><div><strong>COMPONENT</strong><code>${escapeHtml(d.id)} · v${escapeHtml(d.version)}</code></div><div><strong>OPERATION</strong><code>POST ${escapeHtml(d.operation.path)}<br>${escapeHtml(d.operation.name)}</code></div><div><strong>CONTEXT DOCUMENTS</strong><br>${d.context.map(name => `<span class="document-chip">${escapeHtml(name)}</span>`).join('')}</div><div><strong>REAL ENDPOINT</strong><code>${escapeHtml(d.real?.url ?? 'No endpoint configured')}</code>${meta?.integration ? `<p>${escapeHtml(meta.integration)}. This template models a bounded JSON contract.</p>` : ''}</div><button class="button" data-edit-component="${escapeHtml(d.id)}">Edit contract & context ↗</button><p>Changes apply to every step using this component. Both implementations use the same input and response schemas.</p></div>`;
}
function renderBindings(step, index) {
  const entries = Object.entries(step.bindings ?? {}), earlier = state.workflow.steps.slice(0, index);
  if (!entries.length) return `<p class="empty-bindings">${index === 0 ? 'The first step uses request input. Add another step to connect response fields.' : 'Connect an earlier response field to this step’s input. Bound values replace the corresponding request fields.'}</p>`;
  return entries.map(([target, binding], row) => {
    const options = earlier.some(s => s.id === binding.step) ? earlier : [...earlier, {id: binding.step}];
    const source = state.workflow.steps.find(s => s.id === binding.step);
    const properties = source ? component(source.component)?.definition.operation.responses[String(source.expect.status)]?.properties ?? {} : {};
    return `<div class="binding-row" data-binding-row="${row}"><div class="binding-fields"><label>Input field<input data-binding-target value="${escapeHtml(target)}" placeholder="subtotalCents"></label><label>From step<select data-binding-step>${options.map(s => `<option value="${escapeHtml(s.id)}" ${s.id === binding.step ? 'selected' : ''}>${escapeHtml(s.id)}</option>`).join('')}</select></label><label>Output field<input data-binding-field list="binding-fields-${row}" value="${escapeHtml(binding.field)}" placeholder="subtotalCents"><datalist id="binding-fields-${row}">${Object.keys(properties).map(key => `<option value="${escapeHtml(key)}"></option>`).join('')}</datalist></label></div><button class="icon-button" data-remove-binding="${row}" aria-label="Remove binding for ${escapeHtml(target)}">×</button></div>`;
  }).join('');
}
function captureInspectorDraft() {
  if (!currentStep() || !$('#step-id')) return;
  state.inspectorDraft = {stepId: state.selected, fields: Object.fromEntries([...$('#inspector').querySelectorAll('input[id],textarea[id],select[id]')].map(el => [el.id, el.value])), bindings: [...$('#bindings-editor').querySelectorAll('[data-binding-row]')].map(row => [...row.querySelectorAll('input,select')].map(el => el.value))};
  saveDraft();
}
function restoreInspectorDraft() {
  const draft = state.inspectorDraft;
  if (draft?.stepId !== state.selected || !isObject(draft.fields)) return;
  for (const [id, value] of Object.entries(draft.fields)) {
    const el = $('#inspector').querySelector(`[id="${CSS.escape(id)}"]`);
    if (el && typeof value === 'string') el.value = value;
  }
  [...$('#bindings-editor')?.querySelectorAll('[data-binding-row]') ?? []].forEach((row, i) => [...row.querySelectorAll('input,select')].forEach((el, j) => {if (typeof draft.bindings?.[i]?.[j] === 'string') el.value = draft.bindings[i][j];}));
}
function captureStep(ignoreBindingIndex = -1) {
  state.workflow.name = $('#workflow-name').value;
  const step = currentStep();
  if (!step || !$('#step-id')) { saveDraft(); return; }
  const newId = $('#step-id').value.trim();
  if (!idPattern.test(newId)) throw new Error('Step IDs start with a lowercase letter and contain up to 64 letters, numbers, or hyphens.');
  if (state.workflow.steps.some(item => item !== step && item.id === newId)) throw new Error(`Step ${newId} already exists.`);
  const input = objectJson($('#step-input').value, 'Request input');
  const body = objectJson($('#expect-body').value, 'Expected body');
  const pairs = [...$('#bindings-editor').querySelectorAll('[data-binding-row]')].filter((_, index) => index !== ignoreBindingIndex).map(row => {
    const target = row.querySelector('[data-binding-target]').value.trim();
    const source = row.querySelector('[data-binding-step]').value;
    const field = row.querySelector('[data-binding-field]').value.trim();
    if (!target || !source || !field) throw new Error('Complete every binding: input field, source step, and output field.');
    return [target, {step: source, field}];
  });
  if (new Set(pairs.map(([key]) => key)).size !== pairs.length) throw new Error('Each input field can have only one upstream binding.');
  const status = Number($('#expect-status').value);
  if (!Number.isInteger(status) || status < 200 || status > 599) throw new Error('Expected HTTP status must be an integer from 200 to 599.');
  if (newId !== step.id) {
    for (const other of state.workflow.steps) for (const binding of Object.values(other.bindings ?? {})) if (binding.step === step.id) binding.step = newId;
    for (const testCase of state.workflow.testCases ?? []) {
      if (Object.hasOwn(testCase.steps, step.id)) {testCase.steps[newId] = testCase.steps[step.id]; delete testCase.steps[step.id];}
      if (testCase.stopAfterStep === step.id) testCase.stopAfterStep = newId;
    }
    state.selected = newId;
  }
  Object.assign(step, {id: newId, input, bindings: Object.fromEntries(pairs), expect: {status, ...($('#expect-source').value ? {source: $('#expect-source').value} : {}), ...(Object.keys(body).length ? {body} : {})}});
  const scenario = $('#step-scenario').value;
  if (scenario && step.mode === 'simulate') step.scenario = scenario; else delete step.scenario;
  state.inspectorDraft = null;
  saveDraft(); clearValidation();
}
function selectStep(id) {
  if (id === state.selected) {openMobileInspector(); return;}
  try {captureStep();} catch (error) {openMobileInspector(); throw error;}
  state.selected = id; state.inspectorTab = 'step'; renderCanvas(); renderInspector(); openMobileInspector();
}
function schemaExample(schema, depth = 0) {
  if (!isObject(schema) || depth > 8) return null;
  if (schema.default !== undefined) return clone(schema.default);
  if (schema.const !== undefined) return clone(schema.const);
  if (schema.examples?.length) return clone(schema.examples[0]);
  if (schema.enum?.length) return clone(schema.enum[0]);
  if (schema.type === 'object') return Object.fromEntries((schema.required ?? Object.keys(schema.properties ?? {})).map(key => [key, schemaExample(schema.properties?.[key] ?? {}, depth + 1)]));
  if (schema.type === 'array') return [];
  if (['integer','number'].includes(schema.type)) return schema.minimum ?? 0;
  if (schema.type === 'boolean') return false;
  if (schema.type === 'null') return null;
  return '';
}
function addComponent(id, index = state.workflow.steps.length) {
  captureStep();
  if (state.workflow.steps.length >= 20) throw new Error('A workflow supports up to 20 steps.');
  const pkg = component(id); if (!pkg) throw new Error('Component not found.');
  let stepId = id, suffix = 2;
  while (state.workflow.steps.some(s => s.id === stepId)) stepId = `${id.slice(0, 60)}-${suffix++}`;
  const templateStep = state.templates?.workflows?.flatMap(item => item.workflow.steps).find(s => s.component === id) ?? state.templates?.workflow?.steps?.find(s => s.component === id);
  const example = metadata(id)?.exampleInput ?? (templateStep && !Object.keys(templateStep.bindings ?? {}).length ? templateStep.input : schemaExample(pkg.definition.operation.inputSchema));
  const status = Object.keys(pkg.definition.operation.responses).find(code => Number(code) < 300) ?? Object.keys(pkg.definition.operation.responses)[0];
  state.workflow.steps.splice(index, 0, {id: stepId, component: id, mode: 'simulate', input: isObject(example) ? clone(example) : {}, expect: {status: Number(status)}});
  state.selected = stepId; state.inspectorTab = 'step'; saveDraft(); render(); openMobileInspector(); toast(`Added ${id}.`);
}
function moveStep(id, targetIndex) {
  captureStep(); const index = state.workflow.steps.findIndex(s => s.id === id); if (index < 0 || targetIndex < 0 || targetIndex >= state.workflow.steps.length) return;
  const reordered = [...state.workflow.steps], [step] = reordered.splice(index, 1); reordered.splice(targetIndex, 0, step);
  const seen = new Set();
  for (const item of reordered) {
    if (Object.values(item.bindings ?? {}).some(binding => !seen.has(binding.step))) throw new Error('This move would put a step before one of its dependencies. Update its bindings first.');
    seen.add(item.id);
  }
  state.workflow.steps = reordered; state.selected = id; saveDraft(); render();
}
function removeStep(id) {
  captureStep(); const dependents = state.workflow.steps.filter(s => Object.values(s.bindings ?? {}).some(binding => binding.step === id));
  if (dependents.length) throw new Error(`Remove the bindings to ${id} in ${dependents.map(s => s.id).join(', ')} before deleting this step.`);
  const cases = (state.workflow.testCases ?? []).filter(item => Object.hasOwn(item.steps, id) || item.stopAfterStep === id);
  if (cases.length) throw new Error(`Update test cases ${cases.map(item => item.name).join(', ')} before removing ${id}.`);
  const index = state.workflow.steps.findIndex(s => s.id === id); state.workflow.steps.splice(index, 1);
  state.selected = state.workflow.steps[Math.min(index, state.workflow.steps.length - 1)]?.id ?? null; saveDraft(); render(); toast('Step removed.');
}
function addBinding() {
  captureStep(); const step = currentStep(), index = state.workflow.steps.indexOf(step); if (index < 1) return;
  const source = state.workflow.steps[index - 1], d = component(step.component)?.definition;
  const targetProperties = d?.operation.inputSchema.properties ?? {};
  const sourceProperties = component(source.component)?.definition.operation.responses[String(source.expect.status)]?.properties ?? {};
  let target = Object.keys(targetProperties).find(key => !Object.hasOwn(step.bindings ?? {}, key)) ?? 'field';
  let suffix = 2; while (Object.hasOwn(step.bindings ?? {}, target)) target = `field${suffix++}`;
  const field = Object.hasOwn(sourceProperties, target) ? target : Object.keys(sourceProperties)[0] ?? 'result';
  step.bindings = {...step.bindings, [target]: {step: source.id, field}}; saveDraft(); renderCanvas(); renderInspector();
}
function renderPresets() {
  if (!$('#workflow-preset')) {
    const label = document.createElement('label'); label.className = 'preset-label';
    label.innerHTML = '<span class="sr-only">Workflow template</span><select id="workflow-preset" aria-label="Workflow template"><option value="">Load a template…</option></select>';
    $('#flow-toolbar-placeholder')?.remove(); $('#flow-summary').insertAdjacentElement('afterend', label);
    $('#workflow-preset').addEventListener('change', event => action(() => { if (event.target.value) loadPreset(event.target.value); }));
  }
  const presets = state.templates?.workflows ?? (state.templates?.workflow ? [{id: 'checkout', title: 'Checkout quote', workflow: state.templates.workflow}] : []);
  $('#workflow-preset').innerHTML = '<option value="">Load a template…</option>' + presets.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.title)}</option>`).join('');
}
function loadPreset(id) {
  try {captureStep();} catch {captureInspectorDraft();} const preset = state.templates?.workflows?.find(item => item.id === id) ?? (id === 'checkout' && state.templates?.workflow ? {workflow: state.templates.workflow} : null);
  if (!preset) throw new Error('The starter template is unavailable. Create a component or import a workspace.');
  downloadBackupIfNeeded();
  state.inspectorDraft = null; state.workflow = clone(preset.workflow); state.selected = state.workflow.steps[0]?.id ?? null; state.inspectorTab = 'step'; state.dirty = false;
  saveDraft(); $('#workflow-menu').hidden = true; render(); toast('Template loaded. Your previous flow is available through Undo.');
  addUndoNotice();
}
let previousWorkspace = null;
function downloadBackupIfNeeded() { previousWorkspace = {workspace: bundle(), selected: state.selected, inspectorDraft: clone(state.inspectorDraft)}; }
function addUndoNotice() {
  $('#validation-message').hidden = false; $('#validation-message').classList.remove('error');
  $('#validation-message').innerHTML = 'Workspace updated. <button class="text-button" id="undo-workspace">Undo this change</button>';
  $('#undo-workspace').onclick = () => { if (!previousWorkspace) return; const saved = previousWorkspace; previousWorkspace = null; state.workflow = saved.workspace.workflow; state.components = saved.workspace.components; state.selected = saved.selected; state.inspectorDraft = saved.inspectorDraft; saveDraft(); clearValidation(); render(); toast('Previous workspace restored.'); };
}

function openComponent(id) {
  captureStep();
  const existing = id ? component(id) : null; if (!id && state.components.length >= 40) throw new Error('A workspace can contain up to 40 components.'); if (id && !existing) throw new Error('Create or import the missing component first.');
  const sample = {definition: {id: '', version: '1.0.0', description: '', context: ['spec.md'], operation: {name: '', path: '/', inputSchema: {type: 'object', additionalProperties: false, properties: {value: {type: 'string'}}, required: ['value']}, responses: {'200': {type: 'object', additionalProperties: false, properties: {result: {type: 'string'}}, required: ['result']}}}}, documents: {'spec.md': ''}};
  state.editor = {originalId: id ?? null, pkg: clone(existing ?? sample), path: (existing ?? sample).definition.context[0]};
  const d = state.editor.pkg.definition;
  $('#component-dialog-title').textContent = id ? `Edit ${id}` : 'Create a component';
  $('#component-id').value = d.id; $('#component-version').value = d.version; $('#component-description').value = d.description;
  $('#operation-name').value = d.operation.name; $('#operation-path').value = d.operation.path;
  $('#input-schema').value = pretty(d.operation.inputSchema); $('#response-schemas').value = pretty(d.operation.responses);
  $('#component-scenarios').value = pretty(d.scenarios ?? {}); $('#real-url').value = d.real?.url ?? '';
  $('#real-timeout').value = d.real?.timeoutMs ?? 5000; $('#real-statuses').value = (d.real?.fallbackStatuses ?? [502,503,504]).join(', ');
  $('#safe-fallback').checked = d.real?.safeToFallback ?? false; $('#real-service-details').open = Boolean(d.real);
  $('#component-error').hidden = true; renderDocuments(); $('#component-dialog').showModal();
}
function captureDocument() {
  const editor = state.editor; if (!editor?.path) return;
  const path = $('#document-name').value.trim();
  if (!safeDocument(path)) throw new Error('Use a relative document path such as spec.md or context/examples.json.');
  if (path !== editor.path && Object.hasOwn(editor.pkg.documents, path)) throw new Error(`Document ${path} already exists.`);
  const entries = Object.entries(editor.pkg.documents).map(([key, text]) => key === editor.path ? [path, $('#document-text').value] : [key, text]);
  editor.pkg.documents = Object.fromEntries(entries); editor.path = path;
}
function renderDocuments() {
  const editor = state.editor, names = Object.keys(editor.pkg.documents);
  if (!names.includes(editor.path)) editor.path = names[0];
  $('#document-select').innerHTML = names.map(name => `<option value="${escapeHtml(name)}" ${name === editor.path ? 'selected' : ''}>${escapeHtml(name)}</option>`).join('');
  $('#document-name').value = editor.path ?? ''; $('#document-text').value = editor.pkg.documents[editor.path] ?? '';
  $('#document-count').textContent = `${names.length} ${names.length === 1 ? 'file' : 'files'}`;
  $('#remove-document').disabled = names.length <= 1;
}
function saveComponent(event) {
  event.preventDefault();
  try {
    captureDocument(); const id = $('#component-id').value.trim();
    if (id !== state.editor.originalId && component(id)) throw new Error(`Component ${id} already exists.`);
    const scenarios = objectJson($('#component-scenarios').value || '{}', 'Scenarios');
    const realUrl = $('#real-url').value.trim();
    const definition = {id, version: $('#component-version').value.trim(), description: $('#component-description').value.trim(), context: Object.keys(state.editor.pkg.documents), operation: {name: $('#operation-name').value.trim(), path: $('#operation-path').value.trim(), inputSchema: objectJson($('#input-schema').value, 'Input schema'), responses: objectJson($('#response-schemas').value, 'Response schemas')}, ...(Object.keys(scenarios).length ? {scenarios} : {}), ...(realUrl ? {real: {url: realUrl, timeoutMs: Number($('#real-timeout').value), fallbackStatuses: $('#real-statuses').value.trim() ? $('#real-statuses').value.split(',').map(code => Number(code.trim())) : [], safeToFallback: $('#safe-fallback').checked}} : {})};
    const pkg = {definition, documents: clone(state.editor.pkg.documents)}, errors = packageIssues(pkg);
    if (errors.length) throw new Error(errors.join(' '));
    const index = state.components.findIndex(item => item.definition.id === state.editor.originalId);
    if (index >= 0) state.components[index] = pkg; else state.components.push(pkg);
    if (state.editor.originalId && state.editor.originalId !== id) for (const step of state.workflow.steps) if (step.component === state.editor.originalId) step.component = id;
    saveDraft(); render(); $('#component-dialog').close(); toast(`${id} saved to this workspace.`);
  } catch (error) { $('#component-error').textContent = error.message; $('#component-error').hidden = false; $('#component-error').scrollIntoView({block: 'nearest'}); }
}
async function importDocuments(files) {
  captureDocument(); const pending = Object.entries(state.editor.pkg.documents);
  for (const file of files) {
    if (file.size > 256 * 1024) throw new Error(`${file.name} exceeds the 256 KiB context limit.`);
    if (!safeDocument(file.name)) throw new Error(`Unsupported document name: ${file.name}.`);
    const text = await file.text();
    if (text.includes('\0')) throw new Error(`${file.name} appears to be binary. Choose a text file.`);
    if (pending.some(([name]) => name === file.name)) throw new Error(`${file.name} is already present. Rename it or edit the existing document.`);
    pending.push([file.name, text]);
  }
  const bytes = pending.reduce((sum, [, text]) => sum + new TextEncoder().encode(text).length, 0);
  if (bytes > 256 * 1024) throw new Error('The combined component context exceeds 256 KiB.');
  state.editor.pkg.documents = Object.fromEntries(pending); state.editor.path = pending.at(-1)?.[0]; renderDocuments();
}

function renderEnvironment() {
  $('#environment-label').textContent = state.runtime ? 'Local Codex workspace' : 'Browser workspace';
  $('#environment-detail').textContent = state.runtime ? 'Runs execute on your machine with your selected model.' : 'Draft saved on this device. Connect a runtime to execute.';
  $('#runtime-help').innerHTML = state.runtime ? 'Runtime & model ↗' : 'How to run ↗';
  $('#run-workflow').innerHTML = state.run?.state === 'running' ? 'View running flow ↗' : state.busy ? 'Preparing…' : 'Run flow ↗';
  $('#run-workflow').disabled = state.busy && !state.hostedActive;
}
function localRuntimeHelp() {
  if (state.pendingCaseIds !== null) return '<p>Export this workspace with its test cases, then import it into your local Xentropy platform at <code>/builder</code>. Open Test bench and choose Run all there. The agent API exposes the same cases and results.</p><button class="button primary" id="runtime-export">Export workspace ↓</button><a class="button" href="/agents">Agent setup ↗</a>';
  return '<p>Run this exported flow on your machine with the open-source Xentropy core and your own Codex login.</p><ol><li><strong>Export this workspace</strong> with its contracts, context, bindings, and assertions.</li><li>Install the public package in a local project and sign in to Codex.</li><li>Validate the file, choose a model available to your account, and run. Inspect the downloaded trace.</li></ol><pre><code>npm install https://github.com/shekkizh/xentropy-core/releases/download/v0.1.0/xentropy-core-0.1.0.tgz --allow-remote=root\nnpx codex login\nnpx xentropy validate xentropy-workspace.json\nnpx xentropy run xentropy-workspace.json --model YOUR_MODEL --trace workflow-trace.json</code></pre><button class="button primary" id="runtime-export">Export workspace ↓</button><a class="button" href="https://github.com/shekkizh/xentropy-core">Open-source package ↗</a><a class="button" href="/agents">Build with an agent ↗</a><p class="hint">No platform server or private-repository access is required. Component context is sent to OpenAI during simulation. Credentials stay outside workspace exports.</p>';
}
function hostedRuntimePanel() {
  if (!state.hosted.available) return '<div class="hosted-unavailable"><strong>Hosted sandbox · not enabled</strong><p>Hosted execution is not available on this deployment yet. You can build here and run in your own Codex workspace.</p></div>';
  const limits = state.hosted.limits ?? {steps: 4, seconds: 240};
  const introduction = `<p>Run the same Codex component engine in an isolated hosted sandbox. This private alpha supports up to <strong>${escapeHtml(limits.steps)} steps</strong> per run. There is no billing in this alpha.</p>`;
  if (!state.hostedSession) return introduction + '<form id="hosted-register-form" class="hosted-form"><label>Agent name<input id="hosted-agent-name" value="browser-builder" minlength="2" maxlength="64" pattern="[a-z][a-z0-9\\-]{1,63}" autocomplete="off" required></label><label>Private alpha invitation<input type="password" id="hosted-invite" autocomplete="off" required placeholder="Enter your invitation key"></label><button class="button primary" id="hosted-register" type="submit">Connect hosted sandbox →</button><p class="hint">The invitation is used once to create this browser session. It is never saved in your workspace.</p></form>';
  return introduction + `<div class="hosted-session"><span>Connected as <strong>${escapeHtml(state.hostedSession.name)}</strong></span><button class="text-button" id="hosted-disconnect">Disconnect</button></div><label>Codex model<input id="hosted-model" list="hosted-models" value="${escapeHtml(state.hostedModel)}" placeholder="${escapeHtml(state.hosted.defaultModel ?? 'Enter an available model ID')}" autocomplete="off"><datalist id="hosted-models">${state.hostedModels.map(model => `<option value="${escapeHtml(model.id)}">${escapeHtml(model.name)}</option>`).join('')}</datalist></label><p class="hint">Choose a model from the list or enter an available Codex model ID. The server checks access when you run.</p><button class="button primary" id="hosted-start-run">Run in hosted sandbox →</button><p class="hint">Only components used in this flow are sent to the sandbox. Their context is sent to OpenAI during simulation. Real endpoints must be reachable from the sandbox. Requests are never retried automatically.</p>`;
}
function openRuntime() {
  captureStep();
  const flows = state.pendingCaseIds !== null ? (state.workflow.testCases ?? []).filter(item => state.pendingCaseIds.includes(item.id)).map(item => flowForCase(state.workflow, item)) : [state.workflow];
  const realOnly = flows.length > 0 && flows.every(flow => flow.steps.every(step => step.mode === 'real'));
  $('#runtime-dialog-title').textContent = state.runtime ? 'Run flow' : 'Run with your Codex account';
  $('#runtime-dialog-content').innerHTML = state.runtime ? `<p>Run on your machine. Simulated steps use your Codex / ChatGPT account.</p>${ready() || realOnly ? `${realOnly ? '' : `<label>Codex model${isCli() ? `<input id="run-model" list="available-models" placeholder="Choose an available model ID" value="${escapeHtml(state.model)}" autocomplete="off"><datalist id="available-models">${state.models.map(m => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}</option>`).join('')}</datalist>` : `<select id="run-model"><option value="">Choose a model</option>${state.models.map(m => `<option value="${escapeHtml(m.id)}" ${m.id === state.model ? 'selected' : ''}>${escapeHtml(m.name)}</option>`).join('')}</select>`}</label><p class="hint">${isCli() ? 'Choose a model available to your Codex account, or enter its ID. “codex-default” uses your runtime’s configured default.' : 'Models come from the connected account. Selection is required for simulations.'} Model access errors appear in the trace.</p>`}<button class="button primary" id="runtime-start-run">${state.pendingCaseIds !== null ? 'Run test cases' : 'Run flow'} →</button><a class="button" href="/">Open runtime settings</a>` : '<p>Connect your ChatGPT account in the local runtime, then return here to select a model and run this flow.</p><a class="button primary" href="/">Connect ChatGPT in runtime ↗</a>'}<p class="hint">Real mode calls the endpoint you configure. Auto mode only falls back when permitted by the component’s safety setting. Usage is charged to your connected account or plan.</p>` : `${state.hosted.available && state.pendingCaseIds === null ? `<div class="runtime-options" role="group" aria-label="Execution environment"><button class="button ${state.execution === 'local' ? 'selected' : ''}" id="choose-local-runtime" aria-pressed="${state.execution === 'local'}">Your Codex workspace</button><button class="button ${state.execution === 'hosted' ? 'selected' : ''}" id="choose-hosted-runtime" aria-pressed="${state.execution === 'hosted'}" ${state.hosted.available ? '' : 'disabled'}>Hosted sandbox</button></div>` : ''}${state.execution === 'hosted' && state.hosted.available && state.pendingCaseIds === null ? hostedRuntimePanel() : localRuntimeHelp()}`;
  $('#run-model')?.addEventListener('change', event => {state.model = event.target.value.trim(); saveDraft();});
  $('#runtime-start-run')?.addEventListener('click', () => action(async () => {if ($('#run-model')) state.model = $('#run-model').value.trim(); saveDraft(); await startRun();}));
  $('#runtime-export')?.addEventListener('click', () => action(exportWorkspace));
  $('#choose-local-runtime')?.addEventListener('click', () => {state.execution = 'local'; openRuntime();});
  $('#choose-hosted-runtime')?.addEventListener('click', () => action(async () => {
    state.execution = 'hosted'; openRuntime();
    if (state.hostedSession && !state.hostedModels.length) {try {await loadHostedModels();} finally {openRuntime();}}
  }));
  $('#hosted-register-form')?.addEventListener('submit', event => {
    event.preventDefault();
    action(async () => {
      const name = $('#hosted-agent-name').value.trim(), invite = $('#hosted-invite').value;
      $('#hosted-invite').value = ''; $('#hosted-register').disabled = true;
      try {
        const session = await hostedRequest('register', {method: 'POST', body: {name}, invite});
        if (!session.token || !session.id) throw new Error('The hosted runtime did not return a session.');
        state.hostedSession = {token: session.token, id: session.id, name: session.name ?? name, expires: session.expires};
        try {sessionStorage.setItem(hostedSessionKey, JSON.stringify(state.hostedSession));} catch { /* Session remains in memory only. */ }
        openRuntime(); try {await loadHostedModels();} finally {openRuntime();}
      } finally {if ($('#hosted-register')) $('#hosted-register').disabled = false;}
    });
  });
  $('#hosted-disconnect')?.addEventListener('click', () => {clearHostedSession(); openRuntime();});
  $('#hosted-model')?.addEventListener('change', event => {state.hostedModel = event.target.value.trim();});
  $('#hosted-start-run')?.addEventListener('click', () => action(async () => {state.hostedModel = $('#hosted-model').value.trim(); await startHostedRun();}));
  if (!$('#runtime-dialog').open) $('#runtime-dialog').showModal();
}
async function startHostedRun() {
  if (state.pendingCaseIds !== null) throw new Error('Run test suites in your local runtime. Export this workspace with its cases and import it there.');
  if (!state.hosted.available || !state.hostedSession) throw new Error('Connect an available hosted runtime before running.');
  if (state.hostedActive) throw new Error('A hosted request is already in progress.');
  captureStep();
  const issues = showValidation();
  if (issues.length) {$('#runtime-dialog').close(); throw new Error('Resolve the highlighted flow issues before running.');}
  if (!state.hostedModel) throw new Error('Choose a Codex model before starting this run.');
  const limit = state.hosted.limits?.steps ?? 4;
  if (state.workflow.steps.length > limit) throw new Error(`This hosted alpha supports up to ${limit} steps per run. Export larger flows to your own runtime.`);
  const workspace = bundle(); delete workspace.workflow.testCases;
  const used = new Set(workspace.workflow.steps.map(step => step.component));
  workspace.components = workspace.components.filter(pkg => used.has(pkg.definition.id));
  state.hostedController = new AbortController(); state.hostedActive = true; state.busy = true;
  const requestSignal = AbortSignal.any([state.hostedController.signal, AbortSignal.timeout(270000)]);
  state.run = {id: 'hosted-request-pending', name: workspace.workflow.name, state: 'running', startedAt: new Date().toISOString(), model: state.hostedModel, workflow: clone(workspace.workflow), steps: Object.fromEntries(workspace.workflow.steps.map(step => [step.id, {state: 'pending'}])), hosting: {provider: 'vercel', pending: true}};
  $('#runtime-dialog').close(); renderEnvironment(); renderRun(); renderLatestRun(); $('#run-dialog').showModal();
  try {
    const result = await hostedRequest('run', {method: 'POST', body: {workspace, model: state.hostedModel}, signal: requestSignal});
    if (!result.id || !isObject(result.steps) || !['passed', 'failed', 'cancelled'].includes(result.state)) throw new Error('The hosted response did not contain a completed execution trace.');
    state.run = result;
  } catch (error) {
    state.run.state = error.status ? 'failed' : 'unknown';
    state.run.error = error.status ? error.message : state.hostedController.signal.aborted ? 'Stopped waiting for the hosted response. The sandbox may still be executing; no retry was sent.' : requestSignal.aborted ? 'The hosted response exceeded the browser deadline. The execution outcome is unknown; no retry was sent.' : `The hosted response was interrupted. The execution outcome is unknown; no retry was sent. ${error.message}`;
    state.run.finishedAt = new Date().toISOString();
  } finally {
    state.hostedController = null; state.hostedActive = false; state.busy = false;
    renderEnvironment(); renderRun(); renderLatestRun();
  }
}

async function startRun() {
  if (state.busy) return;
  if (state.pendingCaseIds !== null) return startTestRun();
  captureStep();
  if (!state.runtime) { openRuntime(); return; }
  if (state.run?.state === 'running') { renderRun(); $('#run-dialog').showModal(); return; }
  if (state.workflow.steps.some(step => step.mode !== 'real') && !ready()) { openRuntime(); return; }
  const errors = showValidation(); validateTestCases(state.workflow); if (errors.length) { $('#runtime-dialog').close(); throw new Error('Resolve the highlighted flow issues before running.'); }
  if (state.workflow.steps.some(step => step.mode !== 'real') && !state.model) { openRuntime(); throw new Error('Choose a Codex model before running simulations.'); }
  state.busy = true; renderEnvironment();
  try {
    await transport.importWorkspace(bundle());
    state.run = await transport.startRun(state.workflow, state.model);
    $('#runtime-dialog').close(); renderRun(); renderLatestRun(); $('#run-dialog').showModal(); pollRun();
  } finally { state.busy = false; renderEnvironment(); }
}
function renderLatestRun() {
  const run = state.run, el = $('#latest-run'); el.hidden = !run; if (!run) return;
  el.innerHTML = `<div><strong>${run.state === 'passed' ? '✓ Flow passed' : run.state === 'running' ? '◌ Flow running' : run.state === 'cancelled' ? 'Flow cancelled' : run.state === 'unknown' ? 'Execution outcome unknown' : 'Flow failed'}</strong><small>${escapeHtml(run.model ?? 'Real service execution')} · ${Object.values(run.steps).filter(step => step.state === 'passed').length}/${run.workflow.steps.length} steps passed</small></div><button class="button" id="open-latest-run">Inspect trace ↗</button>`;
  $('#open-latest-run').onclick = () => { renderRun(); $('#run-dialog').showModal(); };
}
function renderRun() {
  const run = state.run; if (!run) return;
  $('#run-dialog-title').textContent = run.name;
  // Keep open details while new trace events arrive.
  const openDetails = new Set([...$('#run-content').querySelectorAll('details[open]')].map(el => el.dataset.traceDetail));
  $('#run-content').innerHTML = `<div class="run-summary-line"><span class="badge">${escapeHtml(run.state)}</span><small>${escapeHtml(run.model ?? 'Real services')} · ${escapeHtml(new Date(run.startedAt).toLocaleTimeString())}</small></div>${run.error ? `<div class="trace-error">${escapeHtml(run.error)}</div>` : ''}${state.hostedActive ? '<p class="hint">The sandbox is executing your flow. The complete trace appears when it returns. This can take a few minutes.</p>' : ''}${run.workflow.steps.map(step => {
    const entry = run.steps[step.id] ?? {state: 'pending'}, result = entry.result;
    return `<section class="trace-step"><header><strong>${escapeHtml(step.id)}</strong><span class="badge">${escapeHtml(entry.state)}</span></header>${result ? `<p>HTTP ${result.status} · ${escapeHtml(result.trace?.source)}${result.trace?.durationMs !== undefined ? ` · ${escapeHtml(result.trace.durationMs)} ms` : ''}${result.trace?.fallbackReason ? `<br>Fallback: ${escapeHtml(result.trace.fallbackReason)}` : ''}</p><details data-trace-detail="${escapeHtml(step.id)}" ${openDetails.has(step.id) ? 'open' : ''}><summary>Resolved input, response & trace</summary><pre>${escapeHtml(pretty({input: entry.input, status: result.status, body: result.body, trace: result.trace}))}</pre></details>` : `<p>${state.hostedActive ? 'Waiting for the sandbox trace…' : entry.state === 'running' ? 'Waiting for this component to return…' : entry.state === 'skipped' ? 'Skipped after an earlier failure.' : 'Not executed yet.'}</p>`}</section>`;
  }).join('')}`;
  $('#cancel-run').hidden = run.state !== 'running';
  $('#cancel-run').textContent = state.hostedActive ? 'Stop waiting' : 'Cancel run';
  $('#cancel-run').title = state.hostedActive ? 'Stops this browser request. The sandbox may continue running.' : '';
  $('#download-run').disabled = Boolean(run.hosting?.pending);
}
function pollRun() {
  clearTimeout(state.polling); if (!state.run || state.run.state !== 'running' || state.hostedActive || state.run.hosting?.pending) return;
  state.polling = setTimeout(async () => {
    try { state.run = await transport.getRun(state.run.id); renderRun(); renderLatestRun(); renderEnvironment(); pollRun(); }
    catch (error) { toast(`Could not refresh the run: ${error.message}`, true); state.polling = setTimeout(pollRun, 3000); }
  }, 1200);
}

function flowForCase(workflow, testCase) {
  const flow = clone(workflow); delete flow.testCases;
  for (const [id, override] of Object.entries(testCase.steps)) {
    const step = flow.steps.find(item => item.id === id);
    if (!step) throw new Error(`${testCase.name}: unknown step ${id}.`);
    Object.assign(step, clone(override));
    if (step.scenario === null) delete step.scenario;
  }
  if (testCase.stopAfterStep !== undefined) {
    const index = flow.steps.findIndex(step => step.id === testCase.stopAfterStep);
    if (index < 0) throw new Error(`${testCase.name}: unknown final step.`);
    flow.steps = flow.steps.slice(0, index + 1);
  }
  flow.name = testCase.name;
  return flow;
}
function validateTestCases(workflow, packages = state.components) {
  const ids = new Set();
  if (!Array.isArray(workflow.testCases ?? []) || (workflow.testCases?.length ?? 0) > 50) throw new Error('Provide up to 50 test cases.');
  for (const item of workflow.testCases ?? []) {
    if (!isObject(item) || !idPattern.test(item.id) || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 120 || !isObject(item.steps) || ids.has(item.id)) throw new Error('Test cases need unique IDs, names, and step overrides.');
    if (Object.keys(item).some(key => !['id','name','description','enabled','stopAfterStep','steps'].includes(key))) throw new Error(`${item.name}: unsupported test case field.`);
    if (item.description !== undefined && (typeof item.description !== 'string' || item.description.length > 2000)) throw new Error('Case descriptions support up to 2000 characters.');
    if (item.stopAfterStep !== undefined && typeof item.stopAfterStep !== 'string') throw new Error('Choose a valid final step for the case.');
    ids.add(item.id);
    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') throw new Error('Case enabled must be boolean.');
    for (const override of Object.values(item.steps)) {
      if (!isObject(override) || Object.keys(override).some(key => !['input','expect','mode','scenario'].includes(key)) || (override.input !== undefined && !isObject(override.input)) || (override.expect !== undefined && (!isObject(override.expect) || !Number.isInteger(override.expect.status))) || (override.mode !== undefined && !['real','simulate','auto'].includes(override.mode)) || (override.scenario !== undefined && override.scenario !== null && typeof override.scenario !== 'string')) throw new Error(`${item.name}: invalid step override.`);
    }
    const flow = flowForCase(workflow, item);
    for (const step of flow.steps) {
      const definition = packages.find(pkg => pkg.definition.id === step.component)?.definition;
      if (step.mode !== 'simulate' && !definition?.real) throw new Error(`${item.name}: configure a real endpoint for ${step.id} before using Real or Auto.`);
      if (step.scenario && step.mode !== 'simulate') throw new Error(`${item.name}: scenarios require Codex mode.`);
      if (step.scenario && definition && !Object.hasOwn(definition.scenarios ?? {}, step.scenario)) throw new Error(`${item.name}: unknown scenario ${step.scenario}.`);
      if (!isObject(step.expect) || !Number.isInteger(step.expect.status) || step.expect.status < 200 || step.expect.status > 599 || (step.expect.source !== undefined && !['real','codex'].includes(step.expect.source)) || (step.expect.body !== undefined && !isObject(step.expect.body))) throw new Error(`${item.name}: invalid response assertions.`);
      if (definition && !Object.hasOwn(definition.operation.responses, String(step.expect.status))) throw new Error(`${item.name}: status ${step.expect.status} is not declared for ${step.id}.`);
    }
  }
}
function renderBench() {
  const cases = state.workflow.testCases ?? [];
  $('#test-case-count').textContent = cases.length;
  $('#test-case-list').innerHTML = cases.length ? cases.map(item => `<div class="case-row"><div><strong>${escapeHtml(item.name)}</strong><p>${escapeHtml(item.description || item.id)} · ${item.enabled === false ? 'Excluded from Run all' : 'Enabled'}${item.stopAfterStep ? ` · Ends after ${escapeHtml(item.stopAfterStep)}` : ''}</p></div><div><button class="button" data-run-case="${escapeHtml(item.id)}">Run</button> <button class="button" data-edit-case="${escapeHtml(item.id)}">Edit</button> <button class="button" data-copy-case="${escapeHtml(item.id)}">Duplicate</button> <button class="icon-button" data-delete-case="${escapeHtml(item.id)}" aria-label="Delete ${escapeHtml(item.name)}">×</button></div></div>`).join('') : '<p class="hint">Add a case to test another set of inputs or an expected failure.</p>';
  $('#save-bench-runtime').hidden = !state.runtime;
  $('.bench-actions + .hint').textContent = state.runtime ? 'Cases inherit the flow’s steps and bindings. Save or run to share changes with your registered agents.' : 'Cases inherit the flow’s steps and bindings. Export this workspace to run the suite in a local Xentropy platform.';
  $('#save-bench-runtime').disabled = state.busy || state.suite?.state === 'running';
  $('#add-test-case').disabled = !state.workflow.steps.length || cases.length >= 50;
  $('#run-all-cases').disabled = state.busy || !cases.some(item => item.enabled !== false) || state.suite?.state === 'running';
  const suite = state.suite;
  $('#test-suite-results').hidden = !suite;
  if (suite) $('#test-suite-results').innerHTML = `<div class="run-summary-line"><strong>${escapeHtml(suite.name)}</strong><span class="badge">${escapeHtml(suite.state)}</span></div><p class="hint">${suite.cases.filter(entry => entry.state === 'passed').length}/${suite.cases.length} passed · ${suite.cases.filter(entry => entry.state === 'failed').length} failed</p>${suite.cases.map((entry, index) => `<div class="suite-row"><div><strong>${escapeHtml(entry.testCase.name)}</strong><p>${escapeHtml(entry.run?.error ?? entry.state)}</p></div><span class="badge">${escapeHtml(entry.state)}</span>${entry.run ? `<button class="button" data-case-trace="${index}">Inspect trace</button>` : ''}</div>`).join('')}`;
  $('#download-test-results').disabled = !suite;
  $('#cancel-test-run').hidden = suite?.state !== 'running';
}
function openCase(id, duplicate = false) {
  captureStep();
  if (!state.workflow.steps.length) throw new Error('Add steps to your flow first.');
  const cases = state.workflow.testCases ?? [];
  const original = cases.find(item => item.id === id);
  if ((!original || duplicate) && cases.length >= 50) throw new Error('A test bench supports up to 50 cases.');
  let newId = 'case-1', index = 2; while (cases.some(item => item.id === newId)) newId = `case-${index++}`;
  const value = original ? clone(original) : {id: newId, name: `Test case ${cases.length + 1}`, enabled: true, steps: {}};
  if (duplicate) {value.id = newId; value.name = `${value.name.slice(0, 113)} (copy)`;}
  state.caseEditor = { originalId: duplicate ? null : original?.id, value, step: state.workflow.steps[0].id };
  $('#case-id').value = value.id; $('#case-name').value = value.name; $('#case-description').value = value.description ?? ''; $('#case-enabled').checked = value.enabled !== false;
  $('#case-stop').innerHTML = '<option value="">Run the whole flow</option>' + state.workflow.steps.map(step => `<option value="${escapeHtml(step.id)}">${escapeHtml(step.id)}</option>`).join(''); $('#case-stop').value = value.stopAfterStep ?? '';
  $('#case-step').innerHTML = state.workflow.steps.map(step => `<option value="${escapeHtml(step.id)}">${escapeHtml(step.id)}</option>`).join('');
  $('#case-error').hidden = true; renderCaseStep(); $('#case-dialog').showModal();
}
function renderCaseStep() {
  const editor = state.caseEditor, step = state.workflow.steps.find(item => item.id === editor.step), override = editor.value.steps[step.id] ?? {}, effective = {...step, ...override};
  $('#case-step-editor').innerHTML = `<p class="hint">Unchecked fields inherit the flow. Upstream bindings still supply their connected input fields.</p><label class="checkbox-label"><input type="checkbox" id="case-override-input" ${override.input !== undefined ? 'checked' : ''}><span>Override request input</span></label><textarea id="case-input" aria-label="Case request input JSON" class="code-input" rows="5" ${override.input === undefined ? 'disabled' : ''}>${escapeHtml(pretty(effective.input))}</textarea><label class="checkbox-label"><input type="checkbox" id="case-override-expect" ${override.expect !== undefined ? 'checked' : ''}><span>Override expected output</span></label><div class="field-pair"><label>HTTP status<input id="case-status" type="number" min="200" max="599" value="${effective.expect.status}" ${override.expect === undefined ? 'disabled' : ''}></label><label>Actual source<select id="case-source" ${override.expect === undefined ? 'disabled' : ''}><option value="">Either implementation</option><option value="real">Real service</option><option value="codex">Codex</option></select></label></div><label>Expected body fields<textarea id="case-body" class="code-input" rows="5" ${override.expect === undefined ? 'disabled' : ''}>${escapeHtml(pretty(effective.expect.body ?? {}))}</textarea></label><label>Implementation<select id="case-mode"><option value="">Inherit (${modeLabel(step.mode)})</option><option value="simulate">Codex</option><option value="real">Real service</option><option value="auto">Real → Codex</option></select></label><label>Simulation scenario<select id="case-scenario"><option value="">Inherit from flow</option><option value="__normal">Normal conditions</option>${Object.keys(component(step.component)?.definition.scenarios ?? {}).map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('')}</select></label>`;
  $('#case-source').value = effective.expect.source ?? ''; $('#case-mode').value = override.mode ?? ''; $('#case-scenario').value = override.scenario === null ? '__normal' : override.scenario ?? '';
  $('#case-override-input').onchange = () => {$('#case-input').disabled = !$('#case-override-input').checked;};
  $('#case-override-expect').onchange = () => {for (const id of ['case-status','case-source','case-body']) $(`#${id}`).disabled = !$('#case-override-expect').checked;};
}
function captureCaseStep() {
  const editor = state.caseEditor, override = {};
  if ($('#case-override-input').checked) override.input = objectJson($('#case-input').value, 'Case input');
  if ($('#case-override-expect').checked) {
    const status = Number($('#case-status').value); if (!Number.isInteger(status) || status < 200 || status > 599) throw new Error('Expected status must be from 200 to 599.');
    override.expect = {status, body: objectJson($('#case-body').value, 'Expected body'), ...($('#case-source').value ? {source: $('#case-source').value} : {})};
  }
  if ($('#case-mode').value) override.mode = $('#case-mode').value;
  if ($('#case-scenario').value) override.scenario = $('#case-scenario').value === '__normal' ? null : $('#case-scenario').value;
  if (Object.keys(override).length) editor.value.steps[editor.step] = override; else delete editor.value.steps[editor.step];
}
async function startTestRun() {
  if (state.busy) return;
  captureStep(); validateTestCases(state.workflow);
  if (!state.runtime) {openRuntime(); return;}
  if (state.suite?.state === 'running') throw new Error('Wait for the active test run or cancel it.');
  const flows = (state.workflow.testCases ?? []).filter(item => state.pendingCaseIds.includes(item.id)).map(item => flowForCase(state.workflow, item));
  if (!flows.length) throw new Error('Select at least one case.');
  const needsCodex = flows.some(flow => flow.steps.some(step => step.mode !== 'real'));
  if (needsCodex && (!ready() || !state.model)) {openRuntime(); throw new Error('Connect your account and choose a model before running simulations.');}
  state.busy = true; renderEnvironment();
  try {
    await transport.importWorkspace(bundle());
    state.suite = await transport.request('/test-runs', {method: 'POST', body: {caseIds: state.pendingCaseIds, ...(state.model ? {model: state.model} : {})}});
    $('#runtime-dialog').close(); renderBench(); $('#bench-dialog').showModal(); pollSuite();
  } finally {state.busy = false; renderEnvironment();}
}
function pollSuite() {
  clearTimeout(state.suitePolling); if (state.suite?.state !== 'running') return;
  state.suitePolling = setTimeout(async () => {
    try {state.suite = await transport.request(`/test-runs/${encodeURIComponent(state.suite.id)}`); renderBench(); pollSuite();}
    catch (error) {toast(`Could not refresh test results: ${error.message}`, true); state.suitePolling = setTimeout(pollSuite, 3000);}
  }, 1000);
}
function prepareTestRun(ids) {
  captureStep(); validateTestCases(state.workflow); state.pendingCaseIds = ids;
  $('#bench-dialog').close(); openRuntime();
}

function setupResponsiveInspector() {
  const dialog = document.createElement('dialog'); dialog.id = 'mobile-inspector-dialog'; dialog.className = 'utility-dialog mobile-inspector-dialog'; dialog.setAttribute('aria-label', 'Step configuration'); document.body.append(dialog);
  const mobile = matchMedia('(max-width: 950px)');
  const sync = () => {
    if (mobile.matches) dialog.append($('#inspector'));
    else {dialog.close(); $('#workspace').append($('#inspector'));}
    drawDependencies();
  };
  sync(); mobile.addEventListener('change', sync);
  dialog.addEventListener('close', () => {try {captureStep();} catch {captureInspectorDraft();}});
  const toggle = document.createElement('button'); toggle.id = 'toggle-library'; toggle.className = 'text-button'; toggle.textContent = 'Show'; toggle.setAttribute('aria-controls', 'component-library'); toggle.setAttribute('aria-expanded', 'false');
  $('.library .panel-heading').append(toggle); $('.library').classList.add('library-collapsed');
  toggle.onclick = () => {const collapsed = $('.library').classList.toggle('library-collapsed'); toggle.textContent = collapsed ? 'Show' : 'Hide'; toggle.setAttribute('aria-expanded', String(!collapsed));};
}
function openMobileInspector() {
  if (!matchMedia('(max-width: 950px)').matches) return;
  $('.library').classList.add('library-collapsed'); $('#toggle-library').textContent = 'Show'; $('#toggle-library').setAttribute('aria-expanded', 'false');
  if (!$('#mobile-inspector-dialog').open) $('#mobile-inspector-dialog').showModal();
}
let refreshingRuntime = false;
async function refreshRuntime() {
  if (!state.runtime || refreshingRuntime) return;
  refreshingRuntime = true;
  try {
    const auth = await transport.request('/auth'); state.runtime.auth = auth;
    try {state.models = await transport.request('/models');} catch {state.models = [];}
    if (!isCli() && !state.models.some(model => model.id === state.model)) state.model = '';
    if ($('#runtime-dialog').open) openRuntime();
  } catch (error) {toast(`Could not refresh your runtime: ${error.message}`, true);}
  finally {refreshingRuntime = false;}
}
function wireEvents() {
  setupResponsiveInspector();
  window.addEventListener('focus', refreshRuntime);
  document.addEventListener('visibilitychange', () => {if (!document.hidden) refreshRuntime();});
  $('#inspector').addEventListener('input', event => {if (event.target.matches('input,textarea,select')) captureInspectorDraft();});
  $('#inspector').addEventListener('keydown', event => {
    if (!event.target.matches('[role=tab]') || !['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 'step' : event.key === 'End' ? 'contract' : state.inspectorTab === 'step' ? 'contract' : 'step';
    action(() => {captureStep(); state.inspectorTab = next; renderInspector(); $(`#${next}-tab`).focus();});
  });
  $('#open-test-bench').onclick = () => action(() => {captureStep(); renderBench(); $('#bench-dialog').showModal();});
  $('#save-bench-runtime').onclick = () => action(async () => {captureStep(); validateTestCases(state.workflow); await transport.importWorkspace(bundle()); toast('Flow and test cases saved to runtime. Agents can now use them.');});
  $('#add-test-case').onclick = () => action(() => openCase());
  $('#run-all-cases').onclick = () => action(() => prepareTestRun((state.workflow.testCases ?? []).filter(item => item.enabled !== false).map(item => item.id)));
  $('#download-test-results').onclick = () => {if (state.suite) download(`xentropy-test-run-${state.suite.id}.json`, state.suite);};
  $('#cancel-test-run').onclick = () => action(async () => {await transport.request('/test-runs/cancel', {method: 'POST', body: {}}); toast('Test run cancellation requested.');});
  $('#case-step').onchange = () => {try {captureCaseStep(); state.caseEditor.step = $('#case-step').value; renderCaseStep();} catch (error) {$('#case-step').value = state.caseEditor.step; $('#case-error').hidden = false; $('#case-error').textContent = error.message;}};
  $('#case-form').onsubmit = event => {
    event.preventDefault();
    try {
      captureCaseStep(); const editor = state.caseEditor, value = editor.value;
      value.id = $('#case-id').value.trim(); value.name = $('#case-name').value.trim(); value.description = $('#case-description').value; value.enabled = $('#case-enabled').checked;
      if ($('#case-stop').value) value.stopAfterStep = $('#case-stop').value; else delete value.stopAfterStep;
      const cases = [...(state.workflow.testCases ?? [])], index = cases.findIndex(item => item.id === editor.originalId);
      if (index < 0) cases.push(value); else cases[index] = value;
      validateTestCases({...state.workflow, testCases: cases}); state.workflow.testCases = cases; saveDraft(); renderBench(); $('#case-dialog').close(); toast('Test case saved.');
    } catch (error) {$('#case-error').hidden = false; $('#case-error').textContent = error.message;}
  };

  document.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (button?.dataset.editCase) {action(() => openCase(button.dataset.editCase)); return;}
    if (button?.dataset.copyCase) {action(() => openCase(button.dataset.copyCase, true)); return;}
    if (button?.dataset.deleteCase) {state.workflow.testCases = (state.workflow.testCases ?? []).filter(item => item.id !== button.dataset.deleteCase); saveDraft(); renderBench(); return;}
    if (button?.dataset.runCase) {action(() => prepareTestRun([button.dataset.runCase])); return;}
    if (button?.dataset.caseTrace !== undefined) {state.run = state.suite.cases[Number(button.dataset.caseTrace)].run; renderRun(); $('#run-dialog').showModal(); return;}
    if (button?.dataset.close) { $(`#${button.dataset.close}`).close(); return; }
    if (button?.dataset.editComponent) { action(() => openComponent(button.dataset.editComponent)); return; }
    if (button?.dataset.addComponent) { action(() => addComponent(button.dataset.addComponent)); return; }
    if (button?.dataset.moveStep) { action(() => moveStep(button.dataset.moveStep, state.workflow.steps.findIndex(s => s.id === button.dataset.moveStep) + Number(button.dataset.direction))); return; }
    if (button?.dataset.removeStep) { action(() => removeStep(button.dataset.removeStep)); return; }
    if (button?.dataset.inspectorTab) { action(() => {captureStep(); state.inspectorTab = button.dataset.inspectorTab; renderInspector();}); return; }
    if (button?.dataset.stepMode) { action(() => {captureStep(); const step = currentStep(); step.mode = button.dataset.stepMode; if (step.mode !== 'simulate') delete step.scenario; saveDraft(); renderCanvas(); renderInspector();}); return; }
    if (button?.dataset.removeBinding !== undefined) { action(() => {captureStep(Number(button.dataset.removeBinding)); saveDraft(); renderCanvas(); renderInspector();}); return; }
    if (button?.id === 'add-binding') { action(addBinding); return; }
    const node = event.target.closest('[data-select-step]'); if (node && (!button || button.dataset.selectNode)) action(() => selectStep(node.dataset.selectStep));
    if (!event.target.closest('#workflow-menu') && !event.target.closest('#workflow-menu-button')) { $('#workflow-menu').hidden = true; $('#workflow-menu-button').setAttribute('aria-expanded', 'false'); }
  });
  $('#flow-canvas').addEventListener('keydown', event => {
    const node = event.target.closest('[data-select-step]');
    if (node && event.target === node && ['Enter',' '].includes(event.key)) { event.preventDefault(); action(() => selectStep(node.dataset.selectStep)); }
  });
  $('#inspector').addEventListener('change', event => {
    if (!event.target.matches('input,textarea,select')) return;
    action(() => {captureStep(); renderCanvas(); if (event.target.matches('[data-binding-step]')) renderInspector();});
  });
  $('#workflow-name').addEventListener('input', () => {state.workflow.name = $('#workflow-name').value; saveDraft(); clearValidation();});
  $('#component-search').addEventListener('input', event => {state.filter = event.target.value; renderLibrary();});
  $('#create-component').onclick = $('#create-component-bottom').onclick = () => action(() => openComponent());
  $('#component-form').addEventListener('submit', saveComponent);
  $('#document-select').addEventListener('change', event => action(() => {const next = event.target.value; captureDocument(); state.editor.path = next; renderDocuments();}));
  $('#document-name').addEventListener('change', () => action(() => {captureDocument(); renderDocuments();}));
  $('#add-document').onclick = () => action(() => {captureDocument(); let index = 2, name = 'context.md'; while (Object.hasOwn(state.editor.pkg.documents, name)) name = `context-${index++}.md`; state.editor.pkg.documents = {...state.editor.pkg.documents, [name]: ''}; state.editor.path = name; renderDocuments(); $('#document-name').focus();});
  $('#remove-document').onclick = () => action(() => {if (Object.keys(state.editor.pkg.documents).length <= 1) return; state.editor.pkg.documents = Object.fromEntries(Object.entries(state.editor.pkg.documents).filter(([name]) => name !== state.editor.path)); renderDocuments();});
  $('#upload-documents').onclick = () => $('#document-files').click();
  $('#document-files').onchange = event => action(async () => {try {await importDocuments([...event.target.files]);} finally {event.target.value = '';}});
  $('#export-workspace').onclick = $('#json-export').onclick = () => action(exportWorkspace);
  $('#import-workspace').onclick = () => $('#workspace-file').click();
  $('#workspace-file').onchange = event => action(async () => {
    try {
      const file = event.target.files[0]; if (!file) return; if (file.size > 1024 * 1024) throw new Error('Workspace files must be at most 1 MiB.');
      let data; try {data = JSON.parse(await file.text());} catch {throw new Error('The workspace file is not valid JSON.');}
      const imported = normalizeBundle(data); try {captureStep();} catch {captureInspectorDraft();} downloadBackupIfNeeded();
      state.inspectorDraft = null;
      state.components = imported.components; state.workflow = imported.workflow; state.selected = state.workflow.steps[0]?.id ?? null; state.inspectorTab = 'step';
      saveDraft(); render(); addUndoNotice(); toast('Workspace imported into this browser. Run flow syncs it to your connected runtime.');
    } finally {event.target.value = '';}
  });
  $('#validate-workflow').onclick = () => action(showValidation);
  $('#view-json').onclick = () => action(() => {captureStep(); $('#workflow-json').textContent = pretty(state.workflow); $('#json-dialog').showModal();});
  $('#runtime-help').onclick = () => action(openRuntime);
  $('#run-workflow').onclick = () => action(() => {state.pendingCaseIds = null;if (state.run?.state === 'running') {renderRun(); $('#run-dialog').showModal();} else openRuntime();});
  $('#workflow-menu-button').onclick = () => {const menu = $('#workflow-menu'); menu.hidden = !menu.hidden; $('#workflow-menu-button').setAttribute('aria-expanded', String(!menu.hidden));};
  $('#load-example').onclick = () => action(() => loadPreset('checkout'));
  $('#clear-flow').onclick = () => action(() => {try {captureStep();} catch {captureInspectorDraft();} downloadBackupIfNeeded(); state.inspectorDraft = null; state.workflow = {name: 'Untitled workflow', steps: []}; state.selected = null; saveDraft(); render(); $('#workflow-menu').hidden = true; addUndoNotice();});
  $('#download-run').onclick = () => {if (state.run) download(`xentropy-run-${state.run.id}.json`, state.run);};
  $('#cancel-run').onclick = () => action(async () => {if (state.hostedActive) {state.hostedController?.abort(); return;} await transport.cancelRun(); toast('Cancellation requested.');});
  document.addEventListener('dragstart', event => {
    const componentEl = event.target.closest('[data-drag-component]'), stepEl = event.target.closest('[data-drag-step]');
    if (!componentEl && !stepEl) return;
    try {captureStep();} catch (error) {event.preventDefault(); toast(error.message, true); return;}
    state.dragged = componentEl ? {type: 'component', id: componentEl.dataset.dragComponent} : {type: 'step', id: stepEl.dataset.dragStep};
    event.dataTransfer.effectAllowed = componentEl ? 'copy' : 'move'; event.dataTransfer.setData('application/x-xentropy', JSON.stringify(state.dragged));
    document.body.classList.add('dragging');
  });
  document.addEventListener('dragover', event => {
    const zone = event.target.closest('[data-drop-index]'); if (!zone || !state.dragged) return;
    event.preventDefault(); event.dataTransfer.dropEffect = state.dragged.type === 'component' ? 'copy' : 'move'; zone.classList.add('drag-over');
  });
  document.addEventListener('dragleave', event => {const zone = event.target.closest('[data-drop-index]'); if (zone && !zone.contains(event.relatedTarget)) zone.classList.remove('drag-over');});
  document.addEventListener('drop', event => {
    const zone = event.target.closest('[data-drop-index]'), dragged = state.dragged; if (!zone || !dragged) return;
    event.preventDefault(); document.body.classList.remove('dragging'); zone.classList.remove('drag-over'); state.dragged = null;
    action(() => {const target = Number(zone.dataset.dropIndex); if (dragged.type === 'component') addComponent(dragged.id, target); else {const index = state.workflow.steps.findIndex(s => s.id === dragged.id); moveStep(dragged.id, target > index ? target - 1 : target);}});
  });
  document.addEventListener('dragend', () => {state.dragged = null; document.body.classList.remove('dragging'); document.querySelectorAll('.drag-over').forEach(el => el.classList.remove('drag-over'));});
  window.addEventListener('resize', drawDependencies);
}

async function initialize() {
  wireEvents();
  const [runtimeResult, templatesResult] = await Promise.allSettled([
    (location.hostname === '127.0.0.1' ? transport.request('/bootstrap') : Promise.resolve(null)), fetch('/templates.json').then(response => {if (!response.ok) throw new Error('Templates unavailable.'); return response.json();})
  ]);
  if (runtimeResult.status === 'fulfilled' && Array.isArray(runtimeResult.value?.components)) state.runtime = runtimeResult.value;
  if (templatesResult.status === 'fulfilled' && Array.isArray(templatesResult.value.components)) state.templates = templatesResult.value;
  if (!state.runtime) {
    try {
      const capabilities = await hostedRequest('capabilities', {signal: AbortSignal.timeout(8000)});
      state.hosted = isObject(capabilities) && capabilities.available === true ? capabilities : {available: false};
    } catch {state.hosted = {available: false};}
    try {
      const savedSession = JSON.parse(sessionStorage.getItem(hostedSessionKey) ?? 'null');
      if (state.hosted.available && typeof savedSession?.token === 'string' && typeof savedSession?.id === 'string' && Number(savedSession.expires) > Date.now()) state.hostedSession = savedSession;
      else clearHostedSession();
    } catch {clearHostedSession();}
  }
  const initial = state.runtime ?? state.templates;
  state.components = clone(initial?.components ?? []);
  if (state.templates) for (const pkg of state.templates.components) if (!component(pkg.definition.id)) state.components.push(clone(pkg));
  state.workflow = clone(initial?.workflow ?? {name: 'Untitled workflow', steps: []});
  let recovered = false;
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (saved?.workspace) {
      const draft = normalizeBundle(saved.workspace); state.workflow = draft.workflow;
      // Newly available templates are added without overwriting authored contracts.
      const existing = state.components; state.components = draft.components;
      for (const pkg of existing) if (!component(pkg.definition.id)) state.components.push(pkg);
      state.model = typeof saved.model === 'string' ? saved.model : '';
      if (isObject(saved.inspectorDraft) && draft.workflow.steps.some(step => step.id === saved.inspectorDraft.stepId)) state.inspectorDraft = saved.inspectorDraft;
      recovered = true;
    }
  } catch {toast('The previous browser draft could not be loaded. Import a workspace backup to restore it.', true);}
  if (state.runtime) {
    try {state.models = await transport.request('/models');} catch {state.models = [];}
    if (!state.model) state.model = isCli() ? state.runtime.runtime.model ?? 'codex-default' : '';
    state.run = state.runtime.runs?.[0] ?? null; state.suite = state.runtime.testRuns?.[0] ?? null;
  }
  state.selected = state.inspectorDraft?.stepId ?? state.workflow.steps[0]?.id ?? null;
  render(); saveDraft();
  $('#save-state').textContent = state.storageAvailable ? recovered ? 'Draft restored · saved locally' : 'Draft saved on this device' : 'Export to keep this draft';
  if (state.run?.state === 'running') pollRun();
  if (state.suite?.state === 'running') pollSuite();
}
initialize().catch(error => {$('#workspace').setAttribute('aria-busy', 'false'); toast(`Could not open the workspace: ${error.message}`, true);});
