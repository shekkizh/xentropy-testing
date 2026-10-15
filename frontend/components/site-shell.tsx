import { useEffect, useRef, useState } from 'react';
import { Menu, X, ArrowUpRight } from 'lucide-react';
import { Button } from './ui/button';

export function SiteHeader({ pathname, contentId = 'content' }: { pathname?: string; contentId?: string } = {}) {
  const [open, setOpen] = useState(false);
  const navigationRef = useRef<HTMLElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    navigationRef.current?.querySelector<HTMLAnchorElement>('a')?.focus();
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      menuButtonRef.current?.focus();
    };
    document.addEventListener('keydown', closeOnEscape);
    return () => document.removeEventListener('keydown', closeOnEscape);
  }, [open]);
  const path = (pathname ?? (typeof window === 'undefined' ? '/' : window.location.pathname)).replace(/\/index\.html$/, '').replace(/\/$/, '') || '/';
  const workspacePage = path === '/services' || path === '/demo';
  const navigation = [
    { label: 'Product', href: '/' }, { label: 'Gallery', href: '/gallery' },
    { label: 'Platform', href: '/services' }, { label: 'Guides', href: '/resources' },
    { label: 'Docs', href: '/docs' },
  ];
  return <>
    <a className="site-skip-link" href={`#${contentId}`}>Skip to content</a>
    <header className="site-header">
      <div className="site-header-inner">
        <a className="site-logo" href="/"><span className="site-logo-mark" aria-hidden="true">x</span>Xentropy</a>
        <nav ref={navigationRef} className="site-navigation" id="site-navigation" aria-label="Primary navigation" data-open={open}>
          {navigation.map(({ label, href }) => <a key={href} href={href} aria-current={(href === '/' ? path === '/' || path === '/product' : href === '/services' ? workspacePage : path.startsWith(href.replace(/\/$/, ''))) ? 'page' : undefined}>{label}</a>)}
        </nav>
        <div className="site-header-actions">
          <a className="site-agent-link" href="/agents">For agents</a>
          {workspacePage ? <Button asChild size="sm"><a href="#account-access">Account</a></Button> : <>
            <a className="site-auth-link" href="/services?auth=sign-in">Sign in</a>
            <Button asChild size="sm"><a href="/services?auth=sign-up">Get started<ArrowUpRight size={14} /></a></Button>
          </>}
          <button ref={menuButtonRef} className="site-menu-button" aria-label={open ? 'Close navigation' : 'Open navigation'} aria-expanded={open} aria-controls="site-navigation" onClick={() => setOpen(!open)}>{open ? <X /> : <Menu />}</button>
        </div>
      </div>
    </header>
  </>;
}
export function SiteFooter() {
  return <footer className="shared-site-footer" itemScope itemType="https://schema.org/Organization"><p>© {new Date().getUTCFullYear()} <span itemProp="name">Detextit</span> · <span itemProp="brand">Xentropy</span></p><nav aria-label="Footer"><a href="/agents">For agents</a><a href="/docs/sandbox-service">Simulation API</a><a href="/terms">Terms</a><a href="/privacy">Privacy</a><a itemProp="email" href="mailto:info.detextit@gmail.com">Contact</a></nav></footer>;
}
