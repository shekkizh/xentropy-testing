import { useState } from 'react';
import { Menu, X, ArrowUpRight } from 'lucide-react';
import { Button } from './ui/button';

export function SiteHeader() {
  const [open, setOpen] = useState(false);
  const path = window.location.pathname.replace(/\/index\.html$/, '').replace(/\/$/, '') || '/';
  const local = document.body.dataset.runtime === 'local';
  const navigation = [
    { label: 'Product', href: local ? '/product' : '/' }, { label: 'Demo', href: '/demo' },
    { label: 'Workspaces', href: '/services' }, { label: 'Guides', href: '/resources/' },
    { label: 'Docs', href: '/docs' },
  ];
  return <>
    <a className="site-skip-link" href={`#${document.querySelector('main')?.id || 'content'}`}>Skip to content</a>
    <header className="site-header">
      <div className="site-header-inner">
        <a className="site-logo" href={local ? '/product' : '/'} aria-label="Xentropy home"><span className="site-logo-mark" aria-hidden="true">x</span>Xentropy</a>
        <nav className="site-navigation" id="site-navigation" aria-label="Primary navigation" data-open={open}>
          {navigation.map(({ label, href }) => <a key={href} href={href} aria-current={(href === '/' ? path === '/' || path === '/product' : path.startsWith(href.replace(/\/$/, '')) || (local && href === '/services' && path === '/')) ? 'page' : undefined}>{label}</a>)}
        </nav>
        <div className="site-header-actions">
          <a className="site-agent-link" href="/agents">For agents</a>
          <Button asChild size="sm"><a href={path === '/demo' ? '/services' : '/demo'}>{path === '/demo' ? 'Open workspace' : 'Try the demo'}<ArrowUpRight size={14} /></a></Button>
          <button className="site-menu-button" aria-label={open ? 'Close navigation' : 'Open navigation'} aria-expanded={open} aria-controls="site-navigation" onClick={() => setOpen(!open)}>{open ? <X /> : <Menu />}</button>
        </div>
      </div>
    </header>
  </>;
}
export function SiteFooter() {
  return <footer className="shared-site-footer"><p>© {new Date().getUTCFullYear()} Detextit · Xentropy</p><nav aria-label="Footer"><a href="/agents">For agents</a><a href="/sandbox">Hosted execution</a><a href="/terms">Terms</a><a href="/privacy">Privacy</a><a href="mailto:info.detextit@gmail.com">Contact</a></nav></footer>;
}
