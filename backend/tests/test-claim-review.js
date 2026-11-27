const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const queries = [];
const client = {
  async query(sql) {
    queries.push(sql);
    if (sql.includes('SELECT c.*, i.title')) {
      return { rows: [{ id: 1, item_id: 2, claimer_id: 'claimant', item_owner_id: 'owner', item_title: 'Item' }] };
    }
    if (sql.includes('UPDATE claims SET')) return { rows: [{ id: 1, status: 'approved' }] };
    if (sql.includes('UPDATE items SET')) return { rows: [] };
    return { rows: [] };
  },
  release() {},
};

const poolPath = require.resolve('../src/config/database');
require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: { connect: async () => client } };
const authPath = require.resolve('../src/middleware/auth');
require.cache[authPath] = {
  id: authPath, filename: authPath, loaded: true,
  exports: {
    authenticateToken: (req, res, next) => { req.user = { id: 'admin', role: 'admin' }; next(); },
    requireRole: () => (req, res, next) => next(),
  },
};

const app = express();
app.use(express.json());
app.use('/claims', require('../src/routes/claims'));
const server = app.listen(0, '127.0.0.1');
after(() => new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));

test('approval rolls back when another claim has already claimed the item', async () => {
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/claims/1/review`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'approved' }),
  });
  assert.equal(response.status, 409);
  assert.ok(queries.some((sql) => sql.trim() === 'ROLLBACK'));
  assert.ok(!queries.some((sql) => sql.trim() === 'COMMIT'));
});
