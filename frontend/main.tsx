import { createRoot, hydrateRoot } from 'react-dom/client';
import { PublicPage } from './public-page';
import './ui.css';

document.documentElement.classList.add('js');
const path = window.location.pathname.replace(/\/index\.html$/, '').replace(/\/+$/, '') || '/';
const root = document.getElementById('app');
if (root) {
  if (path === '/services' || path === '/demo') {
    // Keep the editor, authentication, and graph runtime out of public-page loads.
    void import('./workspace').then(({ Workspace }) => createRoot(root).render(<Workspace />));
  } else if (root.dataset.prerendered === 'true' && !(path === '/gallery' && window.location.search)) {
    hydrateRoot(root, <PublicPage path={path} />);
  } else {
    createRoot(root).render(<PublicPage path={path} />);
  }
}
