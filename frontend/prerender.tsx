import { renderToString } from 'react-dom/server';
import { PublicPage } from './public-page';
import { documents } from './docs-content';
export { documents };
export function render(path: string) { return renderToString(<PublicPage path={path} />); }
