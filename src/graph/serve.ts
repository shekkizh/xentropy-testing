import { productionGraphServer } from './production.js';
const server = await productionGraphServer();
await server.listen({
    host: process.env.HOST ?? '127.0.0.1', port: Number(process.env.PORT ?? 8787)
});
console.log(`xEntropy graph API listening on port ${process.env.PORT ?? 8787}`);
