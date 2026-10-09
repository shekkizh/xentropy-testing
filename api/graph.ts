import type { IncomingMessage, ServerResponse } from 'node:http';
import { productionGraphServer } from '../src/graph/production.js';
let server: ReturnType<typeof productionGraphServer> | undefined;
export default async function handler(req: IncomingMessage, res: ServerResponse) {
    try {
        const app = await (server ??= productionGraphServer());
        await app.ready();
        app.server.emit('request', req, res);
    }
    catch {
        server = undefined;
        res.statusCode = 503;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
            error: 'Graph service is not configured or unavailable'
        }));
    }
}
