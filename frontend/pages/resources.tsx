import { ArrowRight, BookOpen, CheckCircle2, FileText, Code2 } from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '../components/ui/card';
import '../docs.css';

const guides = [
  { title: 'Test real and simulated APIs together', description: 'Load a checkout graph, connect dependencies, and test success and failure cases.', href: '/docs/workflow-demos', type: 'Workflow tutorial', icon: BookOpen },
  { title: 'Create services, workflows, and tests', description: 'Define service behavior, share state within a session, and bind actual outputs across a graph.', href: '/docs/service-workspaces', type: 'Setup guide', icon: FileText },
  { title: 'Run workflow tests from your computer', description: 'Use scoped credentials and local environment variables with private API endpoints.', href: '/docs/api-reference', type: 'API and local runner', icon: Code2 },
  { title: 'Understand simulation boundaries', description: 'Learn where code runs, how sessions are isolated, and what test evidence establishes.', href: '/docs/service-boundary', type: 'Execution guide', icon: FileText },
];

export default function ResourcesPage() {
  return (
    <main id="content" className="resources-page reading-page">
      <header className="reading-page-heading">
        <Badge variant="secondary"><BookOpen aria-hidden="true" size={13} /> Guides</Badge>
        <h1>Service simulation and API testing guides.</h1>
        <p>Practical guides to service simulation and workflow testing.</p>
      </header>

      <section className="guide-grid" aria-label="Workflow testing guides">
        {guides.map(({ title, description, href, type, icon: Icon }) => (
          <Card key={href} className="guide-card">
            <CardHeader>
              <div className="guide-card-meta"><Icon aria-hidden="true" size={18} /><span>{type}</span></div>
              <CardTitle>{title}</CardTitle>
              <CardDescription>{description}</CardDescription>
            </CardHeader>
            <CardFooter>
              <Button asChild variant="ghost" size="sm"><a href={href}>Read guide <ArrowRight aria-hidden="true" /></a></Button>
            </CardFooter>
          </Card>
        ))}
      </section>

      <section className="resource-evidence" aria-labelledby="evidence-title">
        <div className="resource-section-heading"><CheckCircle2 aria-hidden="true" size={19} /><h2 id="evidence-title">Know what your test results establish.</h2></div>
        <p>Inspect actual inputs, outputs, assertions, timing, and errors for every node. Results distinguish real API observations from agent-produced simulation outputs.</p>
        <p>Each test case starts with fresh simulated state. Passing assertions checks the behavior you specified; it does not establish equivalence to the original service. The homepage checkout illustration is an example, not evidence of a live run.</p>
        <a href="/docs/service-boundary">Read about sessions and test evidence <ArrowRight aria-hidden="true" size={14} /></a>
      </section>

      <Card className="resource-docs-link">
        <CardContent>
          <div><h2>Ready to build?</h2><p>Read the service, workflow, and local runner documentation.</p></div>
          <Button asChild variant="outline"><a href="/docs">Open docs <ArrowRight aria-hidden="true" /></a></Button>
        </CardContent>
      </Card>
    </main>
  );
}
