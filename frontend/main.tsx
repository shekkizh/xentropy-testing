import { createRoot } from 'react-dom/client';
import { SiteHeader, SiteFooter } from './components/site-shell';
import HomePage from './pages/home';
import WorkflowsPage from './pages/workflows';
import ResourcesPage from './pages/resources';
import DocsPage from './pages/docs';
import GalleryPage from './pages/gallery';
import './ui.css';

const path = window.location.pathname.replace(/\/index\.html$/, '').replace(/\/+$/, '') || '/';
const page = path === '/gallery' ? <GalleryPage /> : path === '/services' || path === '/demo' ? <WorkflowsPage /> : path === '/resources' ? <ResourcesPage /> : path.startsWith('/docs') ? <DocsPage slug={path.split('/')[2]} /> : <HomePage />;
const root = document.getElementById('app');
if (root) createRoot(root).render(<><SiteHeader />{page}<SiteFooter /></>);
