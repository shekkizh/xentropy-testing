import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Sandbox } from '@vercel/sandbox';
import { main } from '../run.mjs';
import { digest, loadTasks } from '../lib.mjs';

test('imported candidates are frozen across seeds and retain their content hash', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'fidelity-import-'));
  const input = join(directory, 'input'), output = join(directory, 'output');
  await mkdir(input);
  await writeFile(join(input, 'server.mjs'), 'original candidate');
  const [task] = await loadTasks(['valkey-streams']);
  const seen = [];
  const create = Sandbox.create;
  const originalLog = console.log;
  const savedCredentials = Object.fromEntries(['VERCEL_TOKEN', 'VERCEL_TEAM_ID', 'VERCEL_PROJECT_ID'].map(k => [k, process.env[k]]));
  for (const key of Object.keys(savedCredentials)) delete process.env[key];
  try {
    console.log = () => {};
    Sandbox.create = async () => {
      const root = {
        async runCommand() { return { exitCode: 0 }; },
        async writeFiles(files) {
          const candidate = files.find(f => f.path === '/candidate/server.mjs');
          if (candidate) {
            seen.push(candidate.content.toString());
            // Simulate another process changing the import after first upload.
            await writeFile(join(input, 'server.mjs'), 'changed between seeds');
          }
        },
        async readFileToBuffer() { return Buffer.from(JSON.stringify({ outcomes: task.scenarios.map(s => ({ ...s, status: 'passed', durationMs: 1 })) })); }
      };
      return { name: 'offline-fixture', asUser: () => root, async stop() {} };
    };
    await main(['grade', '--tasks', 'valkey-streams', '--candidate', input, '--seeds', 'one,two', '--out', output]);
    assert.deepEqual(seen, ['original candidate', 'original candidate']);
    const report = JSON.parse(await readFile(join(output, 'report.json'), 'utf8'));
    const bundle = JSON.parse(await readFile(join(output, 'candidate.json'), 'utf8'));
    assert.equal(bundle[0].content, 'original candidate');
    assert.equal(report.candidateHash, digest(bundle));
    assert.equal(report.summary.comparisonEligible, true);
  } finally {
    Sandbox.create = create;
    console.log = originalLog;
    for (const [key, value] of Object.entries(savedCredentials)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  }
});
