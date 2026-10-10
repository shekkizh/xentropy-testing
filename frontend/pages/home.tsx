import { ArrowRight, ArrowUpRight, Check, CheckCircle2, ChevronRight, Code2, FileText, Layers3, Play, Terminal, Workflow } from 'lucide-react';
import { Button } from '../components/ui/button';
import { Badge } from '../components/ui/badge';
import { Card, CardContent } from '../components/ui/card';
import '../product.css';

export default function HomePage() {
  return <main id="content" className="product-home">
    <section className="product-hero product-container" aria-labelledby="home-title">
      <div className="hero-message">
        <Badge variant="secondary" className="eyebrow-badge"><span className="accent-dot" /> BUILT FOR THE WHOLE WORKFLOW</Badge>
        <h1 id="home-title">Missing a service?<br /><span>Keep testing.</span></h1>
        <p>Xentropy is a service simulation and API workflow testing platform. Create agents for unavailable dependencies, connect real and simulated APIs, and run end-to-end tests in your browser or on your computer.</p>
        <div className="hero-actions"><Button asChild size="lg"><a href="/gallery"><Play size={15} fill="currentColor" /> Explore workflow gallery</a></Button><Button asChild variant="outline" size="lg"><a href="/services">Open platform <ArrowUpRight size={16} /></a></Button></div>
        <span className="hero-caption">Explore workflows and recorded trajectories. Fork a template to get started.</span>
      </div>
      <a className="hero-workbench" href="/services?example=checkout">
        <div className="workbench-chrome"><span className="window-dots"><i /><i /><i /></span><span>checkout-example</span><span className="workbench-chrome-label">EXAMPLE GRAPH</span></div>
        <div className="workbench-inner">
          <div className="workbench-heading"><div><span className="small-label">COLLECTION / CHECKOUT</span><h2>From cart to confirmed.</h2></div><span className="mini-run"><Play size={12} fill="currentColor" /> Run</span></div>
          <div className="preview-route"><span>POST</span><code>/checkout</code><Badge variant="secondary">Example</Badge></div>
          <div className="preview-flow">
            <div><span className="flow-icon"><Layers3 size={18} /></span><strong>Inventory</strong><small>12 in stock</small><CheckCircle2 className="success-text" size={15} /></div>
            <ChevronRight size={16} className="flow-arrow" />
            <div><span className="flow-icon"><span className="currency-symbol">$</span></span><strong>Pricing</strong><small>$48.00</small><CheckCircle2 className="success-text" size={15} /></div>
            <ChevronRight size={16} className="flow-arrow" />
            <div><span className="flow-icon"><Workflow size={18} /></span><strong>Shipping</strong><small>$6.00</small><CheckCircle2 className="success-text" size={15} /></div>
          </div>
          <div className="preview-response"><div><CheckCircle2 size={17} /><strong>Order confirmed</strong><span>201 Created</span></div><div className="preview-total"><span>Total</span><strong>$54.00</strong></div><div className="preview-code"><span>"inventoryRemaining"</span>: 10<span className="code-comment"> // state updated</span></div></div>
          <div className="workbench-foot"><span><span className="success-dot" /> Illustrative example</span><span>Inspect the workflow <ArrowRight size={14} /></span></div>
        </div>
      </a>
    </section>
    <section className="principles-strip" aria-label="How Xentropy fits your workflow"><div className="product-container"><span><FileText size={17} /> Your instructions & files</span><span><Code2 size={17} /> Your connected graph</span><span><Terminal size={17} /> Browser or local execution</span><span><Check size={17} /> Outcomes you can inspect</span></div></section>
    <section className="product-container workflow-section" id="how-it-works" aria-labelledby="how-title">
      <div className="section-intro"><div><span className="small-label">LESS WAITING. MORE TESTING.</span><h2 id="how-title">Bring the rules.<br />Connect the whole flow.</h2></div><p>Use the context you already have to fill a gap in your test environment.</p></div>
      <div className="how-grid">
        <Card><CardContent className="how-card"><span className="step-number">01</span><FileText size={24} /><h3>Describe the service</h3><p>Add behavior, specs, source, and fixtures. Keep files in their original formats.</p></CardContent></Card>
        <Card><CardContent className="how-card"><span className="step-number">02</span><Code2 size={24} /><h3>Connect your workflow</h3><p>Build a graph of real and simulated service operations. Bind actual outputs into the next step.</p></CardContent></Card>
        <Card><CardContent className="how-card"><span className="step-number">03</span><Workflow size={24} /><h3>Test the outcome</h3><p>Add test cases and run in your browser or local runner. Each run is a fresh session with inspectable results.</p></CardContent></Card>
      </div>
    </section>
    <section className="product-container example-section" aria-labelledby="example-title"><div className="example-copy"><Badge variant="secondary">EDITABLE EXAMPLE</Badge><h2 id="example-title">A valid response is only<br />part of the story.</h2><p>What happens when stock runs out? Or shipping goes offline? Define test cases and follow actual results through checkout.</p><Button asChild variant="outline"><a href="/services?example=checkout">Explore the checkout demo <ArrowRight size={15} /></a></Button></div><div className="example-cases"><div><CheckCircle2 size={18} className="success-text" /><span><strong>Happy path</strong><small>Stock reserved. Order confirmed.</small></span><Badge variant="secondary">201</Badge></div><div><Layers3 size={18} /><span><strong>Low inventory</strong><small>Stop before an order is created.</small></span><Badge variant="outline">409</Badge></div><div><Workflow size={18} /><span><strong>Shipping unavailable</strong><small>Keep inventory unchanged.</small></span><Badge variant="outline">503</Badge></div></div></section>
    <section className="product-container product-answers" aria-labelledby="answers-title" itemScope itemType="https://schema.org/SoftwareApplication" itemID="https://www.xentropy.tech/#software">
      <h2 id="answers-title">Service simulation and workflow testing, explained</h2>
      <p><strong itemProp="name">Xentropy</strong> <span itemProp="description">simulates unavailable services from instructions, files, operation contracts, and initial state so you can test connected API workflows.</span> <meta itemProp="url" content="https://www.xentropy.tech/" /><a href="/docs/service-workspaces">Learn how to build a workflow</a>.</p>
      <meta itemProp="applicationCategory" content="DeveloperApplication" /><meta itemProp="operatingSystem" content="Web browser, or Node.js 24+ on your computer" />
      <h3>How does service simulation differ from a fixed mock response?</h3>
      <p>A fixed mock returns configured responses. Xentropy uses Eve to produce outputs from your service context, request, and session state. Keep expected answers in test assertions, separate from the service instructions. Passing a test does not prove equivalence to the real service.</p>
      <h3>Where do workflows and simulations run?</h3>
      <p>The workflow graph runs in your browser or local Node.js runner. Real nodes call their APIs directly; simulated nodes call Xentropy’s hosted Eve service. Each test case starts a fresh session. <a href="/docs/service-boundary">Read the execution boundaries</a>.</p>
      <h3>Can I combine real APIs and simulated services?</h3>
      <p>Yes. Choose real or simulated execution for each node, then bind upstream outputs into downstream requests. Graphs support parallel branches and joins. A failed real call does not automatically switch to simulation. <a href="/docs/workflow-demos">Follow the workflow tutorial</a>.</p>
      <h3>When should I use the local runner?</h3>
      <p>Use the local runner for private endpoints, localhost services, or headers supplied from local environment variables. Browser calls require endpoints that allow browser access through CORS. <a href="/docs/api-reference">See the API and local runner guide</a>.</p>
    </section>
    <section className="product-container home-bottom"><div><h2>Your next test doesn’t have to wait.</h2><p>Start with one missing dependency and the files you already have.</p></div><Button asChild><a href="/services">Open platform <ArrowUpRight size={16} /></a></Button></section>
    <p className="product-container scope-note">Xentropy models the behavior you define. Passing your tests does not establish equivalence to the original service. <a href="/docs/service-workspaces">Read how workflows run <ArrowUpRight size={12} /></a></p>
  </main>;
}
