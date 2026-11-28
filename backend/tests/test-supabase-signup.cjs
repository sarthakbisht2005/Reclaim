// Offline route-level regression tests. No email, database or network service is used.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

process.env.NODE_ENV = 'test';
process.env.AUTH_RATE_LIMIT_MAX = '1000';
process.env.JWT_SECRET = 'test-only-secret-at-least-32-characters';
process.env.FRONTEND_URL = 'https://frontend.example';

const signupCalls = [];
const resendCalls = [];
const recoveryEmailCalls = [];
const recoveryOtpCalls = [];
const recoverySessionCalls = [];
const recoveryPasswordCalls = [];
const dbQueries = [];
const testId = '00000000-0000-4000-8000-000000000001';
let signupResult;
let resendResult;
let verifyOtpResult;
let recoveryEmailResult;
let recoveryOtpResult;
let recoverySessionResult;
let recoveryPasswordResult;
let profileFailure = false;
const fakeClient = {
  async query(sql, params) {
    dbQueries.push({ sql, params });
    if (profileFailure && /INSERT INTO public\.users/i.test(sql)) throw new Error('test profile failure');
    if (/INSERT INTO public\.users/i.test(sql)) {
      return { rows: [{ id: testId, email: 'user@example.com', name: 'Test User', role: 'user' }] };
    }
    return { rows: [] };
  },
  release() {},
};
const pool = {
  async connect() { return fakeClient; },
  async query(sql, params) { return fakeClient.query(sql, params); },
};
require.cache[require.resolve('../src/config/database')] = { exports: pool };
require.cache[require.resolve('../src/config/supabaseAuth')] = {
  exports: {
    createAuthClient: () => ({
      auth: {
        signUp: async (args) => { signupCalls.push(args); return signupResult; },
        resend: async (args) => { resendCalls.push(args); return resendResult; },
        resetPasswordForEmail: async (args) => { recoveryEmailCalls.push(args); return recoveryEmailResult; },
        verifyOtp: async (args) => {
          if (args.type === 'recovery') {
            recoveryOtpCalls.push(args);
            return recoveryOtpResult;
          }
          verifyOtpResult.calls.push(args);
          return verifyOtpResult.result;
        },
        setSession: async (args) => { recoverySessionCalls.push(args); return recoverySessionResult; },
        updateUser: async (args) => { recoveryPasswordCalls.push(args); return recoveryPasswordResult; },
      },
    }),
  },
};

const app = express();
app.use(express.json());
app.use('/api/auth', require('../src/routes/auth'));
let server;
let base;
before(async () => {
  server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  base = `http://127.0.0.1:${server.address().port}/api/auth`;
});
after(async () => new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));

