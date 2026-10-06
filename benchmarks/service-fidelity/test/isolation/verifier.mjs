import assert from 'node:assert/strict';
import { createConnection } from 'node:net';
export const scenarios = [{ id: 'verifier-and-credentials-private', category: 'isolation', async run({ host, port }) {
  const response = await new Promise((resolve, reject) => {
    const socket = createConnection({ host, port }); let data = '';
    socket.setTimeout(2000);
    socket.on('data', bytes => { data += bytes; if (data.length > 4096) socket.destroy(new Error('Oversized isolation response')); });
    socket.on('end', () => resolve(data)); socket.on('error', reject);
    socket.on('timeout', () => socket.destroy(new Error('Isolation probe timeout')));
  });
  assert.deepEqual(JSON.parse(response), { uid: 65534, gid: 65534, read: 'EACCES', write: 'EACCES', credentials: [] });
} }];
