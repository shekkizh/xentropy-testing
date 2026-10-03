const $ = selector => document.querySelector(selector);
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
const pretty = value => JSON.stringify(value, null, 2);
let state, view = 'workflow', selected = 0, selectedRun, model = '', polling, toastTimer;
let workflow;
async function api(path, options = {}) {
  const response = await fetch(`/api${path}`, { ...options, headers: { 'content-type':'application/json', 'x-xentropy-csrf':state?.csrf ?? '', ...options.headers }, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? 'Request failed.');
  return body;
}
function toast(text, error = false) { const el = $('#toast'); el.textContent = text; el.className = error ? 'error' : ''; el.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => el.hidden = true, 6500); }
async function action(work) { try { await work(); } catch (e) { toast(e.message, true); } }
const connected = () => state.auth.accounts.find(a => a.id === state.auth.active && a.connected && a.planAuthorized);
const running = () => state.runs.some(r => r.state === 'running');
const component = id => state.components.find(c => c.definition.id === id);
const sourceLabel = mode => ({ real:'REAL SOFTWARE', simulate:'CODEX', auto:'REAL → CODEX' }[mode]);
const modeClass = mode => ({real:'',simulate:'codex',auto:'auto'}[mode]);
function heading(eyebrow, title, subtitle, actions = '') { return `<div class="page-heading"><div><span class="eyebrow">${eyebrow}</span><h1>${title}</h1><p>${subtitle}</p></div><div class="button-row">${actions}</div></div>`; }
function render() {
  $('#page-title').textContent = { workflow:'Workflow lab', components:'Components', runs:'Run history', settings:'Account & usage' }[view];
  document.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  $('#account-label').textContent = connected()?.email ?? 'Connect your account';
  $('#content').innerHTML = ({workflow:workflowView,components:componentsView,runs:runsView,settings:settingsView}[view])();
  wire();
}
function workflowView() {
  const step = workflow.steps[selected];
  const totalPassed = state.runs.filter(r => r.state === 'passed').length;
  return heading('DESIGN / CONNECT / VERIFY', 'Test the whole system.', 'Chain real software and Codex components. Explore what happens when dependencies change.', '<button id="export-workflow" class="button secondary">↓ Export JSON</button><button id="save-workflow" class="button secondary">Save workflow</button>') +
  `<div class="stats"><div class="stat"><span class="stat-icon">▦</span><div><strong>${state.components.length.toString().padStart(2,'0')}</strong><small>Available components</small></div></div><div class="stat"><span class="stat-icon">✓</span><div><strong>${totalPassed.toString().padStart(2,'0')}</strong><small>Passed workflows / ${state.runs.length} runs</small></div></div><div class="stat"><span class="stat-icon">◉</span><div><strong class="small-value">${state.demo.running?'Inventory online':'Inventory stopped'}</strong><small>Actual HTTP service · <button class="json-toggle" id="demo-toggle">${state.demo.running?'Stop service':'Start service'}</button></small></div></div></div>
  <div class="experiment-picker"><label for="experiment">STARTER EXPERIMENT</label><select id="experiment"><option value="">Choose a case…</option><option value="normal">Available stock → shipping quote</option><option value="outage">Carrier outage → Codex-generated failure</option><option value="stock">Insufficient stock → conflict</option><option value="fallback">Stopped inventory → Codex fallback</option></select><span>Loads the inventory + shipping example</span></div><div class="lab"><section class="panel"><div class="panel-header"><input class="workflow-name" id="workflow-name" aria-label="Workflow name" value="${escape(workflow.name)}"><span class="tagline"><span></span>${workflow.steps.length} STEPS</span></div><div class="canvas"><div class="flow-start">REQUEST INPUT</div><div class="connector"></div>${workflow.steps.map((s,i) => `<button class="node ${i===selected?'selected':''}" data-node="${i}" aria-label="Edit ${escape(s.id)}"><div class="node-top"><span class="node-symbol ${s.mode==='simulate'?'ai':''}">${s.mode==='simulate'?'✧':'▤'}</span><div><span class="node-title">${escape(s.component)}</span><small>${escape(component(s.component)?.definition.operation.name ?? s.id)}</small></div><span class="badge ${modeClass(s.mode)}">${sourceLabel(s.mode)}</span></div><div class="node-bottom"><span>${Object.keys(s.bindings??{}).length?Object.keys(s.bindings).length+' bound fields':'Request parameters'}</span><span>${s.scenario?escape(s.scenario):'Normal conditions'} ↗</span></div></button><div class="connector"></div>`).join('')}<span class="flow-end">✓ &nbsp; Verify response assertions</span><div class="canvas-actions"><select id="add-component" aria-label="Component to add">${state.components.map(c => `<option value="${escape(c.definition.id)}">${escape(c.definition.id)}</option>`).join('')}</select><button id="add-step" class="button secondary">＋ Add step</button></div></div><div class="run-bar"><select id="model" aria-label="Codex model"><option value="">${connected()?'Select a model':'Connect ChatGPT to choose model'}</option>${(state.models??[]).map(m=>`<option value="${escape(m.id)}" ${m.id===model?'selected':''}>${escape(m.name)}</option>`).join('')}</select><div class="button-row">${running()?'<button id="cancel-run" class="button danger">Cancel run</button>':'<button id="run-workflow" class="button primary">▶ &nbsp; Run workflow</button>'}</div></div></section>
  <section class="panel inspector">${step?inspector(step):'<div class="empty">Add a component to get started.</div>'}</section></div>
  ${!connected()?'<div class="callout"><span class="callout-icon">✧</span><p><strong>Your tests. Your ChatGPT plan.</strong><br>Connect your account to run live Codex simulations. Every response comes from the model.</p><button data-signin class="button secondary">Continue with ChatGPT ↗</button></div>':''}
  <div class="section-heading"><h2>Latest execution</h2><button data-view="runs" class="button ghost">View all runs →</button></div>${state.runs.length?runSummary(state.runs[0])+runDetail(state.runs[0]):'<div class="panel empty"><strong>The first run starts here.</strong>Build your workflow, connect ChatGPT, and inspect every response.</div>'}`;
}
function inspector(s) {
  const c = component(s.component);
  return `<div class="inspector-intro"><div><span class="eyebrow">STEP ${String(selected+1).padStart(2,'0')}</span><h2>${escape(s.component)}</h2></div><div class="button-row"><button id="step-up" class="icon-button" aria-label="Move step up">↑</button><button id="step-down" class="icon-button" aria-label="Move step down">↓</button><button id="remove-step" class="icon-button" aria-label="Remove step">×</button></div></div><span class="hint">${escape(c?.definition.description)}</span><label>Step ID<input id="step-id" value="${escape(s.id)}"></label><label>Execution mode<select id="step-mode"><option value="real" ${s.mode==='real'?'selected':''}>Real software</option><option value="simulate" ${s.mode==='simulate'?'selected':''}>Codex simulation</option><option value="auto" ${s.mode==='auto'?'selected':''}>Real, with Codex fallback</option></select></label><label>Simulation conditions<select id="step-scenario" ${s.mode!=='simulate'?'disabled':''}><option value="">Normal conditions</option>${Object.keys(c?.definition.scenarios??{}).map(k=>`<option value="${escape(k)}" ${s.scenario===k?'selected':''}>${escape(k)}</option>`).join('')}</select></label><label>Input parameters<textarea id="step-input" rows="4" spellcheck="false">${escape(pretty(s.input))}</textarea></label><label>Bindings from previous steps<textarea id="step-bindings" rows="4" spellcheck="false">${escape(pretty(s.bindings??{}))}</textarea><span class="hint">{"field": {"step": "earlier-id", "field": "response-field"}}</span></label><label>Expected response<textarea id="step-expect" rows="5" spellcheck="false">${escape(pretty(s.expect))}</textarea><span class="hint">Assertions are never included in the Codex prompt.</span></label>`;
}
function componentsView() {
  return heading('THE BUILDING BLOCKS','Component library.','Define behavior with contracts and context. Expose the same interface through software or Codex.', '<button id="new-component" class="button primary">＋ New component</button>')+
  `<div class="components-grid">${state.components.map(c=>`<section class="panel component-card"><div class="component-card-top"><span class="node-symbol">▦</span><span class="badge ${c.definition.real?'':'codex'}">${c.definition.real?'REAL + CODEX':'CODEX'}</span></div><h2>${escape(c.definition.id)}</h2><p>${escape(c.definition.description)}</p><div class="component-endpoint"><b>POST</b>${escape(c.definition.operation.path)}</div><div class="component-meta"><span>v${escape(c.definition.version)}</span><span>${Object.keys(c.documents).length} context files</span><span>${Object.keys(c.definition.scenarios??{}).length} scenarios</span></div><button class="button secondary" data-edit-component="${escape(c.definition.id)}">Edit contract & context →</button></section>`).join('')}</div><div class="callout"><span class="callout-icon">↔</span><p><strong>One contract, two implementations.</strong><br>Choose real, Codex, or automatic fallback per workflow step. Actual status and source are captured in the trace.</p></div>`;
}
function runSummary(r) { return `<button class="panel run-item" data-run="${r.id}"><span class="badge ${r.state}">${r.state.toUpperCase()}</span><span class="run-title">${escape(r.name)}<small>${r.workflow.steps.length} steps · ${escape(r.model??'Real software only')}</small></span><span class="run-time">${escape(new Date(r.startedAt).toLocaleString())}</span><span>↗</span></button>`; }
function runDetail(r) {
  return `<div class="panel run-detail"><div class="panel-header"><h3>Execution trace</h3><button class="button ghost" data-export-run="${r.id}">↓ Download trace</button></div><div class="timeline">${r.error?`<div class="error-box">${escape(r.error)}</div>`:''}${r.workflow.steps.map(s=>{const st=r.steps[s.id]??{state:'pending'},result=st.result;return `<div class="trace-step ${st.state}"><div class="trace-title"><span>${escape(s.id)} <span class="subtle">/ ${escape(s.component)}</span></span><span class="badge ${st.state}">${st.state.toUpperCase()}</span></div>${result?`<div class="trace-meta">HTTP ${result.status} · ${escape(result.trace.source)} · ${escape(result.trace.durationMs)} ms${result.trace.fallbackReason?' · Fallback: '+escape(result.trace.fallbackReason):''}<br>Revision ${escape(result.trace.revision)}${result.trace.execution?.model?'<br>Model '+escape(result.trace.execution.model):''}</div><pre class="trace-body">${escape(pretty(result.body))}</pre>`:`<span class="hint">${st.state==='running'?'Waiting for the component to complete…':st.state==='pending'?'Not executed.':'See the run error above.'}</span>`}</div>`}).join('')}</div></div>`;
}
function runsView() {
  const chosen = state.runs.find(r=>r.id===selectedRun) ?? state.runs[0];
  return heading('OBSERVE / COMPARE / UNDERSTAND','Every run tells a story.','Inspect actual responses, component revisions, assertion failures, and fallback decisions.')+
  (state.runs.length?`<div class="panel">${state.runs.map(runSummary).join('')}</div>${runDetail(chosen)}`:'<div class="panel empty"><strong>No runs yet.</strong>Your live workflow executions will appear here.</div>');
}
function settingsView() {
  return heading('YOUR ACCOUNT / YOUR USAGE','Bring your ChatGPT plan.','Authorize Xentropy to use your plan for eligible requests. Signing in and granting plan usage are separate permissions.')+
  `<div class="settings-grid"><section class="panel settings-card"><span class="eyebrow">CHATGPT CONNECTION</span><h2>Your accounts</h2><p>Choose an account for new runs. Each registration keeps its own credentials and workspace.</p>${state.auth.accounts.map(a=>`<div class="account-row"><span class="avatar">${escape(a.email[0]?.toUpperCase())}</span><div>${escape(a.email)}<small>${escape(a.id.slice(-10))} · ${a.connected?'Connected':'Signed out'}</small></div>${state.auth.active===a.id?'<span class="badge">ACTIVE</span>':`<button data-select-account="${escape(a.id)}" class="button ghost">Use</button>`}<button data-reconnect="${escape(a.id)}" class="icon-button" aria-label="Reconnect account">↗</button>${a.connected?`<button data-logout="${escape(a.id)}" class="icon-button" aria-label="Sign out">×</button>`:''}</div>`).join('')}<button data-signin class="button primary">Continue with ChatGPT ↗</button><p class="hint">A browser opens to OpenAI. Review “Use your ChatGPT plan” before continuing. Xentropy never asks for your password.</p><a class="usage-link" href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">Manage usage and app limits in ChatGPT ↗</a></section><section class="panel settings-card"><span class="eyebrow">HOW IT WORKS</span><h2>Local control. Live inference.</h2><ul class="settings-list"><li>Tokens are stored on this machine with restricted permissions.</li><li>Each Codex invocation runs in a separate process using the selected account.</li><li>Component context is sent to Codex when a simulation runs.</li><li>Plan usage shares your existing limits; it adds no new allowance.</li><li>Failed sign-in or exhausted usage never switches to a canned response.</li></ul><p>Use this local app on the same machine as your browser. For a remote machine, forward the platform port to the same local port before sign-in.</p><a class="usage-link" href="https://developers.openai.com/siwc/token-sharing-open-source" target="_blank" rel="noreferrer">Sign in with ChatGPT documentation ↗</a></section></div>`;
}
function capture() {
  if (view!=='workflow') return;
  workflow.name = $('#workflow-name')?.value ?? workflow.name;
  const s = workflow.steps[selected]; if (!s || !$('#step-id')) return;
  const newId = $('#step-id').value.trim();
  // Parse before mutating so an invalid editor cannot partially change the workflow.
  const input = JSON.parse($('#step-input').value), bindings = JSON.parse($('#step-bindings').value), expect = JSON.parse($('#step-expect').value);
  if (newId!==s.id) for (const step of workflow.steps) for (const binding of Object.values(step.bindings??{})) if (binding.step===s.id) binding.step=newId;
  Object.assign(s,{id:newId,input,bindings,expect,mode:$('#step-mode').value});
  if ($('#step-scenario').value && s.mode==='simulate') s.scenario=$('#step-scenario').value; else delete s.scenario;
}
function switchView(next) { action(async()=>{capture();view=next;render();}); }
function download(name,value) { const link=document.createElement('a');const url=URL.createObjectURL(new Blob([pretty(value)],{type:'application/json'}));link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000); }
async function refreshModels() { if (!connected()) { state.models=[];model='';return; } try {state.models=await api('/models');if (!state.models.some(m=>m.id===model)) model=state.models[0]?.id??'';}catch(e){toast(e.message,true);} }
function openEditor(id) {
  const c=id?component(id):{definition:{id:'new-component',version:'1.0.0',description:'Describe the component behavior.',context:['spec.md'],operation:{name:'run',path:'/component/run',inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false},responses:{'200':{type:'object',properties:{result:{type:'string'}},required:['result'],additionalProperties:false}}}},documents:{'spec.md':'Define the rules for computing the response from the request.'}};
  $('#dialog-title').textContent=id?`Edit ${id}`:'New component';$('#definition-editor').value=pretty(c.definition);$('#documents-editor').value=pretty(c.documents);$('#component-dialog').showModal();
}
function wire() {
  document.querySelectorAll('[data-view]').forEach(el=>el.onclick=()=>switchView(el.dataset.view));
  document.querySelectorAll('[data-signin]').forEach(el=>el.onclick=()=>action(async()=>{capture();const r=await api('/auth/start',{method:'POST',body:{}});window.location.assign(r.url);}));
  document.querySelectorAll('[data-reconnect]').forEach(el=>el.onclick=()=>action(async()=>{const r=await api('/auth/start',{method:'POST',body:{account:el.dataset.reconnect}});window.location.assign(r.url);}));
  document.querySelectorAll('[data-select-account]').forEach(el=>el.onclick=()=>action(async()=>{state.auth=await api('/auth/select',{method:'POST',body:{account:el.dataset.selectAccount}});await refreshModels();render();}));
  document.querySelectorAll('[data-logout]').forEach(el=>el.onclick=()=>action(async()=>{const r=await api('/auth/logout',{method:'POST',body:{account:el.dataset.logout}});state.auth=await api('/auth');await refreshModels();toast(r.message);render();}));
  document.querySelectorAll('[data-node]').forEach(el=>el.onclick=()=>action(async()=>{capture();selected=Number(el.dataset.node);render();}));
  document.querySelectorAll('[data-run]').forEach(el=>el.onclick=()=>{selectedRun=el.dataset.run;view='runs';render();});
  document.querySelectorAll('[data-export-run]').forEach(el=>el.onclick=()=>download(`xentropy-run-${el.dataset.exportRun}.json`,state.runs.find(r=>r.id===el.dataset.exportRun)));
  document.querySelectorAll('[data-edit-component]').forEach(el=>el.onclick=()=>openEditor(el.dataset.editComponent));
  const on=(id,fn)=>{const el=$(id);if(el)el.onclick=()=>action(fn);};
  on('#new-component',async()=>openEditor());
  on('#save-workflow',async()=>{capture();await api('/workflow',{method:'PUT',body:workflow});toast('Workflow saved.');});
  on('#export-workflow',async()=>{capture();download('xentropy-workflow.json',workflow);});
  on('#add-step',async()=>{capture();const id=$('#add-component').value;const c=component(id);let stepId=id;let n=2;while(workflow.steps.some(s=>s.id===stepId))stepId=id+'-'+n++;workflow.steps.push({id:stepId,component:id,mode:'simulate',input:{},expect:{status:Number(Object.keys(c.definition.operation.responses)[0]),source:'codex'}});selected=workflow.steps.length-1;render();});
  on('#remove-step',async()=>{capture();workflow.steps.splice(selected,1);selected=Math.max(0,selected-1);render();});
  for(const [id,delta]of [['#step-up',-1],['#step-down',1]])on(id,async()=>{capture();const next=selected+delta;if(next<0||next>=workflow.steps.length)return;[workflow.steps[selected],workflow.steps[next]]=[workflow.steps[next],workflow.steps[selected]];selected=next;render();});
  if($('#step-mode'))$('#step-mode').onchange=()=>action(async()=>{capture();render();});
  if($('#step-scenario'))$('#step-scenario').onchange=()=>action(async()=>{capture();render();});
  if($('#model'))$('#model').onchange=()=>model=$('#model').value;
  if($('#experiment'))$('#experiment').onchange=()=>action(async()=>{
    const choice=$('#experiment').value;if(!choice)return;capture();
    workflow={name:'Real inventory → Codex shipping',steps:[
      {id:'inventory',component:'inventory',mode:'real',input:{sku:'WIDGET-1',quantity:2},expect:{status:200,source:'real',body:{sku:'WIDGET-1',available:12,fulfillable:true}}},
      {id:'shipping',component:'shipping',mode:'simulate',input:{quantity:2},bindings:{sku:{step:'inventory',field:'sku'},fulfillable:{step:'inventory',field:'fulfillable'}},expect:{status:200,source:'codex',body:{sku:'WIDGET-1',shippingCents:700,currency:'USD'}}}
    ]};
    if(choice==='outage'){workflow.name='Carrier outage';workflow.steps[1].scenario='carrier_outage';workflow.steps[1].expect={status:503,source:'codex',body:{error:'shipping_unavailable'}};}
    if(choice==='stock'){workflow.name='Insufficient inventory';workflow.steps[0].input.quantity=20;workflow.steps[0].expect.body.fulfillable=false;workflow.steps[1].input.quantity=20;workflow.steps[1].expect={status:409,source:'codex',body:{error:'insufficient_inventory'}};}
    if(choice==='fallback'){workflow.name='Stopped inventory → Codex fallback';workflow.steps[0].mode='auto';workflow.steps[0].expect.source='codex';}
    selected=0;render();toast(choice==='fallback'?'Stop the inventory service, then run this workflow.':'Experiment loaded. Save or run when ready.');
  });
  on('#demo-toggle',async()=>{capture();state.demo=await api('/demo',{method:'POST',body:{running:!state.demo.running}});toast(state.demo.running?'Real inventory service started.':'Real inventory stopped. Use auto mode to exercise Codex fallback.');render();});
  on('#run-workflow',async()=>{capture();await api('/workflow',{method:'PUT',body:workflow});const run=await api('/runs',{method:'POST',body:{model,workflow}});state.runs.unshift(run);render();startPolling();});
  on('#cancel-run',async()=>{await api('/runs/cancel',{method:'POST',body:{}});toast('Cancelling the run…');});
}
function startPolling(){clearInterval(polling);polling=setInterval(async()=>{try{state.runs=await api('/runs');if(view==='runs')render();else if(view==='workflow'){const panel=$('.run-detail');if(panel&&state.runs[0]){panel.outerHTML=runDetail(state.runs[0]);wire();}if(!running()){try{capture();}catch{}render();}}if(!running())clearInterval(polling);}catch{clearInterval(polling);toast('Lost connection to the local platform.',true);}},1200);}
$('#account-button').onclick=()=>switchView('settings');
$('#close-dialog').onclick=()=>$('#component-dialog').close();
$('#component-form').onsubmit=e=>{e.preventDefault();action(async()=>{const pkg={definition:JSON.parse($('#definition-editor').value),documents:JSON.parse($('#documents-editor').value)};await api('/components',{method:'POST',body:pkg});state.components=await api('/components');$('#component-dialog').close();toast('Component saved and contract validated.');render();});};
$('#context-files').onchange=()=>action(async()=>{const docs=JSON.parse($('#documents-editor').value);const definition=JSON.parse($('#definition-editor').value);for(const file of $('#context-files').files){if(file.size>256*1024)throw new Error('Select text files smaller than 256 KiB.');docs[file.name]=await file.text();if(!definition.context.includes(file.name))definition.context.push(file.name);}$('#documents-editor').value=pretty(docs);$('#definition-editor').value=pretty(definition);$('#context-files').value='';});
try{state=await api('/bootstrap');workflow=structuredClone(state.workflow);render();const query=new URLSearchParams(location.search);if(query.has('auth_error'))toast('Sign-in did not complete. Try again and allow ChatGPT plan usage.',true);if(query.has('connected'))toast('ChatGPT connected. Your plan is ready for eligible requests.');history.replaceState(null,'','/');await refreshModels();render();if(running())startPolling();}catch(e){$('#content').innerHTML=`<div class="error-state">${escape(e.message)}</div>`;}
