import { Children, isValidElement, useEffect, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, BookOpen, FileText } from 'lucide-react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from '../components/ui/card';
import { documents } from '../docs-content';
import '../docs.css';

const preferredOrder = ['workflow-demos', 'service-workspaces', 'skill', 'api-reference', 'sandbox-service', 'service-boundary', 'hosting', 'architecture'];
const entries = Object.entries(documents).sort(([a], [b]) => {
  const first = preferredOrder.indexOf(a), second = preferredOrder.indexOf(b);
  return (first < 0 ? preferredOrder.length : first) - (second < 0 ? preferredOrder.length : second) || a.localeCompare(b);
});

function documentHref(href: string) {
  if (/^[a-z][a-z\d+.-]*:/i.test(href) || href.startsWith('//') || href.startsWith('#')) return href;
  const fragmentAt = href.indexOf('#');
  const path = fragmentAt < 0 ? href : href.slice(0, fragmentAt);
  const fragment = fragmentAt < 0 ? '' : href.slice(fragmentAt);
  const filename = path.split('/').at(-1)?.split('?')[0] ?? '';
  if (filename.endsWith('.md')) {
    const basename = filename.slice(0, -3);
    const slug = basename === 'api' ? 'api-reference' : basename;
    if (Object.hasOwn(documents, slug)) return `/docs/${slug}${fragment}`;
    if (!path.startsWith('/')) return `/resources/${filename}${fragment}`;
  }
  if (path.startsWith('evidence/')) return `/resources/${path}${fragment}`;
  return href;
}

function plainText(children: ReactNode): string {
  return Children.toArray(children).map(child => {
    if (typeof child === 'string' || typeof child === 'number') return String(child);
    if (isValidElement<{ children?: ReactNode }>(child)) return plainText(child.props.children);
    return '';
  }).join('');
}

function headingId(children: ReactNode) {
  return plainText(children).toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-');
}

export default function DocsPage({ slug }: { slug?: string }) {
  const document = slug && Object.hasOwn(documents, slug) ? documents[slug] : undefined;
  const missing = Boolean(slug && !document);
  useEffect(() => {
    if (!window.location.hash) return;
    let id: string;
    try { id = decodeURIComponent(window.location.hash.slice(1)); } catch { return; }
    window.document.getElementById(id)?.scrollIntoView();
  }, [slug]);

  return (
    <main id="content" className="docs-page">
      <aside className="docs-sidebar">
        <nav aria-label="Documentation">
          <a href="/docs" className="docs-nav-overview" aria-current={!slug ? 'page' : undefined}><BookOpen aria-hidden="true" size={16} /> Documentation</a>
          {entries.map(([key, entry]) => <a key={key} href={`/docs/${key}`} aria-current={slug === key ? 'page' : undefined}>{entry.title}</a>)}
        </nav>
        <a className="docs-guides-link" href="/resources"><ArrowLeft aria-hidden="true" size={14} /> Workflow testing guides</a>
      </aside>

      <div className="docs-main">
        {!slug ? (
          <>
            <header className="reading-page-heading">
              <Badge variant="secondary"><BookOpen aria-hidden="true" size={13} /> Documentation</Badge>
              <h1>Build services. Connect workflows. Test outcomes.</h1>
              <p>Create service agents and run end-to-end tests from your browser or computer.</p>
            </header>
            <section className="docs-index-grid" aria-label="Documentation guides">
              {entries.map(([key, entry]) => (
                <Card key={key} className="docs-index-card">
                  <CardHeader><CardTitle>{entry.title}</CardTitle><CardDescription>{entry.description}</CardDescription></CardHeader>
                  <CardFooter><Button asChild variant="ghost" size="sm"><a href={`/docs/${key}`}>Read docs <ArrowRight aria-hidden="true" /></a></Button></CardFooter>
                </Card>
              ))}
            </section>
          </>
        ) : missing ? (
          <section className="docs-not-found"><h1>Document not found</h1><p>Choose a guide from the documentation navigation.</p><Button asChild variant="outline"><a href="/docs">View all docs <ArrowRight aria-hidden="true" /></a></Button></section>
        ) : document ? (
          <article className="docs-article">
            <header className="docs-article-heading">
              <nav aria-label="Breadcrumb" itemScope itemType="https://schema.org/BreadcrumbList"><span itemProp="itemListElement" itemScope itemType="https://schema.org/ListItem"><a className="docs-breadcrumb" itemProp="item" href="/docs"><span itemProp="name">Documentation</span></a><meta itemProp="position" content="1" /></span><span itemProp="itemListElement" itemScope itemType="https://schema.org/ListItem"> / <span itemProp="name">{document.title}</span><meta itemProp="item" content={`https://www.xentropy.tech/docs/${slug}`} /><meta itemProp="position" content="2" /></span></nav>
              <h1>{document.title}</h1>
              <p>{document.description}</p>
            </header>
            <div className="docs-markdown">
              <ReactMarkdown
                skipHtml
                remarkPlugins={[remarkGfm]}
                urlTransform={href => defaultUrlTransform(documentHref(href))}
                components={{
                  h1: ({ children }) => <h2 id={headingId(children)}>{children}</h2>,
                  h2: ({ children }) => <h2 id={headingId(children)}>{children}</h2>,
                  h3: ({ children }) => <h3 id={headingId(children)}>{children}</h3>,
                  h4: ({ children }) => <h4 id={headingId(children)}>{children}</h4>,
                  table: ({ children }) => <div className="docs-table-scroll" tabIndex={0} role="region" aria-label="Documentation table"><table>{children}</table></div>,
                }}
              >{document.body.replace(/^# [^\r\n]+\r?\n(?:\r?\n)*/, '')}</ReactMarkdown>
            </div>
            <footer className="docs-article-footer"><FileText aria-hidden="true" size={15} /><span>Need a practical example?</span><a href="/resources">Explore the guides <ArrowRight aria-hidden="true" size={14} /></a></footer>
          </article>
        ) : null}
      </div>
    </main>
  );
}
