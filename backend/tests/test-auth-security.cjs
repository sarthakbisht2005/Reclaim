const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'test-only-session-secret-at-least-32-characters';
process.env.NODE_ENV = 'test';

let authVersion = 1;
let resetToken = 'valid-reset-token';
let bannedUntil = null;
let confirmationSentAt = new Date();
let confirmationToken = 'confirmation-token';
const userId = '00000000-0000-4000-8000-000000000001';

const client = {
  async query(sql, values = []) {
    if (/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql)) return { rows: [] };
    if (/SELECT id, email, confirmation_token/i.test(sql)) {
      return { rows: [{ id: userId, confirmation_token: confirmationToken, confirmation_sent_at: confirmationSentAt, email_confirmed_at: null, confirmed_at: null }] };
    }
    if (/SELECT id, email_confirmed_at, confirmed_at FROM auth\.users/i.test(sql)) return { rows: [] };
    if (/INSERT INTO public\.users/i.test(sql)) return { rows: [{ id: userId, email: 'user@example.com', name: 'User' }] };
    if (/UPDATE auth\.users\s+SET encrypted_password/i.test(sql)) {
      const valid = values[2] === resetToken;
      if (valid) resetToken = null;
      return { rows: valid ? [{ id: userId }] : [] };
    }
    if (/UPDATE public\.users\s+SET auth_version/i.test(sql)) authVersion++;
    return { rows: [] };
  },
  release() {},
};

const pool = {
  async connect() { return client; },
  async query(sql) {
    if (/FROM public\.users u/i.test(sql)) {
      return { rows: [{ id: userId, email: 'user@example.com', name: 'User', role: 'user', is_active: true, is_blacklisted: false, auth_version: authVersion, email_confirmed_at: new Date(), banned_until: bannedUntil }] };
    }
    return { rows: [] };
  },
};
require.cache[require.resolve('../src/config/database')] = { exports: pool };
const mockNotifications = { sendVerificationEmail: async () => false };
require.cache[require.resolve('../src/services/notificationService')] = { exports: mockNotifications };

const authRoutes = require('../src/routes/auth');
const { setSessionCookie } = require('../src/utils/session');
const app = express();
app.use(express.json());
app.use('/api/auth', authRoutes);

test('reset token is consumed once, expired confirmation is rejected, and logout revokes bearer token', async () => {
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const base = `http://127.0.0.1:${server.address().port}/api/auth`;
  const post = (path, body, headers = {}) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  try {
    const reset = { email: 'user@example.com', token: 'valid-reset-token', newPassword: 'Password1234' };
    assert.equal((await post('/reset-password', reset)).status, 200);
    assert.equal((await post('/reset-password', reset)).status, 400);

    confirmationSentAt = new Date(Date.now() - 25 * 60 * 60 * 1000);
    assert.equal((await post('/verify-email', { email: 'user@example.com', token: confirmationToken })).status, 400);

    const registration = await post('/register', { email: 'user@example.com', name: 'User', password: 'Password1234' });
    assert.equal(registration.status, 503);
    assert.equal((await registration.json()).requiresVerification, true);

    const env = require('../src/config/env');
    const originalFrontendUrl = env.frontendUrl;
    env.frontendUrl = 'https://primary.example/, https://preview.example';
    try {
      const redirect = await fetch(`${base}/verify-email`, { redirect: 'manual' });
      assert.equal(redirect.headers.get('location'), 'https://primary.example?verification_error=missing_parameters');
    } finally { env.frontendUrl = originalFrontendUrl; }

    const token = jwt.sign({ userId, authVersion }, process.env.JWT_SECRET, { expiresIn: '1h' });
    bannedUntil = new Date(Date.now() + 60_000);
    assert.equal((await post('/logout', {}, { authorization: `Bearer ${token}` })).status, 403);
    bannedUntil = null;
    assert.equal((await post('/logout', {}, { authorization: `Bearer ${token}` })).status, 200);
    assert.equal((await post('/logout', {}, { authorization: `Bearer ${token}` })).status, 401);
  } finally {
    await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
});

test('email links use the primary origin from a list', async () => {
  const keys = ['EMAIL_HOST', 'EMAIL_USER', 'EMAIL_PASS'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const mailerPath = require.resolve('nodemailer');
  const previousMailer = require.cache[mailerPath];
  const sent = [];
  process.env.EMAIL_HOST = 'smtp.invalid';
  process.env.EMAIL_USER = 'user';
  process.env.EMAIL_PASS = 'test-only';
  require.cache[mailerPath] = { exports: { createTransport: () => ({ sendMail: async (message) => sent.push(message) }) } };
  delete require.cache[require.resolve('../src/services/notificationService')];
  try {
    const notifications = require('../src/services/notificationService');
    const args = { email: 'user@example.com', name: 'User', token: 'example-token', frontendUrl: 'https://primary.example/, https://preview.example' };
    assert.equal(await notifications.sendVerificationEmail(args), true);
    assert.equal(await notifications.sendPasswordResetEmail(args), true);
    for (const message of sent) {
      assert.match(message.text, /https:\/\/primary\.example\?/);
      assert.doesNotMatch(message.text, /preview\.example/);
    }
  } finally {
    if (previousMailer) require.cache[mailerPath] = previousMailer;
    else delete require.cache[mailerPath];
    delete require.cache[require.resolve('../src/services/notificationService')];
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('production session cookie is Secure even with SameSite lax', () => {
  const oldNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    let options;
    setSessionCookie({ cookie(_name, _token, value) { options = value; } }, { id: userId, role: 'user', auth_version: 1 });
    assert.equal(options.secure, true);
    assert.equal(options.httpOnly, true);
  } finally { process.env.NODE_ENV = oldNodeEnv; }
});

test('missing SMTP reports failure without logging verification or reset tokens', async () => {
  const keys = ['EMAIL_HOST', 'EMAIL_USER', 'EMAIL_PASS'];
  const originalValues = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const originalLog = console.log;
  const originalWarn = console.warn;
  const logs = [];
  for (const key of keys) delete process.env[key];
  console.log = (...args) => logs.push(args.join(' '));
  console.warn = (...args) => logs.push(args.join(' '));
  try {
    delete require.cache[require.resolve('../src/services/notificationService')];
    const notifications = require('../src/services/notificationService');
    const args = { email: 'user@example.com', name: 'User', token: 'secret-token', frontendUrl: 'https://example.com' };
    assert.equal(await notifications.sendVerificationEmail(args), false);
    assert.equal(await notifications.sendPasswordResetEmail(args), false);
    assert.equal(logs.join(' ').includes('secret-token'), false);
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    for (const key of keys) {
      if (originalValues[key] === undefined) delete process.env[key];
      else process.env[key] = originalValues[key];
    }
  }
});
