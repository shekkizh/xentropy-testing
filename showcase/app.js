const $ = id => document.getElementById(id);
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pretty = value => JSON.stringify(value, null, 2);
let evidence, runIndex = 0, stepIndex = 0;
function render() {
  const run = evidence.runs[runIndex];
  const steps = run.workflow.steps;
  const step = steps[stepIndex];
  const result = run.steps[step.id];
  const component = evidence.components[step.component];
  $('cases').innerHTML = evidence.runs.map((r, i) => `<button class="case ${i===runIndex?'active':''}" data-case="${i}" aria-pressed="${i===runIndex}">${escape(r.label)}</button>`).join('');
  $('run-name').textContent = run.label;
  $('run-result').textContent = 'ASSERTIONS PASSED ✓';
  $('run-description').textContent = run.description;
  $('graph').innerHTML = steps.map((s,i) => {
    const r = run.steps[s.id];
    const upstream = [...new Set(Object.values(s.bindings??{}).map(b=>b.step))];
    return `${i?`<div class="connector"><span>${escape(upstream.length?'from '+upstream.join(' + '):'next step')}</span></div>`:''}<button class="node ${i===stepIndex?'active':''}" data-step="${i}" aria-label="Inspect ${escape(s.id)}" aria-pressed="${i===stepIndex}"><span class="node-top"><span class="node-title">${String(i+1).padStart(2,'0')} &nbsp; ${escape(s.component)}</span><span class="source ${r.trace.source==='codex'?'codex':''}">${r.trace.source==='codex'?'CODEX':'REAL HTTP'}</span></span><span class="node-sub">${escape(evidence.components[s.component].definition.operation.path)}${r.trace.fallbackReason?' · FALLBACK':''}<br>${escape(upstream.length?'Depends on '+upstream.join(', '):'Workflow request input')}</span></button>`;
  }).join('');
  $('step-label').textContent = `STEP ${String(stepIndex+1).padStart(2,'0')} / ${steps.length}`;
  $('step-title').textContent = step.component;
  $('step-description').textContent = component.definition.description;
  $('step-source').textContent = result.trace.source==='codex'?'CODEX · RECORDED':'HTTP · RECORDED';
  $('step-source').className = `source ${result.trace.source==='codex'?'codex':''}`;
  $('step-meta').textContent = `${result.trace.durationMs} ms · revision ${result.trace.revision.slice(0,12)} · ${result.trace.execution?.model??'configured Codex default'}`;
  if(result.trace.source==='real') $('step-meta').textContent = `${result.trace.durationMs} ms · revision ${result.trace.revision.slice(0,12)}`;
  $('step-input').textContent = pretty(run.inputs[step.id]);
  $('step-output').textContent = pretty(result.body);
  $('step-status').textContent = `HTTP ${result.status}`;
  $('fallback-note').hidden = !result.trace.fallbackReason;
  $('fallback-note').textContent = `Real service failed: ${result.trace.fallbackReason}. Codex simulated this step from its contract and context.`;
  $('context-details').innerHTML = `<details><summary>component.json</summary><pre>${escape(pretty(component.definition))}</pre></details>${component.runtimeRoutingRedacted?`<p>${escape(evidence.revisionNote)}</p>`:""}` + component.documents.map(d=>`<details><summary>${escape(d.path)}</summary><pre>${escape(d.text)}</pre></details>`).join('');
  document.querySelectorAll('[data-case]').forEach(el=>el.onclick=()=>{runIndex=Number(el.dataset.case);stepIndex=0;render();document.querySelector(`[data-case="${runIndex}"]`).focus();});
  document.querySelectorAll('[data-step]').forEach(el=>el.onclick=()=>{stepIndex=Number(el.dataset.step);render();document.querySelector(`[data-step="${stepIndex}"]`).focus();if(matchMedia('(max-width:720px)').matches) $('step-title').scrollIntoView({block:'start',behavior:matchMedia('(prefers-reduced-motion:reduce)').matches?'instant':'smooth'});});
}
try {
  const response = await fetch('/evidence.json');
  if(!response.ok) throw new Error('Execution evidence is unavailable.');
  evidence = await response.json();
  if(!evidence.verified || !evidence.runs.length) throw new Error('No verified execution evidence yet.');
  $('evidence-note').textContent = `Verified ${new Date(evidence.generatedAt).toLocaleDateString(undefined,{year:'numeric',month:'short',day:'numeric'})} · ${evidence.runs.length} recorded workflows · no new model invocation. Passing assertions apply to these displayed cases.`;
  render();
} catch(error) {
  $('evidence-note').textContent = error.message + ' Open the flow builder to create a workflow.';
}
