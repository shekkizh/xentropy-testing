const $ = id => document.getElementById(id);
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pretty = value => JSON.stringify(value, null, 2);
let evidence, runIndex = 0, stepIndex = 0;
const testQuestions = {
  normal: 'Do stock, pricing, and shipping combine into the right quote?',
  'carrier-outage': 'What does shipping return when the carrier is unavailable?',
  'stock-shortage': 'Does shipping reject a request that exceeds available stock?',
  'inventory-fallback': 'Can we test the quote while the inventory service is offline?',
  'all-simulated': 'Can we test the quote before any real service is available?',
  'document-pipeline': 'Does the document reference reach the final queue step?'
};
function outcomeSummary(run) {
  const quote = run.steps.checkout?.body;
  const total = quote && Number.isFinite(quote.totalCents)
    ? new Intl.NumberFormat('en-US', {style: 'currency', currency: quote.currency}).format(quote.totalCents / 100)
    : null;
  switch (run.id) {
    case 'normal': return `Real inventory feeds simulated pricing and shipping. Simulated checkout combines their results into a ${total} quote.`;
    case 'carrier-outage': return `Shipping returned HTTP ${run.steps.shipping.status}: ${run.steps.shipping.body.error}. This case ends at the expected shipping error; checkout was not invoked.`;
    case 'stock-shortage': return `Inventory reported ${run.steps.inventory.body.available} units available for ${run.inputs.inventory.quantity} requested. Shipping returned HTTP ${run.steps.shipping.status}: ${run.steps.shipping.body.error}. This case ends before checkout.`;
    case 'inventory-fallback': return `The real inventory service was offline. An explicitly enabled fallback simulated inventory, and the flow still produced a ${total} quote. The trace identifies the fallback.`;
    case 'all-simulated': return `All four services were simulated. Their connected results produced a ${total} quote, with no real service running.`;
    case 'document-pipeline': return 'The document reference passed through upload, event, processing, and queue steps. All four responses were simulated; no cloud resources were created.';
    default: return run.description;
  }
}
function render() {
  const run = evidence.runs[runIndex];
  const steps = run.workflow.steps;
  const step = steps[stepIndex];
  const result = run.steps[step.id];
  const component = evidence.components[step.component];
  $('cases').innerHTML = evidence.runs.map((r, i) => `<button class="case ${i===runIndex?'active':''}" data-case="${i}" aria-pressed="${i===runIndex}">${escape(r.label)}</button>`).join('');
  $('run-name').textContent = run.label;
  $('run-result').textContent = 'ASSERTIONS PASSED ✓';
  $('outcome-question').textContent = testQuestions[run.id] ?? run.label;
  $('outcome-answer').textContent = outcomeSummary(run);
  document.querySelector('.run-outcome').hidden = false;
  $('graph').innerHTML = steps.map((s,i) => {
    const r = run.steps[s.id];
    const upstream = [...new Set(Object.values(s.bindings??{}).map(b=>b.step))];
    return `${i?`<div class="connector"><span>${escape(upstream.length?'from '+upstream.join(' + '):'next step')}</span></div>`:''}<button class="node ${i===stepIndex?'active':''}" data-step="${i}" aria-label="Inspect ${escape(s.id)}" aria-pressed="${i===stepIndex}"><span class="node-top"><span class="node-title">${String(i+1).padStart(2,'0')} &nbsp; ${escape(s.component)}</span><span class="source ${r.trace.source==='codex'?'codex':''}">${r.trace.source==='codex'?'SIMULATED':'REAL SERVICE'}</span></span><span class="node-sub">${escape(evidence.components[s.component].definition.operation.path)}${r.trace.fallbackReason?' · FALLBACK':''}<br>${escape(upstream.length?'Uses results from '+upstream.join(', '):'Workflow request input')}</span></button>`;
  }).join('');
  $('step-label').textContent = `STEP ${String(stepIndex+1).padStart(2,'0')} / ${steps.length}`;
  $('step-title').textContent = step.component;
  $('step-description').textContent = component.definition.description;
  $('step-source').textContent = result.trace.source==='codex'?'SIMULATED · CODEX':'REAL SERVICE · HTTP';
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
  $('evidence-note').textContent = `Recorded ${new Date(evidence.generatedAt).toLocaleDateString(undefined,{year:'numeric',month:'short',day:'numeric'})} · ${evidence.runs.length} examples. These are saved execution traces, not a live run. Passing checks apply to these cases.`;
  render();
} catch(error) {
  $('evidence-note').textContent = error.message + ' Open the flow builder to create a workflow.';
}
