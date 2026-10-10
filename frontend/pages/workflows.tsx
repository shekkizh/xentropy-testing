import { createContext, useContext, useId, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Workflow, WorkflowNode, ServiceDefinition, TestCase, Run } from '../../src/graph/model';
import { validateWorkflow } from '../../src/graph/model';
import { GraphClient } from '../../src/graph/client';
import { runWorkflow } from '../../src/graph/runner';
import { exampleWorkflow } from '../../src/graph/example';
import { gallery, forkWorkflow, addGalleryComponent, addWorkflowComponent } from '../../src/graph/gallery';
import { ActionButton } from '../components/action-button';
import { RunEvidence } from '../components/run-evidence';
import './workflows.css';
type Admission = {
    key: string;
    body: {
        workflow: Workflow;
        testCaseId: string;
        location: 'browser';
    };
    cancelRequested: boolean;
};
type Clerk = {
    session?: {
        getToken(): Promise<string | null>;
    };
    user?: {
        id: string;
    };
    load(options: unknown): Promise<void>;
    addListener(callback: () => void): () => void;
    openSignIn(): void;
    openSignUp(): void;
    signOut(): Promise<void>;
};
const host = window as typeof window & {
    Clerk?: Clerk;
    __internal_ClerkUICtor?: unknown;
};
const origin = document.querySelector<HTMLMetaElement>('meta[name="xentropy-service-origin"]')?.content.trim() || window.location.origin;
const uid = (prefix: string) => `${prefix}_${crypto.randomUUID().slice(0, 8)}`;
const initial = (): Workflow => ({
    id: uid('workflow'), revision: 1, name: 'My service workflow', services: [], nodes: [], tests: [
        {
            id: 'happy_path', name: 'Happy path', input: {}, assertions: []
        }
    ]
});
function waitFor<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason || new Error('Request cancelled.'));
        if (signal.aborted) {
            abort();
            return;
        }
        signal.addEventListener('abort', abort, {
            once: true
        });
        promise.then(value => {
            signal.removeEventListener('abort', abort);
            resolve(value);
        }, error => {
            signal.removeEventListener('abort', abort);
            reject(error);
        });
    });
}
const pretty = (value: unknown) => JSON.stringify(value, null, 2);
const EditorValidity = createContext<(id: string, invalid: boolean) => void>(() => {
});
function JsonEditor({ label, value, onChange }: {
    label: string;
    value: unknown;
    onChange: (value: any) => void;
}) {
    const report = useContext(EditorValidity);
    const editorId = useId();
    const [text, setText] = useState(pretty(value));
    const [error, setError] = useState('');
    useEffect(() => {
        report(editorId, !!error);
        return () => report(editorId, false);
    }, [
        error, editorId, report
    ]);
    useEffect(() => {
        setText(pretty(value));
        setError('');
    }, [
        value
    ]);
    return <label>{label}<textarea className="graph-json" value={text} onChange={event => {
            const next = event.target.value;
            setText(next);
            try {
                const parsed = JSON.parse(next);
                setError('');
                onChange(parsed);
            }
            catch {
                setError('Enter valid JSON before saving or running.');
            }
        }} aria-invalid={!!error}/>{error && <span role="alert">{error}</span>}</label>;
}
function download(workflow: Workflow) {
    const url = URL.createObjectURL(new Blob([
        pretty(workflow)
    ], {
        type: 'application/json'
    }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${workflow.id}.json`;
    link.click();
    URL.revokeObjectURL(url);
}
async function loadScript(src: string, key?: string) {
    await new Promise<void>((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.crossOrigin = 'anonymous';
        if (key)
            script.setAttribute('data-clerk-publishable-key', key);
        const timer = setTimeout(() => reject(new Error('Sign-in timed out. Reload to retry.')), 20000);
        script.onload = () => {
            clearTimeout(timer);
            resolve();
        };
        script.onerror = () => {
            clearTimeout(timer);
            reject(new Error('Sign-in could not load.'));
        };
        document.head.append(script);
    });
}
function GraphCanvas({ workflow, selected, run, onSelect }: {
    workflow: Workflow;
    selected?: string;
    run: Run | null;
    onSelect: (id: string) => void;
}) {
    const levels = new Map<string, number>();
    const depth = (id: string, seen = new Set<string>()): number => {
        if (seen.has(id))
            return 0;
        if (levels.has(id))
            return levels.get(id)!;
        seen.add(id);
        const node = workflow.nodes.find(item => item.id === id);
        const result = node?.dependsOn.length ? Math.min(workflow.nodes.length, 1 + Math.max(...node.dependsOn.map(dep => depth(dep, new Set(seen))))) : 0;
        levels.set(id, result);
        return result;
    };
    const counts = new Map<number, number>();
    const positions = new Map<string, {
        x: number;
        y: number;
    }>();
    for (const node of workflow.nodes) {
        const column = depth(node.id);
        const row = counts.get(column) || 0;
        counts.set(column, row + 1);
        positions.set(node.id, {
            x: 24 + column * 295, y: 24 + row * 185
        });
    }
    const width = Math.max(550, ...[
        ...positions.values()
    ].map(p => p.x + 270));
    const height = Math.max(180, ...[
        ...positions.values()
    ].map(p => p.y + 170));
    return <div className="graph-canvas" aria-label="Workflow DAG"><div className="graph-drawing" style={{
            width, height
        }}><svg width={width} height={height} aria-hidden="true"><defs><marker id="graph-arrow" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto"><path d="M0,0 L0,6 L6,3 z" fill="#7e9768"/></marker></defs>{workflow.nodes.flatMap(node => node.dependsOn.map(dep => {
            const from = positions.get(dep), to = positions.get(node.id);
            return from && to ? <path key={`${dep}-${node.id}`} d={`M${from.x + 235},${from.y + 70} C${from.x + 265},${from.y + 70} ${to.x - 30},${to.y + 70} ${to.x},${to.y + 70}`} fill="none" stroke="#7e9768" strokeWidth="2" markerEnd="url(#graph-arrow)"/> : null;
        }))}</svg>{workflow.nodes.length === 0 ? <p>Add a component to begin the graph.</p> : workflow.nodes.map(item => <button key={item.id} style={{
                left: positions.get(item.id)!.x, top: positions.get(item.id)!.y
            }} onClick={() => onSelect(item.id)} aria-pressed={selected === item.id} className={`graph-node ${run?.nodes[item.id]?.status || ''}`}><small>{item.dependsOn.length ? `After ${item.dependsOn.join(', ')}` : 'Workflow input'}</small><strong>{workflow.services.find(service => service.id === item.serviceId)?.name || 'Missing service'}</strong><span>{item.operationId} · {item.mode === 'simulate' ? 'Agent simulated' : 'Real API'}</span><code>{item.id}</code>{run?.nodes[item.id] && <b>{run.nodes[item.id].status}</b>}</button>)}</div></div>;
}
export default function WorkflowsPage() {
    const [invalidEditors, setInvalidEditors] = useState<Set<string>>(() => new Set());
    const reportValidity = useCallback((id: string, invalid: boolean) => setInvalidEditors(current => {
        if (current.has(id) === invalid)
            return current;
        const next = new Set(current);
        if (invalid)
            next.add(id);
        else
            next.delete(id);
        return next;
    }), []);
    const invalidJson = invalidEditors.size > 0;
    const accountEpoch = useRef(0);
    const discovery = useRef<Promise<void> | null>(null);
    const [capabilities, setCapabilities] = useState<{
        invocationCredits: number;
        maxRunCredits: number;
        model: string;
    } | null>(null);
    useEffect(() => {
        void fetch(`${origin}/v1/graph/capabilities`, {
            redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(15000)
        }).then(async (response) => {
            if (response.ok) {
                const value = await response.json();
                if (typeof value.invocationCredits === 'number')
                    setCapabilities(value);
            }
        }).catch(() => {
        });
    }, []);
    const [opening] = useState(() => {
        const params = new URLSearchParams(location.search);
        const entry = params.get('fork');
        if (entry) {
            try {
                const component = params.get('component');
                const draft = component ? addGalleryComponent(initial(), entry, component) : forkWorkflow(entry);
                if (component) draft.name = `${draft.services[0].name} (fork)`;
                return { workflow: draft, message: 'Gallery copy ready. Edit it, then sign in and save to add it to your dashboard. No simulation has run.' };
            } catch (error) {
                return { workflow: initial(), message: String(error instanceof Error ? error.message : error) };
            }
        }
        return { workflow: location.pathname.replace(/\/$/, '') === '/demo' || params.has('example') ? structuredClone(exampleWorkflow) : initial(), message: '' };
    });
    const [workflow, setWorkflow] = useState<Workflow>(opening.workflow);
    const [galleryComponent, setGalleryComponent] = useState('');
    const [tab, setTab] = useState('services');
    const [selected, setSelected] = useState('');
    const workflowRef = useRef(workflow);
    workflowRef.current = workflow;
    const editorRef = useRef('');
    editorRef.current = `${workflow.id}:${tab}:${selected}`;
    const [selectedTest, setSelectedTest] = useState(opening.workflow.tests[0]?.id || '');
    const [message, setMessage] = useState(opening.message);
    const [account, setAccount] = useState('Loading account…');
    const [authenticated, setAuthenticated] = useState(false);
    const [saved, setSaved] = useState<Workflow[]>([]);
    const [history, setHistory] = useState<Run[]>([]);
    const [run, setRun] = useState<Run | null>(null);
    const [busy, setBusy] = useState(false);
    const [token, setToken] = useState('');
    const [tokens, setTokens] = useState<{
        id: string;
        name: string;
    }[]>([]);
    const controller = useRef<AbortController | null>(null);
    const activeRunId = useRef<string | null>(null);
    const [pendingAdmission, setPendingAdmission] = useState<Admission | null>(null);
    const admissionRef = useRef<Admission | null>(null);
    const updateAdmission = (value: Admission | null) => {
        admissionRef.current = value;
        setPendingAdmission(value);
    };
    const getToken = async () => {
        const epoch = accountEpoch.current;
        const key = document.querySelector<HTMLMetaElement>('meta[name="xentropy-clerk-publishable-key"]')?.content.trim();
        if (!discovery.current)
            discovery.current = (async () => {
                const endpoint = new URL(origin);
                if (endpoint.protocol !== 'https:' && ![
                    'localhost', '127.0.0.1', '[::1]'
                ].includes(endpoint.hostname))
                    throw new Error('The platform endpoint must use HTTPS.');
                const response = await fetch(`${origin}/v1/graph/capabilities`, {
                    redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(15000)
                });
                if (!response.ok)
                    throw new Error('Platform account verification is unavailable.');
                const data = await response.json();
                if (!key || data.auth?.provider !== 'clerk' || data.auth.publishableKey !== key)
                    throw new Error('The platform endpoint does not match this account configuration. No account token was sent.');
            })();
        const verification = discovery.current;
        try {
            await verification;
        }
        catch (error) {
            if (discovery.current === verification)
                discovery.current = null;
            throw error;
        }
        const value = await host.Clerk?.session?.getToken();
        if (epoch !== accountEpoch.current)
            throw new Error('Account changed.');
        if (!value)
            throw new Error('Sign in to save or run your workflow.');
        return value;
    };
    const client = useMemo(() => new GraphClient(origin, getToken), []);
    const api = async (path: string, method = 'GET', body?: unknown, options: {
        signal?: AbortSignal;
        headers?: Record<string, string>;
    } = {}) => {
        const signal = AbortSignal.any([
            AbortSignal.timeout(15000), ...(options.signal ? [
                options.signal
            ] : [])
        ]);
        const epoch = accountEpoch.current;
        const bearer = await waitFor(getToken(), signal);
        signal.throwIfAborted();
        if (epoch !== accountEpoch.current)
            throw new Error('Account changed.');
        const response = await fetch(`${origin}/v1/graph${path}`, {
            redirect: 'error', credentials: 'omit', signal, method, headers: {
                ...options.headers,
                Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json'
            }, ...(body === undefined ? {} : {
                body: JSON.stringify(body)
            })
        });
        const data = await response.json();
        if (epoch !== accountEpoch.current)
            throw new Error('Account changed.');
        if (!response.ok)
            throw Object.assign(new Error(typeof data.error === 'string' ? data.error : data.error?.message || `Request failed (${response.status})`), {
                responseStatus: response.status
            });
        return data;
    };
    const attempt = async (action: () => Promise<void>) => {
        const epoch = accountEpoch.current;
        setMessage('');
        try {
            await action();
        }
        catch (error) {
            if (epoch !== accountEpoch.current)
                return;
            setMessage(error instanceof Error ? error.message : String(error));
        }
    };
    const refresh = async () => {
        const epoch = accountEpoch.current;
        const [w, r, t] = await Promise.all([
            api('/workflows'), api('/runs'), api('/tokens')
        ]);
        if (epoch !== accountEpoch.current)
            return;
        setSaved(w.workflows || w);
        setHistory(r.runs || r);
        setTokens(t.tokens || t);
    };
    useEffect(() => {
        let unsubscribe: (() => void) | undefined;
        let alive = true;
        let previousUser: string | undefined;
        void (async () => {
            try {
                const key = document.querySelector<HTMLMetaElement>('meta[name="xentropy-clerk-publishable-key"]')?.content.trim();
                if (!key) {
                    setAccount('Sign-in is not configured on this deployment. You can build and export a workflow.');
                    return;
                }
                if (!/^pk_(test|live)_[A-Za-z0-9+/=]+$/.test(key))
                    throw new Error('Invalid sign-in configuration.');
                const decoded = atob(key.replace(/^pk_(test|live)_/, ''));
                const domain = decoded.slice(0, -1);
                if (!decoded.endsWith('$') || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(domain))
                    throw new Error('Invalid account domain.');
                if (!host.Clerk) {
                    await loadScript(`https://${domain}/npm/@clerk/ui@1/dist/ui.browser.js`);
                    await loadScript(`https://${domain}/npm/@clerk/clerk-js@6/dist/clerk.browser.js`, key);
                }
                await host.Clerk!.load({
                    ui: {
                        ClerkUI: host.__internal_ClerkUICtor
                    }
                });
                const update = () => {
                    if (!alive)
                        return;
                    const active = !!host.Clerk?.session;
                    const user = active ? host.Clerk?.user?.id || 'signed-in' : '';
                    if (user === previousUser)
                        return;
                    const changing = previousUser !== undefined;
                    const previousAccount = previousUser;
                    previousUser = user;
                    accountEpoch.current++;
                    if (changing && (!active || !!previousAccount)) {
                        updateAdmission(null);
                        setWorkflow(initial());
                        setSelected('');
                        setSelectedTest('happy_path');
                        setMessage('');
                        setTokens([]);
                        setGalleryComponent('');
                    }
                    controller.current?.abort();
                    setAuthenticated(active);
                    setAccount(active ? 'Signed in' : 'Sign in to save and execute workflows');
                    setToken('');
                    setSaved([]);
                    setHistory([]);
                    setRun(null);
                    if (active)
                        void attempt(refresh);
                };
                unsubscribe = host.Clerk!.addListener(update);
                update();
                const intent = new URLSearchParams(location.search).get('auth');
                if (!host.Clerk?.session && intent === 'sign-in')
                    host.Clerk?.openSignIn();
                if (!host.Clerk?.session && intent === 'sign-up')
                    host.Clerk?.openSignUp();
            }
            catch (error) {
                if (alive)
                    setAccount(String(error));
            }
        })();
        return () => {
            alive = false;
            unsubscribe?.();
        };
    }, []);
    const change = (patch: Partial<Workflow>) => setWorkflow(current => ({
        ...current, ...patch
    }));
    const service = workflow.services.find(item => item.id === selected) || workflow.services[0];
    const node = workflow.nodes.find(item => item.id === selected) || workflow.nodes[0];
    const test = workflow.tests.find(item => item.id === selectedTest) || workflow.tests[0];
    const editService = (patch: Partial<ServiceDefinition>) => change({
        services: workflow.services.map(item => item.id === service.id ? {
            ...item, ...patch
        } : item)
    });
    const editNode = (patch: Partial<WorkflowNode>) => change({
        nodes: workflow.nodes.map(item => item.id === node.id ? {
            ...item, ...patch
        } : item)
    });
    const editTest = (patch: Partial<TestCase>) => change({
        tests: workflow.tests.map(item => item.id === test.id ? {
            ...item, ...patch
        } : item)
    });
    let validation: string[] = [];
    try {
        validation = validateWorkflow(workflow);
    }
    catch {
        validation = [
            'Workflow structure is invalid.'
        ];
    }
    const busyReason = busy ? 'A run is in progress. Wait for it to finish or cancel it.' : '';
    const jsonReason = invalidJson ? 'Correct invalid JSON in the current editor first.' : '';
    const runReason = busyReason || (pendingAdmission && 'Recover or cancel the pending run before starting another.') || (!authenticated && 'Sign in or create an account to run tests.') || jsonReason || (validation.length ? `Resolve ${validation.length} setup issue${validation.length === 1 ? '' : 's'} listed below before running.` : '');
    const execute = async (cases: TestCase[], existing?: Run) => {
        const epoch = accountEpoch.current;
        const issues = existing ? validateWorkflow(existing.workflow) : validation;
        if (issues.length)
            throw new Error(issues.join('\n'));
        if (!existing && document.querySelector('[aria-invalid="true"]'))
            throw new Error('Correct invalid JSON before running.');
        setBusy(true);
        controller.current = new AbortController();
        activeRunId.current = null;
        try {
            for (const entry of cases) {
                if (controller.current.signal.aborted)
                    break;
                let created: Run;
                if (existing)
                    created = existing;
                else {
                    const admission: Admission = {
                        key: crypto.randomUUID(), body: {
                            workflow, testCaseId: entry.id, location: 'browser'
                        }, cancelRequested: false
                    };
                    updateAdmission(admission);
                    try {
                        created = await api('/runs', 'POST', admission.body, {
                            signal: controller.current.signal, headers: {
                                'Idempotency-Key': admission.key
                            }
                        });
                    }
                    catch (error) {
                        if (epoch !== accountEpoch.current)
                            return;
                        const status = (error as {
                            responseStatus?: number;
                        }).responseStatus;
                        if (status && status < 500 && status !== 408) {
                            updateAdmission(null);
                            throw error;
                        }
                        setMessage('Run creation is unconfirmed. Recover the same admission to check its outcome; a retry will not create another session.');
                        return;
                    }
                    if (epoch !== accountEpoch.current)
                        return;
                    updateAdmission(null);
                }
                if (epoch !== accountEpoch.current)
                    break;
                activeRunId.current = created.id;
                setRun(created);
                const finished = await runWorkflow(client, created, {
                    signal: controller.current.signal, onUpdate: value => {
                        if (epoch === accountEpoch.current)
                            setRun(value);
                    }
                });
                if (epoch !== accountEpoch.current)
                    break;
                setRun(finished);
                if (finished.status === 'cancelled' || finished.status === 'interrupted')
                    break;
            }
            if (epoch === accountEpoch.current)
                await refresh();
        }
        finally {
            activeRunId.current = null;
            setBusy(false);
        }
    };
    const recoverAdmission = async (cancel = false) => {
        const admission = admissionRef.current;
        if (!admission)
            return;
        const epoch = accountEpoch.current;
        const requested = {
            ...admission, cancelRequested: cancel || admission.cancelRequested
        };
        updateAdmission(requested);
        setBusy(true);
        controller.current = new AbortController();
        try {
            const recovered: Run = await api('/runs', 'POST', requested.body, {
                signal: controller.current.signal, headers: {
                    'Idempotency-Key': requested.key
                }
            });
            if (epoch !== accountEpoch.current)
                return;
            activeRunId.current = recovered.id;
            const shouldCancel = admissionRef.current?.cancelRequested || requested.cancelRequested;
            if (shouldCancel) {
                const cancelled = await api(`/runs/${recovered.id}/cancel`, 'POST', {});
                if (epoch !== accountEpoch.current)
                    return;
                setRun(cancelled);
                updateAdmission(null);
                setMessage('Pending run recovered and cancelled.');
                await refresh();
            }
            else {
                updateAdmission(null);
                setRun(recovered);
                await execute([
                    recovered.testCase
                ], recovered);
            }
        }
        catch (error) {
            if (epoch === accountEpoch.current)
                setMessage(`Admission remains unconfirmed. Recover using the same key when the connection is available. ${error instanceof Error ? error.message : String(error)}`);
        }
        finally {
            activeRunId.current = null;
            setBusy(false);
        }
    };
    return <EditorValidity.Provider value={reportValidity}><main id="content" className="graph-app"><div className="graph-heading"><div><span className="graph-eyebrow">SERVICE SIMULATION PLATFORM</span><h1>Build services. Connect workflows. Test end to end.</h1><p>Real APIs and agent-simulated services in one graph. Every run starts a fresh session.</p></div></div>
    <section id="account-access" className="graph-account"><span role="status">{account}</span>{authenticated ? <button onClick={() => void host.Clerk?.signOut()}>Sign out</button> : <div><button onClick={() => host.Clerk?.openSignIn()}>Sign in</button><button onClick={() => host.Clerk?.openSignUp()}>Create account</button></div>}</section>
    {pendingAdmission && !busy && <section className="graph-subpanel" aria-label="Pending run admission"><h2>Run creation needs recovery</h2><p>The request may already have created a session. These actions reuse the original request identifier.</p><button onClick={() => void recoverAdmission()}>Recover pending run</button><button onClick={() => void recoverAdmission(true)}>Recover and cancel pending run</button></section>}{message && <p className="graph-alert" role="alert">{message}</p>}
    <div className="graph-toolbar"><label>Workflow name<input value={workflow.name} disabled={busy} onChange={e => change({
            name: e.target.value
        })}/></label><ActionButton reason={busyReason || (!authenticated && 'Sign in or create an account to save this workflow.') || jsonReason} onClick={() => void attempt(async () => {
            if (validation.length)
                throw new Error(validation.join('\n'));
            if (document.querySelector('[aria-invalid="true"]'))
                throw new Error('Correct invalid JSON before saving.');
            const result = await api('/workflows', 'POST', workflow);
            setWorkflow(result.workflow || result);
            await refresh();
            setMessage('Workflow saved.');
        })}>Save workflow</ActionButton><ActionButton reason={busyReason} onClick={() => {
            setWorkflow(initial());
            setSelected('');
            setRun(null);
        }}>New</ActionButton><button onClick={() => download(workflow)}>Export JSON</button><label className="graph-file">Import JSON<input type="file" accept="application/json,.json" disabled={busy} onChange={event => {
            const file = event.target.files?.[0];
            const owner = accountEpoch.current;
            const draft = workflow;
            const editor = editorRef.current;
            if (file)
                void attempt(async () => {
                    const text = await file.text();
                    if (owner !== accountEpoch.current || draft !== workflowRef.current || editor !== editorRef.current)
                        return;
                    const parsed = JSON.parse(text);
                    const issues = validateWorkflow(parsed);
                    if (issues.length)
                        throw new Error(issues.join('\n'));
                    setWorkflow(parsed);
                    setSelected('');
                    setSelectedTest(parsed.tests[0]?.id || '');
                    setRun(null);
                });
            event.target.value = '';
        }}/></label><select aria-label="Open saved workflow" disabled={busy} value="" onChange={event => {
            const value = saved.find(item => item.id === event.target.value);
            if (value) {
                setWorkflow(value);
                setSelected('');
                setSelectedTest(value.tests[0]?.id || '');
                setRun(null);
            }
        }}><option value="">Open saved workflow…</option>{saved.map(item => <option key={item.id} value={item.id}>{item.name} · r{item.revision}</option>)}</select></div>
    <section className="graph-subpanel graph-reuse" aria-label="Reuse a component"><h2>Reuse an Eve-simulated component</h2><p>Copy a service agent into this workflow, including its instructions, files, operations, and initial state. The new node starts with sample input; connect it to your graph as needed.</p><div className="graph-row"><label>Available component<select disabled={busy || invalidJson} value={galleryComponent} onChange={e => setGalleryComponent(e.target.value)}><option value="">Choose a component…</option>{gallery.flatMap(entry => entry.workflow.services.map(service => <option key={`${entry.id}/${service.id}`} value={JSON.stringify(['gallery', entry.id, service.id])}>{service.name} · Gallery: {entry.workflow.name}</option>))}{saved.flatMap(source => source.services.map(service => <option key={`saved/${source.id}/${service.id}`} value={JSON.stringify(['saved', source.id, service.id])}>{service.name} · Saved: {source.name}</option>))}</select></label><ActionButton reason={busyReason || jsonReason || (!galleryComponent && 'Choose an available component first.')} onClick={() => {
        try {
            const [kind, entry, component] = JSON.parse(galleryComponent);
            const source = saved.find(item => item.id === entry);
            if (kind === 'saved' && !source) throw new Error('Saved workflow is no longer available.');
            const next = kind === 'saved' ? addWorkflowComponent(workflow, source!, component) : addGalleryComponent(workflow, entry, component);
            setWorkflow(next); setSelected(next.services.at(-1)!.id); setTab('services'); setRun(null);
            setMessage('Component copied. Review its context and connect the new node in the graph, then save your workflow.');
        } catch (error) { setMessage(error instanceof Error ? error.message : String(error)); }
    }}>Add component to workflow</ActionButton><a href="/gallery">Browse workflow gallery</a></div></section>
    <nav className="graph-tabs" aria-label="Workflow editor">{[
            'services', 'graph', 'tests', 'results', 'local access'
        ].map(item => <ActionButton reason={jsonReason} key={item} aria-current={tab === item ? 'page' : undefined} onClick={() => {
                setTab(item);
                setSelected('');
            }}>{item}</ActionButton>)}</nav>
    {busy && <p id="workflow-busy-reason" className="graph-help" role="status">Editing is disabled while a run is in progress. Wait for it to finish or cancel it.</p>}
    <fieldset className="graph-editing" disabled={busy} aria-label="Workflow configuration" aria-describedby={busy ? "workflow-busy-reason" : undefined}>
    {tab === 'services' && <section className="graph-split"><aside><h2>Service agents</h2><p>Describe a service once, then reuse it across workflow nodes.</p>{workflow.services.map(item => <button className="graph-list-item" aria-pressed={service?.id === item.id} key={item.id} onClick={() => setSelected(item.id)}>{item.name}<small>Revision {item.revision} · {item.operations.length} operations</small></button>)}<button onClick={() => {
                const value: ServiceDefinition = {
                    id: uid('service'), revision: 1, name: 'New service', instructions: '', files: [], operations: [
                        {
                            id: 'request', name: 'Request'
                        }
                    ], initialState: {}
                };
                change({
                    services: [
                        ...workflow.services, value
                    ]
                });
                setSelected(value.id);
            }}>+ Add service</button></aside>{service ? <article><h2>Service context</h2><label>Service name<input value={service.name} onChange={e => editService({
                    name: e.target.value
                })}/></label><label>Behavior instructions<textarea value={service.instructions} onChange={e => editService({
                    instructions: e.target.value
                })} placeholder="Describe how this service responds, its rules, and how its state changes."/></label><JsonEditor label="Initial service state (JSON)" value={service.initialState} onChange={initialState => editService({
                    initialState
                })}/><h3>Context and software files</h3><label>Attach files<input type="file" multiple onChange={event => {
                    const files = [
                        ...(event.target.files || [])
                    ];
                    const owner = accountEpoch.current;
                    const draft = workflow;
                    const editor = editorRef.current;
                    void attempt(async () => {
                        const attached = await Promise.all(files.map(async (file) => ({
                            path: file.name, content: await file.text(), encoding: 'utf8' as const
                        })));
                        if (owner !== accountEpoch.current || draft !== workflowRef.current || editor !== editorRef.current)
                            return;
                        editService({
                            files: [
                                ...service.files, ...attached
                            ]
                        });
                    });
                    event.target.value = '';
                }}/></label><p className="graph-help">Attach text documentation, interface contracts, examples, or source code. Files become service context.</p>{service.files.map((file, index) => <div className="graph-row" key={index}><span>{file.path}</span><button onClick={() => editService({
                        files: service.files.filter((_, i) => i !== index)
                    })}>Remove file</button></div>)}<h3>Operations</h3>{service.operations.map((operation, index) => <div className="graph-subpanel" key={index}><label>Operation ID<input value={operation.id} onChange={e => editService({
                        operations: service.operations.map((op, i) => i === index ? {
                            ...op, id: e.target.value
                        } : op)
                    })}/></label><label>Operation name<input value={operation.name} onChange={e => editService({
                        operations: service.operations.map((op, i) => i === index ? {
                            ...op, name: e.target.value
                        } : op)
                    })}/></label><JsonEditor label="Input JSON Schema" value={operation.inputSchema || {}} onChange={inputSchema => editService({
                        operations: service.operations.map((op, i) => i === index ? {
                            ...op, inputSchema
                        } : op)
                    })}/><JsonEditor label="Output JSON Schema" value={operation.outputSchema || {}} onChange={outputSchema => editService({
                        operations: service.operations.map((op, i) => i === index ? {
                            ...op, outputSchema
                        } : op)
                    })}/><button onClick={() => editService({
                        operations: service.operations.filter((_, i) => i !== index)
                    })}>Remove operation</button></div>)}<button onClick={() => editService({
                    operations: [
                        ...service.operations, {
                            id: uid('operation'), name: 'New operation'
                        }
                    ]
                })}>+ Add operation</button><button className="graph-danger" onClick={() => {
                    change({
                        services: workflow.services.filter(item => item.id !== service.id)
                    });
                    setSelected('');
                }}>Delete service</button></article> : <article className="graph-empty"><h2>Create your first service agent</h2><p>Add the service’s behavior and context, then define its operations.</p></article>}</section>}
    {tab === 'graph' && <section><div className="graph-row"><div><h2>Workflow graph</h2><p>Dependencies connect outputs to downstream requests. Branches run concurrently; joins wait for every dependency.</p></div><ActionButton reason={!workflow.services.length && 'Add a service before adding a component.'} onClick={() => {
                const first = workflow.services[0];
                const id = uid('node');
                change({
                    nodes: [
                        ...workflow.nodes, {
                            id, serviceId: first.id, operationId: first.operations[0]?.id || '', instanceId: first.id, mode: 'simulate', dependsOn: [], input: {}, bindings: []
                        }
                    ]
                });
                setSelected(id);
            }}>+ Add component</ActionButton></div><GraphCanvas workflow={workflow} selected={node?.id} run={run} onSelect={setSelected}/>{node && <article className="graph-node-editor"><h3>Component settings</h3><div className="graph-columns"><label>Node ID<input value={node.id} readOnly/><small>Use this identifier in bindings and assertions.</small></label><label>Service<select value={node.serviceId} onChange={event => {
                    const chosen = workflow.services.find(item => item.id === event.target.value)!;
                    editNode({
                        serviceId: chosen.id, operationId: chosen.operations[0]?.id || '', instanceId: chosen.id
                    });
                }}>{workflow.services.map(item => <option key={item.id} value={item.id}>{item.name} · r{item.revision}</option>)}</select></label><label>Operation<select value={node.operationId} onChange={e => editNode({
                    operationId: e.target.value
                })}>{workflow.services.find(item => item.id === node.serviceId)?.operations.map(op => <option key={op.id} value={op.id}>{op.name} ({op.id})</option>)}</select></label><label>Execution<select value={node.mode} onChange={e => editNode({
                    mode: e.target.value as 'real' | 'simulate', ...(e.target.value === 'real' && !node.real ? {
                        real: {
                            url: '', method: 'POST'
                        }
                    } : {})
                })}><option value="simulate">Agent simulated</option><option value="real">Real API</option></select></label><label>Service instance<input value={node.instanceId} onChange={e => editNode({
                    instanceId: e.target.value
                })}/><small>Matching instance IDs share state during this run.</small></label></div><fieldset><legend>Dependencies</legend>{workflow.nodes.filter(item => item.id !== node.id).map(item => <label className="graph-check" key={item.id}><input type="checkbox" checked={node.dependsOn.includes(item.id)} onChange={event => editNode({
                        dependsOn: event.target.checked ? [
                            ...node.dependsOn, item.id
                        ] : node.dependsOn.filter(id => id !== item.id)
                    })}/>{item.id}</label>)}</fieldset>{node.mode === 'real' && <div className="graph-subpanel"><label>Real endpoint URL<input type="url" value={node.real?.url || ''} onChange={e => editNode({
                        real: {
                            ...node.real!, url: e.target.value
                        }
                    })}/></label><label>HTTP method<select value={node.real?.method || 'POST'} onChange={e => editNode({
                        real: {
                            ...node.real!, method: e.target.value
                        }
                    })}>{[
                        'GET', 'POST', 'PUT', 'PATCH', 'DELETE'
                    ].map(method => <option key={method}>{method}</option>)}</select></label><JsonEditor label="Public headers (JSON; no credentials)" value={node.real?.headers || {}} onChange={headers => editNode({
                        real: {
                            ...node.real!, headers
                        }
                    })}/><JsonEditor label="Secret header environment references (local runner only)" value={node.real?.secretHeaders || {}} onChange={secretHeaders => editNode({
                        real: {
                            ...node.real!, secretHeaders
                        }
                    })}/><p className="graph-help">Browser calls require the endpoint to allow your origin. Use the local runner for private endpoints or credentials.</p></div>}<JsonEditor label="Base request input (JSON)" value={node.input} onChange={input => editNode({
                    input
                })}/><h3>Input bindings</h3><p className="graph-help">JSON Pointer paths, for example /order/id. An empty source path uses the entire output.</p>{node.bindings.map((binding, index) => <div className="graph-binding" key={index}><label>Target pointer<input value={binding.target} onChange={e => editNode({
                        bindings: node.bindings.map((b, i) => i === index ? {
                            ...b, target: e.target.value
                        } : b)
                    })}/></label><label>Source<select value={binding.source} onChange={e => {
                        const source = e.target.value;
                        editNode({
                            bindings: node.bindings.map((b, i) => i === index ? {
                                ...b, source
                            } : b), dependsOn: source !== '$input' && !node.dependsOn.includes(source) ? [
                                ...node.dependsOn, source
                            ] : node.dependsOn
                        });
                    }}><option value="$input">Workflow input</option>{workflow.nodes.filter(item => item.id !== node.id).map(item => <option key={item.id}>{item.id}</option>)}</select></label><label>Source pointer<input value={binding.path} onChange={e => editNode({
                        bindings: node.bindings.map((b, i) => i === index ? {
                            ...b, path: e.target.value
                        } : b)
                    })}/></label><button onClick={() => editNode({
                        bindings: node.bindings.filter((_, i) => i !== index)
                    })}>Remove binding</button></div>)}<button onClick={() => editNode({
                    bindings: [
                        ...node.bindings, {
                            target: '', source: '$input', path: ''
                        }
                    ]
                })}>+ Add binding</button><button className="graph-danger" onClick={() => {
                    change({
                        nodes: workflow.nodes.filter(item => item.id !== node.id).map(item => ({
                            ...item, dependsOn: item.dependsOn.filter(id => id !== node.id), bindings: item.bindings.filter(binding => binding.source !== node.id)
                        }))
                    });
                    setSelected('');
                }}>Delete component</button></article>}</section>}
    {tab === 'tests' && <section className="graph-split"><aside><h2>Test cases</h2><p>Every test gets fresh simulated state. Expectations stay outside the agents’ context.</p>{workflow.tests.map(item => <button className="graph-list-item" aria-pressed={test?.id === item.id} key={item.id} onClick={() => setSelectedTest(item.id)}>{item.name}</button>)}<button onClick={() => {
                const value: TestCase = {
                    id: uid('test'), name: 'New case', input: {}, assertions: []
                };
                change({
                    tests: [
                        ...workflow.tests, value
                    ]
                });
                setSelectedTest(value.id);
            }}>+ Add test case</button></aside>{test && <article><label>Test name<input value={test.name} onChange={e => editTest({
                    name: e.target.value
                })}/></label><JsonEditor label="Workflow input (JSON)" value={test.input} onChange={input => editTest({
                    input
                })}/><JsonEditor label="Initial state overrides by instance ID" value={test.initialState || {}} onChange={initialState => editTest({
                    initialState
                })}/><JsonEditor label="Scenarios by instance ID" value={test.scenarios || {}} onChange={scenarios => editTest({
                    scenarios
                })}/><fieldset><legend>Execution overrides and terminal nodes</legend>{workflow.nodes.map(item => <div className="graph-row" key={item.id}><span>{item.id}</span><select aria-label={`Mode for ${item.id}`} value={test.modes?.[item.id] || ''} onChange={e => {
                        const modes = {
                            ...test.modes
                        };
                        if (e.target.value)
                            modes[item.id] = e.target.value as 'real' | 'simulate';
                        else
                            delete modes[item.id];
                        editTest({
                            modes
                        });
                    }}><option value="">Use node mode</option><option value="simulate">Simulate</option><option value="real">Real</option></select><label className="graph-check"><input type="checkbox" checked={test.terminalNodes?.includes(item.id) || false} onChange={e => {
                        const terminalNodes = e.target.checked ? [
                            ...(test.terminalNodes || []), item.id
                        ] : (test.terminalNodes || []).filter(id => id !== item.id);
                        editTest({
                            terminalNodes: terminalNodes.length ? terminalNodes : undefined
                        });
                    }}/>Terminal node</label></div>)}<p className="graph-help">With no terminal nodes selected, the entire graph executes.</p></fieldset><h3>Output assertions</h3>{test.assertions.map((assertion, index) => <div key={index} className="graph-subpanel"><label>Assert node<select value={assertion.nodeId} onChange={e => editTest({
                        assertions: test.assertions.map((a, i) => i === index ? {
                            ...a, nodeId: e.target.value
                        } : a)
                    })}>{workflow.nodes.map(item => <option key={item.id}>{item.id}</option>)}</select></label><label>Assertion kind<select value={'status' in assertion ? assertion.status : 'httpStatus' in assertion ? 'httpStatus' : 'output'} onChange={e => editTest({
                        assertions: test.assertions.map((a, i) => i === index ? (e.target.value === 'output' ? {
                            nodeId: a.nodeId, path: '', equals: {}
                        } : e.target.value === 'httpStatus' ? {
                            nodeId: a.nodeId, httpStatus: 200
                        } : {
                            nodeId: a.nodeId, status: e.target.value as 'executed' | 'skipped'
                        }) : a)
                    })}><option value="output">Output equals</option><option value="executed">Node executed</option><option value="skipped">Node skipped</option><option value="httpStatus">HTTP status</option></select></label>{'httpStatus' in assertion && <label>Expected HTTP status<input type="number" min="100" max="599" value={assertion.httpStatus} onChange={e => editTest({
                            assertions: test.assertions.map((a, i) => i === index ? {
                                nodeId: a.nodeId, httpStatus: Number(e.target.value)
                            } : a)
                        })}/></label>}{'path' in assertion && <><label>Output pointer<input value={assertion.path} onChange={e => editTest({
                            assertions: test.assertions.map((a, i) => i === index ? {
                                ...a, path: e.target.value
                            } : a)
                        })}/></label><JsonEditor label="Expected value (JSON)" value={assertion.equals} onChange={equals => editTest({
                            assertions: test.assertions.map((a, i) => i === index ? {
                                ...a, equals
                            } : a)
                        })}/></>}<button onClick={() => editTest({
                        assertions: test.assertions.filter((_, i) => i !== index)
                    })}>Remove assertion</button></div>)}<ActionButton reason={!workflow.nodes.length && 'Add a component before adding an assertion.'} onClick={() => editTest({
                    assertions: [
                        ...test.assertions, {
                            nodeId: workflow.nodes[0].id, path: '', equals: {}
                        }
                    ]
                })}>+ Add assertion</ActionButton><button className="graph-danger" onClick={() => {
                    change({
                        tests: workflow.tests.filter(item => item.id !== test.id)
                    });
                    setSelectedTest('');
                }}>Delete test case</button></article>}</section>}
    </fieldset>
    {tab === 'results' && <section className="graph-split"><aside><h2>Run history</h2><ActionButton reason={busyReason || (!authenticated && 'Sign in to load your run history.')} onClick={() => void attempt(refresh)}>Refresh history</ActionButton>{history.map(item => <ActionButton reason={busyReason} className="graph-list-item" key={item.id} onClick={() => void attempt(async () => setRun(await api(`/runs/${encodeURIComponent(item.id)}`)))}>{item.testCase.name}<small>{item.status} · {new Date(item.createdAt).toLocaleString()} · {item.location}</small></ActionButton>)}</aside><article>{run ? <><h2>{run.testCase.name} · {run.status}</h2><p>Session <code>{run.id}</code> · {run.location} runner · workflow revision {run.workflow.revision}</p>{!busy && run.status === 'running' && run.location === 'browser' && <div className="graph-subpanel"><p>The server still has an active run. Recovery becomes available after 30 seconds without a runner heartbeat.</p><button onClick={() => void attempt(async () => {
                const latest = await api(`/runs/${encodeURIComponent(run.id)}`);
                setRun(latest);
                if (latest.status === 'running')
                    setMessage('A runner is still active. Check again after its heartbeat expires.');
            })}>Check recovery</button></div>}{run.status === 'interrupted' && run.location === 'browser' && <ActionButton reason={busyReason} onClick={() => void attempt(() => execute([
                        run.testCase
                    ], run))}>Resume interrupted run</ActionButton>}{!busy && [
                'running', 'interrupted'
            ].includes(run.status) && <button onClick={() => void attempt(async () => {
                setRun(await api(`/runs/${encodeURIComponent(run.id)}/cancel`, 'POST', {}));
                await refresh();
            })}>Cancel selected run</button>}<RunEvidence run={run}/></> : <><h2>No run selected</h2><p>Run a test case or select a previous result to inspect its requests and outputs.</p></>}</article></section>}
    {tab === 'local access' && <section><h2>Run on your computer</h2><p>Export your graph and run the same tests against local or private APIs. Real-service credentials stay on your computer.</p><pre>{`export XENTROPY_API_URL=${origin}\nexport XENTROPY_RUNNER_TOKEN='<your scoped token>'\nnpm run graph:run -- ./workflow.json`}</pre><p>Set the environment variables named in each component’s secret header references before running the CLI.</p><ActionButton reason={!authenticated && 'Sign in or create an account to create a runner token.'} onClick={() => void attempt(async () => {
                if (!saved.some(item => item.id === workflow.id))
                    throw new Error('Save this workflow before creating its runner token.');
                const created = await api('/tokens', 'POST', {
                    name: `Runner for ${workflow.name}`, workflowId: workflow.id
                });
                setToken(created.token);
                await refresh();
            })}>Create workflow-scoped runner token</ActionButton>{token && <div className="graph-subpanel"><p>This token is shown once. Copy it now; it is kept only in this tab’s memory.</p><code className="graph-token">{token}</code><button onClick={() => {
                    setToken('');
                }}>Hide token</button></div>}<h3>Runner credentials</h3>{tokens.map(item => <div className="graph-row" key={item.id}><span>{item.name}</span><button onClick={() => void attempt(async () => {
                    await api(`/tokens/${encodeURIComponent(item.id)}`, 'DELETE');
                    await refresh();
                })}>Revoke</button></div>)}</section>}
    <section className="graph-runbar" aria-label="Run controls"><div><strong>{workflow.nodes.length} components · {workflow.tests.length} test cases</strong><span>Runs here in your browser. Agent requests run on xEntropy.</span>{capabilities && <span>{capabilities.invocationCredits} credits per simulated request · {capabilities.maxRunCredits} credits maximum per run · {capabilities.model}</span>}</div><select aria-label="Test case to run" value={test?.id || ''} disabled={busy} onChange={e => setSelectedTest(e.target.value)}>{workflow.tests.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select><ActionButton className="graph-primary" reason={runReason || (!test && 'Add a test case before running.')} onClick={() => void attempt(async () => {
            setTab('results');
            await execute([
                test
            ]);
        })}>Run test</ActionButton><ActionButton reason={runReason || (!workflow.tests.length && 'Add a test case before running.')} onClick={() => void attempt(async () => {
            setTab('results');
            await execute(workflow.tests);
        })}>Run suite</ActionButton>{busy && <button onClick={() => {
                if (admissionRef.current)
                    updateAdmission({
                        ...admissionRef.current, cancelRequested: true
                    });
                controller.current?.abort();
                const cancelling = activeRunId.current;
                if (cancelling)
                    void attempt(async () => {
                        setRun(await api(`/runs/${cancelling}/cancel`, 'POST', {}));
                    });
            }}>Cancel run</button>}{!authenticated && <a href="#account-access">Sign in / create account ↑</a>}</section>
    {!!validation.length && <details className="graph-validation"><summary>{validation.length} setup issue{validation.length === 1 ? '' : 's'} to resolve</summary><ul>{validation.map((error, index) => <li key={index}>{error}</li>)}</ul></details>}
  </main></EditorValidity.Provider>;
}