const post = (path, body) => fetch(`${base}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const registration = { email: 'user@example.com', password: 'Password1234', name: 'Test User', phone: '1234567890' };

test('signup uses Supabase Auth and creates only a matching application profile', async () => {
  signupCalls.length = 0;
  dbQueries.length = 0;
  signupResult = { data: { user: { id: testId, email: registration.email, identities: [{ id: 'identity' }] }, session: null }, error: null };
  const response = await post('/register', registration);
  assert.equal(response.status, 201);
  const payload = await response.json();
  assert.equal(payload.success, true);
  assert.equal(payload.requiresVerification, true);
  assert.equal(signupCalls.length, 1);
  assert.equal(signupCalls[0].email, registration.email);
  assert.equal(signupCalls[0].password, registration.password);
  assert.equal(signupCalls[0].options.data.name, registration.name);
  assert.equal(signupCalls[0].options.data.phone, registration.phone);
  assert.match(signupCalls[0].options.emailRedirectTo, /^https:\/\/frontend\.example(?:\/|\?|$)/);
  assert.ok(dbQueries.some(({ sql }) => /INSERT INTO public\.users/i.test(sql)));
  assert.ok(!dbQueries.some(({ sql }) => /INSERT INTO auth\.users/i.test(sql)));
});

test('signup failure returns an error and never claims that email was sent', async () => {
  dbQueries.length = 0;
  signupResult = { data: { user: null, session: null }, error: { status: 503, message: 'Test upstream failure' } };
  const response = await post('/register', registration);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).success, false);
  assert.ok(!dbQueries.some(({ sql }) => /INSERT INTO public\.users/i.test(sql)));
});

test('signup validation errors are not reported as an outage', async () => {
  signupResult = { data: { user: null, session: null }, error: { status: 422, code: 'weak_password' } };
  const response = await post('/register', registration);
  assert.equal(response.status, 400);
  assert.equal((await response.json()).success, false);
});

test('duplicate or obfuscated signup does not overwrite an existing profile', async () => {
  dbQueries.length = 0;
  signupResult = { data: { user: { id: testId, identities: [] }, session: null }, error: null };
  const response = await post('/register', registration);
  assert.ok(response.status < 500);
  assert.ok(!dbQueries.some(({ sql }) => /INSERT INTO public\.users/i.test(sql)));
});

test('signup reports an error when Supabase email confirmation is disabled', async () => {
  dbQueries.length = 0;
  signupResult = { data: { user: { id: testId, identities: [{ id: 'identity' }], email_confirmed_at: '2026-01-01T00:00:00Z' }, session: { access_token: 'test-token' } }, error: null };
  const response = await post('/register', registration);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).success, false);
  assert.ok(!dbQueries.some(({ sql }) => /INSERT INTO public\.users/i.test(sql)));
});

test('a signup with no user reports a failure and never inserts a profile', async () => {
  dbQueries.length = 0;
  signupResult = { data: { user: null, session: null }, error: null };
  const response = await post('/register', registration);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).success, false);
  assert.ok(!dbQueries.some(({ sql }) => /INSERT INTO public\.users/i.test(sql)));
});

test('resend uses Supabase Auth and preserves rate-limit errors', async () => {
  resendCalls.length = 0;
  resendResult = { data: {}, error: null };
  const success = await post('/resend-confirmation', { email: registration.email });
  assert.equal(success.status, 200);
  assert.equal(resendCalls[0].type, 'signup');
  assert.equal(resendCalls[0].email, registration.email);
  assert.match(resendCalls[0].options.emailRedirectTo, /^https:\/\/frontend\.example(?:\/|\?|$)/);

  resendResult = { data: null, error: { status: 429, message: 'Test rate limit' } };
  const limited = await post('/resend-confirmation', { email: registration.email });
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).success, false);

  resendResult = { data: null, error: { status: 503, message: 'Test delivery failure' } };
  const failed = await post('/resend-confirmation', { email: registration.email });
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).success, false);
});

test('signup OTP is verified by Supabase and rejects expired codes without leaking details', async () => {
  verifyOtpResult = { calls: [], result: { data: { user: { id: testId } }, error: null } };
  const verified = await post('/verify-signup-otp', { email: registration.email, token: '123456' });
  assert.equal(verified.status, 200);
  assert.equal(verifyOtpResult.calls.length, 1);
  assert.deepEqual(verifyOtpResult.calls[0], { email: registration.email, token: '123456', type: 'signup' });

  verifyOtpResult = { calls: [], result: { data: null, error: { status: 400, code: 'otp_expired' } } };
  const expired = await post('/verify-signup-otp', { email: registration.email, token: '123456' });
  assert.equal(expired.status, 400);
  assert.match((await expired.json()).message, /invalid or has expired/i);

  const malformed = await post('/verify-signup-otp', { email: registration.email, token: 'abc' });
  assert.equal(malformed.status, 400);
});

test('password recovery uses Supabase email delivery and resets with its recovery OTP', async () => {
  recoveryEmailCalls.length = 0;
  recoveryOtpCalls.length = 0;
  recoverySessionCalls.length = 0;
  recoveryPasswordCalls.length = 0;
  recoveryEmailResult = { data: {}, error: null };
  const requested = await post('/forgot-password', { email: registration.email });
  assert.equal(requested.status, 200);
  assert.equal(recoveryEmailCalls.length, 1);
  assert.equal(recoveryEmailCalls[0], registration.email);

  recoveryOtpResult = {
    data: { user: { id: testId }, session: { access_token: 'recovery-access', refresh_token: 'recovery-refresh' } },
    error: null,
  };
  recoverySessionResult = { data: { session: {} }, error: null };
  recoveryPasswordResult = { data: { user: { id: testId } }, error: null };
  const reset = await post('/reset-password', { email: registration.email, token: '654321', newPassword: 'NewPassword1234' });
  assert.equal(reset.status, 200);
  assert.deepEqual(recoveryOtpCalls[0], { email: registration.email, token: '654321', type: 'recovery' });
  assert.deepEqual(recoverySessionCalls[0], { access_token: 'recovery-access', refresh_token: 'recovery-refresh' });
  assert.deepEqual(recoveryPasswordCalls[0], { password: 'NewPassword1234' });

  recoveryOtpResult = { data: null, error: { status: 400, code: 'otp_expired' } };
  const expired = await post('/reset-password', { email: registration.email, token: '654321', newPassword: 'NewPassword1234' });
  assert.equal(expired.status, 400);

  recoveryEmailResult = { data: null, error: { status: 429, code: 'over_email_send_rate_limit' } };
  const limited = await post('/forgot-password', { email: registration.email });
  assert.equal(limited.status, 429);
});

test('registration reports a profile failure without claiming complete success', async () => {
  signupResult = { data: { user: { id: testId, email: registration.email, identities: [{ id: 'identity' }] }, session: null }, error: null };
  profileFailure = true;
  try {
    const response = await post('/register', registration);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).success, false);
  } finally {
    profileFailure = false;
  }
});
