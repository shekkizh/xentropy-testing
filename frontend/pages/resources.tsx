import { ArrowRight, BookOpen, CheckCircle2, FileText, GitCompareArrows } from 'lucide-react';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '../components/ui/card';
import '../docs.css';

const guides = [
  { title: 'Run a real workflow with a simulated dependency', description: 'Two downloadable examples: gRPC checkout and durable order recovery. Run a baseline, prepare a replacement, and compare the results.', href: '/docs/workflow-demos', type: 'Hands-on tutorial', icon: BookOpen },
  {
    title: 'Xentropy and Postman',
    description: 'Use the API requests and tests you already have with a prepared service dependency.',
    href: '/resources/xentropy-vs-postman/',
    type: 'Comparison',
    icon: GitCompareArrows,
  },
  {
    title: 'Xentropy and WireMock',
    description: 'Choose between configured mock behavior and a runnable implementation you can inspect.',
    href: '/resources/xentropy-vs-wiremock/',
    type: 'Comparison',
    icon: GitCompareArrows,
  },
  {
    title: 'Test a connected workflow',
    description: 'Define a service boundary, supply its rules, and check the outcomes with your own tests.',
    href: '/resources/workflow-testing-with-simulated-services/',
    type: 'Guide',
    icon: BookOpen,
  },
];

export default function ResourcesPage() {
  return (
    <main id="content" className="resources-page reading-page">
      <header className="reading-page-heading">
        <Badge variant="secondary"><BookOpen aria-hidden="true" size={13} /> Guides</Badge>
        <h1>Start with one blocked workflow.</h1>
        <p>Practical guides to preparing a missing service and testing it with your existing clients.</p>
      </header>

      <section className="guide-grid" aria-label="Guides and comparisons">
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
        <div className="resource-section-heading">
          <CheckCircle2 aria-hidden="true" size={19} />
          <div><h2 id="evidence-title">A recorded run, with a clear scope.</h2><p>Native client validation · October 6, 2026</p></div>
        </div>
        <p>Our own platform workload passed through the hosted API in a real Vercel Sandbox. It checked native API authorization, existing file references, a binary client, and detection of an injected regression. Cleanup was confirmed, and replay added no charge.</p>
        <p className="evidence-scope">This run used supplied code and no model inference. It verifies that workload; missing-dependency fidelity and independent customer reuse remain pending.</p>
        <div className="reading-actions">
          <Button asChild variant="outline" size="sm"><a href="/resources/evidence/platform-dogfood-2026-10-06.json"><FileText aria-hidden="true" /> View run evidence</a></Button>
          <Button asChild variant="ghost" size="sm"><a href="/docs/managed-wedge-roadmap">Read the roadmap <ArrowRight aria-hidden="true" /></a></Button>
        </div>
      </section>

      <Card className="resource-docs-link">
        <CardContent>
          <div><h2>Ready to set it up?</h2><p>Read the workspace, agent, and hosted execution documentation.</p></div>
          <Button asChild variant="outline"><a href="/docs">Open docs <ArrowRight aria-hidden="true" /></a></Button>
        </CardContent>
      </Card>
    </main>
  );
}
