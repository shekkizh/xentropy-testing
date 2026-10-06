// Explicit manual integration check; creates one paid, short-lived Sandbox.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ROOT } from '../lib.mjs';
import { grade } from '../run.mjs';
import { scenarios } from './isolation/verifier.mjs';
const directory = join(ROOT, 'test/isolation');
const result = await grade({ id: 'isolation', directory, limits: { verifySeconds: 10 }, scenarios }, 'private',
  [{ path: 'server.mjs', content: await readFile(join(directory, 'server.mjs'), 'utf8') }]);
console.log(JSON.stringify(result, null, 2));
if (result.outcomes.some(o => o.status !== 'passed') || result.cleanup !== 'stopped') process.exitCode = 1;
