import { createPlatform } from './server.js';
const port = Number(process.env.PORT ?? 4317);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PORT must be between 1024 and 65535.');
const app = await createPlatform({ port });
try { await app.listen({ port, host: '127.0.0.1' }); }
catch (error) { await app.close(); throw error; }
console.log(`Xentropy developer site → http://127.0.0.1:${port}`);
console.log('Graphs execute in the browser; simulated calls use the hosted API.');
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { void app.close().then(() => process.exit(0)); });
