// npm test: a small MongoDB of its own, only for the tests, then every test file. The real database is never touched.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
let stop = () => {}, uri = process.env.TEST_MONGODB_URI;
if (!uri) { const { MongoMemoryReplSet } = await import('mongodb-memory-server-core'); const r = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' }, binary: { version: '8.0.4' } }); uri = r.getUri(); stop = () => r.stop(); }
const dir = import.meta.dirname, files = process.argv.slice(2).length ? process.argv.slice(2) : fs.readdirSync(dir).filter((f) => f.endsWith('.test.js')).map((f) => path.join(dir, f));
const child = spawn(process.execPath, ['--test', '--test-timeout=90000', '--test-concurrency=4', ...files], { stdio: 'inherit', env: { ...process.env, TEST_MONGODB_URI: uri } });
child.on('exit', async (code) => { await stop(); process.exit(code ?? 1); });
