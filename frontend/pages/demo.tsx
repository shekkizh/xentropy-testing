import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, CheckCircle2, ChevronRight, Circle, FileJson, Layers3, LoaderCircle, Play, RotateCcw, Truck, Workflow, XCircle } from 'lucide-react';
import { Button } from '../components/ui/button';
import { Badge } from '../components/ui/badge';
import { Card, CardContent } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import { scenarios, simulateCheckout, money, type Delivery, type ScenarioId, type StepId } from '../demo/checkout';
import '../product.css';

export default function DemoPage() {
  const [scenario, setScenario] = useState<ScenarioId>('ready');
  const [quantity, setQuantity] = useState('2');
  const [delivery, setDelivery] = useState<Delivery>('standard');
  const [result, setResult] = useState(() => simulateCheckout('ready', 2, 'standard'));
  const [selected, setSelected] = useState<StepId>('checkout');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(4);
  const [hasRun, setHasRun] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => () => { if (timer.current) clearInterval(timer.current); }, []);
  const numericQuantity = Number(quantity);
  const valid = Number.isInteger(numericQuantity) && numericQuantity >= 1 && numericQuantity <= 20;
  const changed = scenario !== result.scenario || numericQuantity !== result.quantity || delivery !== result.delivery;
  const step = result.steps.find(item => item.id === selected)!;
  const chooseScenario = (id: ScenarioId) => { setScenario(id); setQuantity(String(scenarios.find(item => item.id === id)!.quantity)); };
  const run = () => {
    if (!valid || running) return;
    const next = simulateCheckout(scenario, numericQuantity, delivery);
    setResult(next); setRunning(true); setProgress(0); setSelected('inventory'); setHasRun(true);
    let completed = 0;
    timer.current = setInterval(() => {
      completed += 1; setProgress(completed);
      if (completed < 4) setSelected(next.steps[completed].id);
      else { if (timer.current) clearInterval(timer.current); timer.current = null; setRunning(false); setSelected(next.success ? 'checkout' : next.steps.find(item => item.status === 'failed')!.id); }
    }, 360);
  };
  const reset = () => { if (timer.current) clearInterval(timer.current); timer.current = null; setRunning(false); setScenario('ready'); setQuantity('2'); setDelivery('standard'); setResult(simulateCheckout('ready', 2, 'standard')); setProgress(4); setSelected('checkout'); setHasRun(false); };
  return <main id="content" className="demo-page">
    <section className="product-container demo-intro"><div><div className="demo-breadcrumb"><a href="/">Xentropy</a><ChevronRight size={13} /><span>Interactive demo</span></div><h1>A checkout. Three ways to test it.</h1><p>Change a case, run the workflow, and inspect each response.</p></div><Badge variant="outline" className="simulation-badge"><span className="accent-dot" /> Browser simulation</Badge></section>
    <section className="product-container" aria-label="Interactive checkout example"><div className="demo-workbench">
      <aside className="demo-sidebar" aria-label="Demo configuration"><div className="sidebar-title"><Workflow size={17} /><strong>Checkout example</strong></div><div className="sidebar-section"><span className="small-label">TEST CASES</span><div className="scenario-list">{scenarios.map((item, index) => <button key={item.id} type="button" disabled={running} onClick={() => chooseScenario(item.id)} className={`scenario-choice ${scenario === item.id ? 'is-selected' : ''}`} aria-pressed={scenario === item.id}><span className="scenario-number">0{index + 1}</span><span>{item.name}</span>{scenario === item.id && <Check size={15} />}</button>)}</div><p className="scenario-description">{scenarios.find(item => item.id === scenario)!.description}</p></div><div className="sidebar-section input-section"><span className="small-label">ORDER INPUTS</span><div className="demo-product"><div className="notebook-icon"><FileJson size={22} /></div><div><strong>Field notebook</strong><span>$24.00 / item</span></div></div><label htmlFor="demo-quantity">Quantity <span>1–20</span></label><Input id="demo-quantity" type="number" min="1" max="20" step="1" value={quantity} onChange={event => setQuantity(event.target.value)} disabled={running} aria-invalid={!valid} aria-describedby={!valid ? 'quantity-error' : undefined} />{!valid && <p id="quantity-error" className="input-error">Enter a whole number from 1 to 20.</p>}<label htmlFor="demo-delivery">Delivery</label><select id="demo-delivery" className="demo-select" value={delivery} onChange={event => setDelivery(event.target.value as Delivery)} disabled={running}><option value="standard">Standard · $6.00</option><option value="express">Express · $12.00</option></select></div><div className="sidebar-note"><Layers3 size={15} /><p>Each run starts with fresh example inventory.</p></div></aside>
      <div className="demo-main"><div className="demo-toolbar"><div><span className="method-label">POST</span><code>/checkout</code><Badge variant="secondary">Example API</Badge></div><Button onClick={run} disabled={running || !valid} className="run-button">{running ? <LoaderCircle size={14} className="is-spinning" /> : <Play size={13} fill="currentColor" />}{running ? 'Running…' : 'Run demo'}</Button></div>
        <div className="workflow-title"><div><span className="small-label">WORKFLOW</span><h2>Follow the order</h2></div><span className="run-label" aria-live="polite">{running ? `Running step ${Math.min(progress + 1, 4)} of 4` : changed ? 'Inputs changed · run to update' : hasRun ? 'Run complete' : 'Preloaded example'}</span></div>
        <div className="demo-steps" aria-label="Workflow steps">{result.steps.map((item, index) => { const pending = running && index >= progress; const active = running && index === progress; return <button key={item.id} className={`demo-step ${selected === item.id ? 'is-selected' : ''} ${!pending ? `step-${item.status}` : ''}`} onClick={() => setSelected(item.id)} aria-pressed={selected === item.id} disabled={pending}><span className="step-status-icon">{active ? <LoaderCircle size={19} className="is-spinning" /> : pending || item.status === 'skipped' ? <Circle size={19} /> : item.status === 'passed' ? <CheckCircle2 size={19} /> : <XCircle size={19} />}</span><span><strong>{item.title}</strong><small>{pending ? active ? 'Evaluating example rules…' : 'Waiting for previous step' : item.detail}</small></span><span className="step-response-code">{pending ? '—' : item.code || 'Skipped'}</span><ChevronRight size={15} /></button>; })}</div>
        <div className={`demo-outcome ${running ? 'outcome-running' : result.success ? 'outcome-success' : 'outcome-stopped'}`} role="status" aria-live="polite">{running ? <LoaderCircle size={21} className="is-spinning" /> : result.success ? <CheckCircle2 size={21} /> : <XCircle size={21} />}<div><strong>{running ? 'Running the example workflow' : result.success ? 'Order confirmed' : 'Checkout stopped safely'}</strong><span>{running ? 'Applying the rules to your selected inputs.' : result.success ? `${result.quantity} items reserved. ${result.remaining} left in stock.` : 'No order was created. No stock was reserved.'}</span></div><div className="outcome-total">{!running && <><span>{result.success ? 'ORDER TOTAL' : 'INVENTORY'}</span><strong>{result.success ? money(result.total) : `${result.remaining} items`}</strong></>}</div></div>
        <div className="inspector"><div className="inspector-heading"><div><FileJson size={16} /><strong>{step.title}</strong><span>{step.method} {step.path}</span></div><Badge variant="outline">{running && result.steps.indexOf(step) >= progress ? 'Pending' : step.code ? `${step.code} ${step.code < 300 ? 'OK' : 'Error'}` : 'Skipped'}</Badge></div><Tabs defaultValue="response" className="inspector-tabs"><TabsList aria-label="Request inspector"><TabsTrigger value="response">Response</TabsTrigger><TabsTrigger value="request">Request</TabsTrigger><TabsTrigger value="rules">Example rules</TabsTrigger></TabsList><TabsContent value="response"><pre className="json-display" tabIndex={0} aria-label={`${step.title} response`}>{running && result.steps.indexOf(step) >= progress ? '// Waiting for this step to complete…' : JSON.stringify(step.response, null, 2)}</pre></TabsContent><TabsContent value="request"><pre className="json-display" tabIndex={0} aria-label={`${step.title} request`}>{JSON.stringify(step.request, null, 2)}</pre></TabsContent><TabsContent value="rules"><div className="example-rules"><p><strong>Inventory:</strong> Start with 12 items, or 2 in the low inventory case. Stop if the quantity exceeds stock.</p><p><strong>Pricing & shipping:</strong> Items cost $24 each. Delivery costs $6 or $12. The outage case returns a shipping error.</p><p><strong>Checkout:</strong> Reserve stock and confirm the order only when all dependencies succeed. Each run resets the example.</p></div></TabsContent></Tabs></div>
        <div className="demo-workbench-footer"><span><span className="accent-dot" /> Runs entirely in your browser</span><Button variant="ghost" size="sm" onClick={reset}><RotateCcw size={13} /> Reset example</Button></div>
      </div>
    </div><p className="demo-disclosure">This is a fixed, simulated example. It does not call an API, run Codex, or create a workspace.</p></section>
    <section className="product-container demo-next"><Card><CardContent className="demo-next-content"><div className="demo-next-icon"><Truck size={23} /></div><div><h2>Now try your own missing service.</h2><p>Add instructions and files, prepare the service, then run your own tests.</p></div><Button asChild variant="outline"><a href="/services">Open platform <ArrowRight size={15} /></a></Button></CardContent></Card></section>
  </main>;
}
