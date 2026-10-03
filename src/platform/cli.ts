import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createPlatform } from './server.js';
const port = Number(process.env.PORT ?? 4317);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PORT must be between 1024 and 65535.');
const directory = process.env.XENTROPY_DATA_DIR ? resolve(process.env.XENTROPY_DATA_DIR) : join(homedir(), '.config', 'xentropy-tech');
const app = await createPlatform({ directory, port });
try { await app.listen({ port, host: '127.0.0.1' }); }
catch (error) { await app.close(); throw error; }
console.log(`Xentropy → http://127.0.0.1:${port}`);
console.log('Sign in with ChatGPT in the browser to use your plan for Codex simulation.');
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { void app.close().then(() => process.exit(0)); });
