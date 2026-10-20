import { assertionErrors, readPointer, selectedNodes, type Run } from '../../src/graph/model';

const pretty = (value: unknown) => value === undefined ? 'Not recorded' : JSON.stringify(value, null, 2);

export function RunEvidence({ run }: { run: Run }) {
    const selected = selectedNodes(run.workflow, run.testCase);
    const terminal = ['passed', 'failed', 'cancelled'].includes(run.status);
    const nodeFailures = run.workflow.nodes.flatMap(node => {
        const result = run.nodes[node.id];
        const assertions = run.testCase.assertions.filter(a => a.nodeId === node.id);
        const checkedAssertions = result && ['passed', 'failed'].includes(result.status) ? assertions : run.status === 'failed' ? assertions.filter(assertion => 'status' in assertion) : [];
        const errors = result?.error ? [result.error] : assertionErrors({ ...run.testCase, assertions: checkedAssertions }, run.nodes);
        if (result?.status === 'failed' && !errors.length && !run.runnerErrors?.some(error => error.nodeId === node.id)) errors.push('The runner did not record an error message for this component.');
        return [...new Set(errors)].map(error => ({ nodeId: node.id, error }));
    });
    const failures = [...nodeFailures, ...(run.runnerErrors ?? []).filter(entry => !nodeFailures.some(failure => failure.nodeId === entry.nodeId && failure.error === entry.message)).map(entry => ({ nodeId: entry.nodeId, error: entry.message }))];
    const events = run.workflow.nodes.flatMap((node, order) => {
        const result = run.nodes[node.id];
        return [
            ...(result?.startedAt ? [{ at: result.startedAt, order, text: `${node.id} started · ${result.source}` }] : []),
            ...(result?.finishedAt ? [{ at: result.finishedAt, order, text: `${node.id} ${result.status}${result.httpStatus ? ` · HTTP ${result.httpStatus}` : ''}${result.error ? ` · ${result.error}` : ''}` }] : [])
        ];
    }).sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.order - b.order);
    function downloadEvidence() {
        const url = URL.createObjectURL(new Blob([pretty(run)], { type: 'application/json' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = `${run.id}-results.json`;
        link.click();
        URL.revokeObjectURL(url);
    }
    return <>
        {(failures.length > 0 || run.status === 'failed' || run.status === 'interrupted') && <section className="graph-failure" aria-label="Failure details">
            <h3>{run.status === 'interrupted' ? 'Execution interrupted' : 'What failed'}</h3>
            {failures.length ? <ul>{failures.map((failure, index) => <li key={index}>{failure.nodeId ? <a href={`#result-${failure.nodeId}`}>{failure.nodeId}</a> : 'Runner'}: {failure.error}</li>)}</ul> : <p>{run.status === 'interrupted' ? 'The runner stopped reporting before completion. The recorded results below may be incomplete. Check recovery before starting another run.' : 'The run failed without a recorded component error. Inspect the recorded results and assertions below; the exact cause is unavailable.'}</p>}
        </section>}
        <section className="graph-subpanel" aria-label="Execution log"><div className="graph-row"><h3>Execution log</h3><button onClick={downloadEvidence}>Download run results</button></div>
            <p>Recorded execution events, requests, responses, and test checks for this session.</p>
            <ol className="graph-execution-log"><li><time>{run.createdAt}</time> Session created · {run.location} runner</li>{events.map((event, index) => <li key={index}><time>{event.at}</time> {event.text}</li>)}{terminal && <li><time>{run.updatedAt}</time> Session {run.status}</li>}</ol>
        </section>
        {run.workflow.nodes.map(node => {
            const result = run.nodes[node.id];
            const service = run.workflow.services.find(item => item.id === node.serviceId);
            const status = result?.status ?? (terminal ? 'not executed' : 'pending');
            const blocked = node.dependsOn.filter(id => run.nodes[id]?.status !== 'passed');
            const reason = !selected.has(node.id) ? 'Not selected by this test case’s terminal components.'
                : run.status === 'cancelled' ? 'The run was cancelled before this component completed.'
                : blocked.length ? `Waiting on dependencies that did not pass: ${blocked.join(', ')}.`
                : run.status === 'failed' ? 'Execution stopped after a failure in this run.'
                : run.status === 'interrupted' ? 'Execution was interrupted. No completed result was recorded.'
                : 'No execution result has been recorded yet.';
            const duration = result?.startedAt && result.finishedAt ? Date.parse(result.finishedAt) - Date.parse(result.startedAt) : undefined;
            const assertions = run.testCase.assertions.filter(a => a.nodeId === node.id);
            return <details id={`result-${node.id}`} className={`graph-subpanel graph-result ${status === 'failed' ? 'graph-result-failed' : ''}`} key={`${run.id}:${node.id}`} open>
                <summary>{node.id} · {status} · {result?.source ?? run.testCase.modes?.[node.id] ?? node.mode}</summary>
                <p>{service?.name ?? node.serviceId} · operation <code>{node.operationId}</code>{node.dependsOn.length > 0 && <> · Depends on {node.dependsOn.join(', ')}</>}</p>
                {(run.runnerErrors ?? []).filter(error => error.nodeId === node.id && error.message !== result?.error).map((error, index) => <p className="graph-failure" key={index}>Runner reported: {error.message}</p>)}
                {result?.error && <p className="graph-failure">{result.error}</p>}
                {(!result || result.status === 'skipped') && <p>{reason}</p>}
                {result?.status === 'running' && <p>{run.status === 'interrupted' ? 'The request outcome is unknown after interruption.' : terminal ? 'No completion was recorded before the run ended.' : 'Waiting for this component to return…'}</p>}
                {result?.httpStatus !== undefined && <p>HTTP {result.httpStatus}</p>}
                {duration !== undefined && Number.isFinite(duration) && duration >= 0 && <p>Duration: {duration} ms</p>}
                {assertions.length > 0 && <div className="graph-assertions"><h4>Test assertions</h4>{assertions.map((assertion, index) => {
                    const evaluated = ('status' in assertion && terminal) || (!!result && ['passed', 'failed'].includes(result.status));
                    const passed = evaluated && !assertionErrors({ ...run.testCase, assertions: [assertion] }, run.nodes).length;
                    let actual: unknown = 'Not recorded';
                    if ('path' in assertion) {
                        try { actual = result?.output === undefined ? 'No output recorded' : readPointer(result.output, assertion.path); }
                        catch { actual = 'Output path is missing'; }
                    } else if ('httpStatus' in assertion) actual = result?.httpStatus;
                    else actual = result ? result.status === 'skipped' ? 'skipped' : 'executed' : 'not executed';
                    return <div className="graph-assertion" key={index}><strong>{evaluated ? passed ? 'Passed' : 'Failed' : terminal ? 'Not evaluated' : 'Pending'} · {'path' in assertion ? `Output ${assertion.path || '/'}` : 'httpStatus' in assertion ? 'HTTP status' : 'Execution status'}</strong><div className="graph-evidence-values"><div><h4>Expected</h4><pre>{pretty('path' in assertion ? assertion.equals : 'httpStatus' in assertion ? assertion.httpStatus : assertion.status)}</pre></div><div><h4>Actual</h4><pre>{pretty(actual)}</pre></div></div></div>;
                })}</div>}
                <div className="graph-evidence-values"><div><h4>Resolved input</h4><pre>{pretty(result?.input)}</pre></div><div><h4>Output</h4><pre>{pretty(result?.output)}</pre></div></div>
            </details>;
        })}
        {!!run.workflow.dependencies?.length && <section aria-label="Dependency call results">
            <h3>Calls from your service to simulated dependencies</h3>
            <p>Requests received through the local endpoints during this session. These calls share state with matching service instance IDs in the graph.</p>
            {!run.dependencyCalls?.length && <p>No dependency calls have been recorded.</p>}
            {(run.dependencyCalls ?? []).map(call => {
                const dependency = run.workflow.dependencies?.find(item => item.id === call.dependencyId);
                const service = run.workflow.services.find(item => item.id === dependency?.serviceId);
                return <details className={`graph-subpanel graph-result ${call.status === 'failed' ? 'graph-result-failed' : ''}`} key={call.id} open>
                    <summary>{service?.name ?? call.dependencyId} · {call.status}</summary>
                    <p>{dependency?.operationId ?? call.dependencyId} · <time>{call.createdAt}</time>{call.finishedAt && <> · Finished <time>{call.finishedAt}</time></>}</p>
                    {call.error && <p className="graph-failure">{call.error}</p>}
                    <div className="graph-evidence-values"><div><h4>Dependency request</h4><pre>{pretty(call.input)}</pre></div><div><h4>Dependency response</h4><pre>{pretty(call.output)}</pre></div></div>
                </details>;
            })}
        </section>}
    </>;
}
