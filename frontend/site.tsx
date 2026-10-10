import { createRoot } from 'react-dom/client';
import { SiteHeader, SiteFooter } from './components/site-shell';
import './ui.css';

document.documentElement.classList.add('js');
const header = document.querySelector<HTMLElement>('body > header');
if (header) {
  const mount = document.createElement('div');
  mount.className = 'site-header-mount';
  header.replaceWith(mount);
  createRoot(mount).render(<SiteHeader contentId={document.querySelector('main')?.id || 'content'} />);
}
const footer = document.querySelector<HTMLElement>('footer.site-footer');
if (footer) {
  const mount = document.createElement('div');
  mount.className = 'shared-footer-mount';
  footer.replaceWith(mount);
  createRoot(mount).render(<SiteFooter />);
}
const content = document.querySelector('main');
if (content && !content.id) content.id = 'content';
