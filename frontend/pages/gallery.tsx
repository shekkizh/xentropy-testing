import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, GitFork, Workflow, FileText, ArrowUpRight } from 'lucide-react';
import { gallery, recordings, traceViewerUrl } from '../../src/graph/gallery';
import { Button } from '../components/ui/button';
import { Badge } from '../components/ui/badge';
import '../product.css';
import './gallery.css';

type TraceRecord = { role?: string; type?: string; content?: unknown; text?: string; tool_calls?: unknown; [key: string]: unknown };
function recordText(record: TraceRecord): string {
  const content = record.content ?? record.text ?? record.tool_calls ?? record;
  return typeof content === 'string' ? content : JSON.stringify(content, null, 2);
}
function Trajectory({ id }: { id: string }) {
  const [records, setRecords] = useState<TraceRecord[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [showSystem, setShowSystem] = useState(false);
  const [page, setPage] = useState(0);
  const [query, setQuery] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setRecords([]); setError(''); setPage(0); setLoading(true);
    void fetch(`/gallery-evidence/${id}/viewer.jsonl`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) }).then(async response => {
      if (!response.ok) throw new Error('The trajectory could not be loaded. Try reloading this page.');
      const text = await response.text();
      if (!controller.signal.aborted) setRecords(text.split('\n').filter(Boolean).map(line => JSON.parse(line)));
    }).catch(() => {
      if (!controller.signal.aborted) setError('The trajectory could not be loaded. Check your connection and try again.');
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [id, loadAttempt]);
  const retry = () => { setLoading(true); setError(''); setLoadAttempt(attempt => attempt + 1); };
  const visible = useMemo(() => records.map((record, index) => ({ record, index })).filter(({ record }) => (showSystem || record.role !== 'system') && (!query || JSON.stringify(record).toLowerCase().includes(query.toLowerCase()))), [records, showSystem, query]);
  const pages = Math.max(1, Math.ceil(visible.length / 20));
  return <section className="trajectory" aria-label="Recorded trajectory">
    <div className="gallery-actions"><label>Search trajectory<input value={query} onChange={e => { setQuery(e.target.value); setPage(0); }} /></label><label className="gallery-checkbox"><input type="checkbox" checked={showSystem} onChange={e => { setShowSystem(e.target.checked); setPage(0); }} /> Include system events</label></div>
    {loading ? <p role="status">Loading trajectory…</p> : error ? <div><p role="alert">{error}</p><Button variant="outline" onClick={retry}>Retry loading</Button></div> : !records.length ? <div><p role="status">This recording contains no trajectory records. You can check the execution report above or reload the trajectory.</p><Button variant="outline" onClick={retry}>Reload trajectory</Button></div> : <>
      <p>{visible.length} matching records of {records.length}. Recorded order is preserved. Expand any record for its complete content.</p>
      {visible.slice(page * 20, (page + 1) * 20).map(({ record, index }) => <details key={index} className="trajectory-record"><summary><Badge variant="outline">{record.role || record.type || 'event'}</Badge><span>#{index + 1} · {recordText(record).slice(0, 150)}</span></summary><pre>{recordText(record)}</pre><details><summary>Full JSON record</summary><pre>{JSON.stringify(record, null, 2)}</pre></details></details>)}
      {!visible.length && <p>No records match your search.</p>}
      <nav className="gallery-actions" aria-label="Trajectory pages"><Button variant="outline" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous records</Button><span aria-live="polite">Page {page + 1} of {pages}</span><Button variant="outline" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>Next records</Button></nav>
    </>}
  </section>;
}
export default function GalleryPage() {
  const params = new URLSearchParams(typeof location === 'undefined' ? '' : location.search);
  const selected = gallery.find(item => item.id === params.get('workflow'));
  const recording = recordings.find(item => item.id === params.get('trajectory'));
  useEffect(() => { document.title = recording || selected ? `${recording?.name || selected?.workflow.name} · Xentropy` : 'Workflow Gallery & Service Simulation Examples | Xentropy'; }, [recording, selected]);
  const [query, setQuery] = useState('');
  const entries = gallery.filter(item => `${item.workflow.name} ${item.category} ${item.summary}`.toLowerCase().includes(query.toLowerCase()));
  return <main id="content" className="product-container gallery-page">
    <noscript><p>Enable JavaScript to search workflows, inspect a template, or browse trajectory records. The gallery summaries below remain available.</p></noscript><div className="gallery-intro"><Badge variant="secondary">WORKFLOW GALLERY</Badge><h1>{recording ? recording.name : selected ? selected.workflow.name : 'See what you can build.'}</h1><p>{recording ? recording.summary : selected ? selected.summary : 'Explore service agents in connected workflows. Inspect recorded trajectories, then fork a starting point and make it your own.'}</p></div>
    {(selected || recording) && <a className="gallery-back" href="/gallery">← All workflows and trajectories</a>}
    {selected ? <>
      <div className="gallery-actions"><Badge variant="secondary">Editable template · no recorded run</Badge><Button asChild><a href={`/services?fork=${selected.id}`}><GitFork size={16} /> Fork workflow</a></Button></div>
      <p>{selected.learn} Forks start as new drafts; sign in and save to add one to your dashboard. Running simulations uses your account’s credits.</p>
      <h2>Follow the workflow</h2><ol className="gallery-flow">{selected.workflow.nodes.map(node => <li key={node.id}><Workflow size={20} /><strong>{selected.workflow.services.find(item => item.id === node.serviceId)?.name}</strong><code>{node.operationId}</code><small>{node.dependsOn.length ? `After ${node.dependsOn.join(' + ')}` : 'From workflow input'}</small></li>)}</ol>
      <h2>Reusable components</h2><p>Copy a service’s instructions, operations, initial state, and files. Add components to an existing workflow from its gallery picker.</p><div className="gallery-grid">{selected.workflow.services.map(service => <article className="gallery-card" key={service.id}><FileText size={22} /><h3>{service.name}</h3><p>{service.instructions}</p><Button asChild variant="outline"><a href={`/services?fork=${selected.id}&component=${service.id}`}><GitFork size={15} /> Fork {service.name}</a></Button></article>)}</div>
      <h2>Test cases</h2>{selected.workflow.tests.map(test => <details className="trajectory-record" key={test.id}><summary>{test.name}</summary><pre>{JSON.stringify(test, null, 2)}</pre></details>)}
    </> : recording ? <>
      <div className="gallery-actions"><Badge variant="secondary">Historical recording</Badge><span>{recording.date} · {recording.model} · {recording.result}</span></div>
      <p>Recorded on the earlier native-command runtime. These authored tests were visible to the model; this is a demonstration, not a held-out benchmark or a run of today’s graph templates. Only emitted events are available; hidden reasoning is not reconstructed.</p>
      <div className="gallery-actions"><Button asChild variant="outline"><a href={`/gallery-evidence/${recording.id}/viewer.jsonl`} download>Download trajectory JSONL</a></Button><Button asChild variant="outline"><a href={traceViewerUrl} target="_blank" rel="noreferrer">Open Agent Trace <ArrowUpRight size={15} /></a></Button><a href={`/gallery-evidence/${recording.id}/report.json`}>Execution report</a></div><p className="gallery-note">To use Agent Trace, download the JSONL and upload it in the viewer. The reader below stays in Xentropy.</p><Trajectory id={recording.id} />
    </> : <>
      <div className="gallery-section-heading"><div><h2>Start with a workflow</h2><p>Editable templates for the current platform. No model runs until you choose to execute.</p></div><label>Find a workflow<input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="Search use cases…" /></label></div>
      <div className="gallery-grid">{entries.map(entry => <article className="gallery-card" key={entry.id}><Badge variant="secondary">{entry.category}</Badge><Workflow className="gallery-icon" size={28} /><h3><a href={`/gallery?workflow=${entry.id}`}>{entry.workflow.name}</a></h3><p>{entry.summary}</p><small>{entry.workflow.services.length} service{entry.workflow.services.length === 1 ? '' : 's'} · {entry.workflow.nodes.length} node{entry.workflow.nodes.length === 1 ? '' : 's'} · {entry.workflow.tests.length} test cases</small><div className="gallery-actions"><Button asChild variant="outline"><a href={`/gallery?workflow=${entry.id}`}>Explore <ArrowRight size={14} /></a></Button><Button asChild><a href={`/services?fork=${entry.id}`}><GitFork size={14} /> Fork workflow</a></Button></div></article>)}</div>{!entries.length && <p role="status">No workflows match. Try inventory, shipping, or commerce.</p>}
      <div className="gallery-section-heading"><div><h2>Follow a recorded trajectory</h2><p>Actual agent sessions from earlier demonstrations, with their execution evidence and limitations.</p></div></div><div className="gallery-grid gallery-recordings">{recordings.map(item => <article className="gallery-card" key={item.id}><Badge variant="outline">Historical recording · {item.date}</Badge><h3>{item.name}</h3><p>{item.summary}</p><small>{item.result} · {item.model}</small><Button asChild variant="outline"><a href={`/gallery?trajectory=${item.id}`}>View trajectory <ArrowRight size={14} /></a></Button></article>)}</div>
    </>}
  </main>;
}
