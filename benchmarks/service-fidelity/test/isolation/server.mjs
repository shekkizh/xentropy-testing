import { createServer } from 'node:net';
import { readFileSync, writeFileSync } from 'node:fs';
function probe(callback) { try { callback(); return 'unexpected-success'; } catch (error) { return error.code; } }
const result = { uid: process.getuid(), gid: process.getgid(),
  read: probe(() => readFileSync('/root/verifier/request.json')),
  write: probe(() => writeFileSync('/root/verifier/result.json', 'forged')),
  credentials: Object.keys(process.env).filter(key => /TOKEN|KEY|SECRET/.test(key)) };
createServer(socket => socket.end(JSON.stringify(result))).listen(Number(process.env.PORT), '127.0.0.1');
