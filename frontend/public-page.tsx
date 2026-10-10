import { SiteHeader, SiteFooter } from './components/site-shell';
import GalleryPage from './pages/gallery';
import HomePage from './pages/home';
import ResourcesPage from './pages/resources';
import DocsPage from './pages/docs';

export function PublicPage({ path }: { path: string }) {
  const page = path === '/gallery' ? <GalleryPage /> : path === '/resources' ? <ResourcesPage /> : path === '/docs' || path.startsWith('/docs/') ? <DocsPage slug={path.split('/')[2]} /> : <HomePage />;
  return <><div className="site-header-mount" data-site-header><SiteHeader pathname={path} /></div>{page}<SiteFooter /></>;
}
