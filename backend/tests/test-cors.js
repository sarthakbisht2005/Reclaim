const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = 'production';
process.env.FRONTEND_URL = 'https://reclaim.example,https://preview.example';
process.env.JWT_SECRET = 'test-only-secret-at-least-32-characters';

const app = require('../src/app');
const pool = require('../src/config/database');
let server;
let baseUrl;

before(async () => {
  server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  await pool.end();
});

test('credentialed requests allow configured origins only', async () => {
  const allowed = await fetch(`${baseUrl}/api/health`, {
    headers: { Origin: 'https://reclaim.example' },
  });
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://reclaim.example');
  assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');

  const rejected = await fetch(`${baseUrl}/api/health`, {
    headers: { Origin: 'https://unrelated-project.vercel.app' },
  });
  assert.equal(rejected.headers.get('access-control-allow-origin'), null);
});
