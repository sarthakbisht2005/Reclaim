const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const pool = require('../config/database');
const { 
  validateRegister, 
  validateLogin, 
  validateResendConfirmation, 
  validateVerifyEmail,
  validateVerifySignupOtp,
  validateForgotPassword,
  validateResetPassword
} = require('../validators/authValidator');
const { authenticateToken } = require('../middleware/auth');
const { clearSessionCookie, createAccessToken, setSessionCookie } = require('../utils/session');
const env = require('../config/env');
const { getPrimaryFrontendUrl } = require('../utils/frontendUrl');
const { createAuthClient } = require('../config/supabaseAuth');

const router = express.Router();

// Rate limiter for auth endpoints (brute-force protection)
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: Number(process.env.AUTH_RATE_LIMIT_MAX || (process.env.NODE_ENV === 'development' ? 100 : 15)),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many authentication attempts. Please try again in a few minutes.'
  }
});

const passwordChangeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.PASSWORD_CHANGE_RATE_LIMIT_MAX || 5),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many password change attempts. Please try again later.'
  }
});

// 1. REGISTER - Supabase Auth creates the account and sends confirmation email.
router.post('/register', authLimiter, validateRegister, async (req, res) => {
  try {
    const { email, password, name, phone } = req.body;
    const normalizedEmail = email.toLowerCase().trim();
    const redirectTo = `${getPrimaryFrontendUrl(env.frontendUrl)}/?verified=true`;
    const supabase = createAuthClient();
    const { data, error } = await supabase.auth.signUp({
      email: normalizedEmail,
      password,
      options: {
        data: { name: name.trim(), phone: phone?.trim() || null },
        emailRedirectTo: redirectTo,
      },
    });

    if (error) {
      console.error('Supabase signup failed:', error.code || error.status || 'unknown_error');
      if (error.status === 429) {
        return res.status(429).json({ success: false, message: 'Too many requests. Please wait before trying again.' });
      }
      if (['weak_password', 'validation_failed', 'email_address_invalid'].includes(error.code)) {
        return res.status(400).json({
          success: false,
          message: 'Please check your email and password and try again.'
        });
      }
      return res.status(503).json({
        success: false,
        message: 'Unable to complete registration or send the confirmation email. Please try again later.'
      });
    }

    // Supabase can return an obfuscated user with no identities for an existing
    // confirmed account. Never insert an application profile for that object.
    const user = data?.user;
    if (!user?.id) {
      console.error('Supabase signup returned no user.');
      return res.status(503).json({
        success: false,
        message: 'Unable to complete registration. Please try again later.'
      });
    }
    if (data?.session || user?.email_confirmed_at) {
      console.error('Supabase signup returned a confirmed session; email confirmation must be enabled.');
      return res.status(503).json({
        success: false,
        message: 'Email verification is not configured correctly. Please contact support.'
      });
    }

    if (user?.id && Array.isArray(user.identities) && user.identities.length > 0) {
      try {
        // The database trigger normally creates this profile; this fallback is
        // safe when it already exists and never changes an existing role.
        await pool.query(
          `INSERT INTO public.users (id, email, name, role, phone, is_verified, is_active)
           VALUES ($1::uuid, $2::text, $3::text, 'user', $4::text, false, true)
           ON CONFLICT (id) DO NOTHING`,
          [user.id, normalizedEmail, name.trim(), phone?.trim() || null]
        );
      } catch (profileError) {
        console.error('Could not initialize account profile:', profileError.code || 'database_error');
        return res.status(503).json({
          success: false,
          requiresVerification: true,
          message: 'Your account may have been created, but setup could not finish. Please contact support.'
        });
      }
      // A failed audit insert must not falsely claim that signup or mail
      // failed after Supabase has already processed the request.
      try {
        await pool.query(
          `INSERT INTO public.audit_logs (user_id, action, table_name, record_id, new_values, ip_address)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6::inet)`,
          [
            user.id, 'REGISTER_PENDING_CONFIRMATION', 'users', user.id,
            JSON.stringify({ email: normalizedEmail, name: name.trim(), role: 'user' }),
            req.ip && (req.ip.includes('.') || req.ip.includes(':')) ? req.ip : '127.0.0.1',
          ]
        );
      } catch (auditError) {
        console.error('Could not record registration audit:', auditError.code || 'database_error');
      }
    }

    // Keep the response neutral when Supabase deliberately hides whether an
    // account already exists.
    return res.status(201).json({
      success: true,
      requiresVerification: true,
      message: 'If this address can be registered, check your email for a confirmation link.',
      data: { email: normalizedEmail, requiresVerification: true },
    });
  } catch (error) {
    console.error('Registration failed:', error.code || 'configuration_error');
    return res.status(503).json({ success: false, message: 'Registration is temporarily unavailable. Please try again later.' });
  }
});

// 2. RESEND CONFIRMATION EMAIL - Supabase owns tokens and email delivery.
router.post('/resend-confirmation', authLimiter, validateResendConfirmation, async (req, res) => {
  try {
    const email = req.body.email.toLowerCase().trim();
    const supabase = createAuthClient();
    const { error } = await supabase.auth.resend({
      type: 'signup',
      email,
      options: { emailRedirectTo: `${getPrimaryFrontendUrl(env.frontendUrl)}/?verified=true` },
    });

    if (error) {
      console.error('Supabase confirmation resend failed:', error.code || error.status || 'unknown_error');
      if (error.status === 429) {
        return res.status(429).json({ success: false, message: 'Please wait before requesting another confirmation email.' });
      }
      return res.status(503).json({ success: false, message: 'Unable to send a confirmation email. Please try again later.' });
    }

    return res.json({
      success: true,
      message: 'If this account can receive a confirmation email, check your inbox. Contact support if it does not arrive.',
    });
  } catch (error) {
    console.error('Confirmation resend failed:', error.code || 'configuration_error');
    return res.status(503).json({ success: false, message: 'Confirmation email is temporarily unavailable. Please try again later.' });
  }
});

// 3. VERIFY SIGNUP OTP - Supabase owns the confirmation token and expiry.
router.post('/verify-signup-otp', authLimiter, validateVerifySignupOtp, async (req, res) => {
  try {
    const email = req.body.email.toLowerCase().trim();
    const token = req.body.token.trim();
    const supabase = createAuthClient();
    const { error } = await supabase.auth.verifyOtp({ email, token, type: 'signup' });

    if (error) {
      // Do not expose whether this email has an account or how a token failed.
      console.error('Supabase signup OTP verification failed:', error.code || error.status || 'unknown_error');
      return res.status(400).json({
        success: false,
        message: 'That verification code is invalid or has expired. Request a new code and try again.'
      });
    }

    return res.json({
      success: true,
      message: 'Email verified successfully. You can now sign in.'
    });
  } catch (error) {
    console.error('Signup OTP verification failed:', error.code || 'configuration_error');
    return res.status(503).json({
      success: false,
      message: 'Email verification is temporarily unavailable. Please try again later.'
    });
  }
});

// 4. VERIFY EMAIL (legacy POST JSON links created before Supabase Auth).
router.post('/verify-email', authLimiter, validateVerifyEmail, async (req, res) => {
  const client = await pool.connect();
  try {
    const { email, token } = req.body;
    const normalizedEmail = email.toLowerCase().trim();

    const authResult = await client.query(
      `SELECT id, email, confirmation_token, confirmation_sent_at, email_confirmed_at, confirmed_at
       FROM auth.users
       WHERE lower(email) = lower($1)`,
      [normalizedEmail]
    );

    if (authResult.rows.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Verification failed. No matching account found.'
      });
    }

    const authUser = authResult.rows[0];

    // Already confirmed?
    if (authUser.email_confirmed_at || authUser.confirmed_at) {
      return res.json({
        success: true,
        alreadyVerified: true,
        message: 'Your email is already verified. You can proceed to sign in.'
      });
    }

    // Validate confirmation token
    if (!authUser.confirmation_token || authUser.confirmation_token !== token.trim() ||
        !authUser.confirmation_sent_at || Date.now() - new Date(authUser.confirmation_sent_at).getTime() > 24 * 60 * 60 * 1000 ||
        new Date(authUser.confirmation_sent_at).getTime() > Date.now()) {
      return res.status(400).json({
        success: false,
        message: 'Invalid or expired confirmation token. Please request a new verification email.'
      });
    }

    await client.query('BEGIN');

    // Mark confirmed in auth.users
    const confirmationResult = await client.query(
      `UPDATE auth.users 
       SET email_confirmed_at = now(),
           confirmation_token = NULL,
           updated_at = now()
       WHERE id = $1 AND confirmation_token = $2 AND email_confirmed_at IS NULL
         AND confirmation_sent_at BETWEEN now() - interval '24 hours' AND now()
       RETURNING id`,
      [authUser.id, token.trim()]
    );

    if (!confirmationResult.rows.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Invalid or expired confirmation token. Please request a new verification email.' });
    }

    // Mark verified in public.users
    await client.query(
      `UPDATE public.users 
       SET is_verified = true, updated_at = now()
       WHERE id = $1`,
      [authUser.id]
    );

    // Audit log
    await client.query(
      `INSERT INTO public.audit_logs (user_id, action, table_name, record_id, ip_address)
       VALUES ($1, 'EMAIL_VERIFIED', 'users', $1, $2)`,
      [authUser.id, req.ip && (req.ip.includes('.') || req.ip.includes(':')) ? req.ip : '127.0.0.1']
    );

    await client.query('COMMIT');

    res.json({
      success: true,
      message: 'Email verified successfully! You may now sign in to your Graphic Era account.'
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Email verification error:', error);
    res.status(500).json({
      success: false,
      message: 'Email verification failed. Please try again.'
    });
  } finally {
    client.release();
  }
});

// 4. VERIFY EMAIL (GET via browser link)
router.get('/verify-email', authLimiter, async (req, res) => {
  const { token, email } = req.query;
  const baseUrl = getPrimaryFrontendUrl(env.frontendUrl);

  if (!token || !email) {
    return res.redirect(`${baseUrl}?verification_error=missing_parameters`);
  }

  try {
    const normalizedEmail = String(email).toLowerCase().trim();
    const authResult = await pool.query(
      `SELECT id, confirmation_token, confirmation_sent_at, email_confirmed_at, confirmed_at
       FROM auth.users 
       WHERE lower(email) = lower($1)`,
      [normalizedEmail]
    );

    if (authResult.rows.length === 0) {
      return res.redirect(`${baseUrl}?verification_error=user_not_found`);
    }

    const authUser = authResult.rows[0];

    if (authUser.email_confirmed_at || authUser.confirmed_at) {
      return res.redirect(`${baseUrl}?verified=true&already=true`);
    }

    if (!authUser.confirmation_token || authUser.confirmation_token !== String(token).trim() ||
        !authUser.confirmation_sent_at || Date.now() - new Date(authUser.confirmation_sent_at).getTime() > 24 * 60 * 60 * 1000 ||
        new Date(authUser.confirmation_sent_at).getTime() > Date.now()) {
      return res.redirect(`${baseUrl}?verification_error=invalid_token`);
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const confirmationResult = await client.query(
        `UPDATE auth.users
         SET email_confirmed_at = now(), confirmation_token = NULL, updated_at = now()
         WHERE id = $1 AND confirmation_token = $2 AND email_confirmed_at IS NULL
           AND confirmation_sent_at BETWEEN now() - interval '24 hours' AND now()
         RETURNING id`,
        [authUser.id, String(token).trim()]
      );
      if (!confirmationResult.rows.length) {
        await client.query('ROLLBACK');
        return res.redirect(`${baseUrl}?verification_error=invalid_token`);
      }

      await client.query(
        `UPDATE public.users SET is_verified = true, updated_at = now() WHERE id = $1`,
        [authUser.id]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    return res.redirect(`${baseUrl}?verified=true`);
  } catch (err) {
    console.error('GET verify-email error:', err);
    return res.redirect(`${baseUrl}?verification_error=server_error`);
  }
});

// 5. LOGIN - Strictly validates confirmed-email status before granting access
router.post('/login', authLimiter, validateLogin, async (req, res) => {
  try {
    const { email, password } = req.body;
    const normalizedEmail = email.toLowerCase().trim();

    // Verify credentials against Supabase auth.users
    const authResult = await pool.query(
      `SELECT id, email, encrypted_password, banned_until, email_confirmed_at, confirmed_at
       FROM auth.users
       WHERE lower(email) = lower($1)`,
      [normalizedEmail]
    );

    if (authResult.rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: 'Invalid credentials. Please verify your email and password.'
      });
    }

    const authUser = authResult.rows[0];

    // Check account suspension
    if (authUser.banned_until && new Date(authUser.banned_until) > new Date()) {
      return res.status(403).json({
        success: false,
        message: 'This account has been suspended by campus administration.'
      });
    }

    // Verify password against auth.users encrypted_password
    const isValidPassword = await bcrypt.compare(password, authUser.encrypted_password);
    if (!isValidPassword) {
      return res.status(401).json({
        success: false,
        message: 'Invalid credentials. Please check your email and password.'
      });
    }

    // ENFORCE EMAIL CONFIRMATION STATUS
    const isEmailConfirmed = !!(authUser.email_confirmed_at || authUser.confirmed_at);
    if (!isEmailConfirmed) {
      return res.status(403).json({
        success: false,
        requiresVerification: true,
        email: authUser.email,
        message: 'Your email address has not been confirmed yet. Please verify your email via the link sent to your inbox before logging in.'
      });
    }

    // Fetch application data from public.users linked through UUID
    let profileResult = await pool.query(
      `SELECT id, email, name, role, is_active, is_verified, is_blacklisted, blacklist_reason, auth_version
       FROM public.users
       WHERE id = $1`,
      [authUser.id]
    );

    if (profileResult.rows.length === 0) {
      // Auto-sync profile if not present
      profileResult = await pool.query(
        `INSERT INTO public.users (id, email, name, role, is_active, is_verified)
         VALUES ($1, $2, split_part($2, '@', 1), 'user', true, true)
         ON CONFLICT (id) DO UPDATE SET email = excluded.email, is_verified = true
         RETURNING id, email, name, role, is_active, is_verified, is_blacklisted, blacklist_reason, auth_version`,
        [authUser.id, authUser.email]
      );
    }

    const user = profileResult.rows[0];

    if (user.is_blacklisted) {
      return res.status(403).json({
        success: false,
        message: `Account is blacklisted: ${user.blacklist_reason || 'Violated campus community rules'}`
      });
    }

    if (!user.is_active) {
      return res.status(403).json({
        success: false,
        message: 'Account is deactivated. Please contact campus security desk.'
      });
    }

    // Update last_sign_in_at in auth.users
    await pool.query(
      'UPDATE auth.users SET last_sign_in_at = now() WHERE id = $1',
      [authUser.id]
    );

    const token = createAccessToken(user);
    setSessionCookie(res, user);

    // Log the login event
    await pool.query(
      `INSERT INTO public.audit_logs (user_id, action, table_name, record_id, ip_address)
       VALUES ($1, $2, $3, $4, $5)`,
      [user.id, 'LOGIN', 'users', user.id, req.ip && (req.ip.includes('.') || req.ip.includes(':')) ? req.ip : '127.0.0.1']
    );

    res.json({
      success: true,
      message: 'Login successful',
      data: {
        token,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          is_verified: user.is_verified
        }
      }
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({
      success: false,
      message: 'Login failed. Please try again.'
    });
  }
});

// 6. FORGOT PASSWORD (REQUEST RESET LINK)
router.post('/forgot-password', authLimiter, validateForgotPassword, async (req, res) => {
  try {
    const { email } = req.body;
    const normalizedEmail = email.toLowerCase().trim();

    // Supabase owns reset OTPs and sends the recovery email through its
    // configured SMTP provider (Brevo). This intentionally avoids a separate
    // Vercel/Nodemailer credential set for password recovery.
    const supabase = createAuthClient();
    const { error } = await supabase.auth.resetPasswordForEmail(normalizedEmail);

    if (error) {
      console.error('Supabase password recovery request failed:', error.code || error.status || 'unknown_error');
      if (error.status === 429) {
        return res.status(429).json({ success: false, message: 'Please wait before requesting another reset code.' });
      }
      return res.status(503).json({ success: false, message: 'Password reset email is temporarily unavailable. Please try again later.' });
    }

    res.json({
      success: true,
      requiresOtp: true,
      message: 'If an account exists, check your email for a six-digit reset code.'
    });
  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to process password reset request. Please try again.'
    });
  }
});

// 7. RESET PASSWORD (SUBMIT NEW PASSWORD WITH TOKEN)
router.post('/reset-password', authLimiter, validateResetPassword, async (req, res) => {
  const { email, token, newPassword } = req.body;
  const normalizedEmail = email.toLowerCase().trim();

  // New Supabase recovery emails provide a six-digit one-time password.
  // Keep the legacy opaque-token path below temporarily so existing reset
  // links remain usable until they expire.
  if (/^\d{6}$/.test(token.trim())) {
    try {
      const supabase = createAuthClient();
      const { data, error } = await supabase.auth.verifyOtp({
        email: normalizedEmail,
        token: token.trim(),
        type: 'recovery',
      });

      if (error || !data?.session || !data?.user?.id) {
        console.error('Supabase recovery OTP verification failed:', error?.code || error?.status || 'missing_session');
        return res.status(400).json({ success: false, message: 'That reset code is invalid or has expired. Request a new code and try again.' });
      }

      // Authenticate a request-scoped client with the short-lived recovery
      // session, then use Supabase Auth to update the password securely.
      const recoveryClient = createAuthClient();
      const { error: sessionError } = await recoveryClient.auth.setSession({
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
      });
      if (sessionError) {
        console.error('Supabase recovery session setup failed:', sessionError.code || sessionError.status || 'unknown_error');
        return res.status(503).json({ success: false, message: 'Password reset is temporarily unavailable. Please try again later.' });
      }

      const { error: updateError } = await recoveryClient.auth.updateUser({ password: newPassword });
      if (updateError) {
        console.error('Supabase password update failed:', updateError.code || updateError.status || 'unknown_error');
        return res.status(400).json({ success: false, message: 'Unable to reset the password. Please choose a stronger password and try again.' });
      }

      // Existing REclaim session cookies carry this version, so bumping it
      // revokes them after a password change.
      await pool.query('UPDATE public.users SET auth_version = auth_version + 1, updated_at = now() WHERE id = $1', [data.user.id]);
      return res.json({ success: true, message: 'Password has been reset successfully. Please sign in with your new password.' });
    } catch (error) {
      console.error('Supabase password recovery failed:', error.code || 'configuration_error');
      return res.status(503).json({ success: false, message: 'Password reset is temporarily unavailable. Please try again later.' });
    }
  }

  const client = await pool.connect();
  try {
    const saltRounds = 12;
    const hashedPassword = await bcrypt.hash(newPassword, saltRounds);

    await client.query('BEGIN');

    // Update password in auth.users and clear recovery token
    const authResult = await client.query(
      `UPDATE auth.users 
       SET encrypted_password = $1, recovery_token = NULL, updated_at = now()
       WHERE lower(email) = lower($2) AND recovery_token = $3
         AND recovery_sent_at BETWEEN now() - interval '1 hour' AND now()
       RETURNING id`,
      [hashedPassword, normalizedEmail, token.trim()]
    );

    if (!authResult.rows.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'Invalid or expired password reset token.' });
    }
    const authUser = authResult.rows[0];

    // Invalidate existing sessions by incrementing auth_version
    await client.query(
      `UPDATE public.users 
       SET auth_version = auth_version + 1, updated_at = now()
       WHERE id = $1`,
      [authUser.id]
    );

    // Audit log
    await client.query(
      `INSERT INTO public.audit_logs (user_id, action, table_name, record_id, ip_address)
       VALUES ($1, 'PASSWORD_RESET_COMPLETED', 'users', $1, $2)`,
      [authUser.id, req.ip && (req.ip.includes('.') || req.ip.includes(':')) ? req.ip : '127.0.0.1']
    );

    await client.query('COMMIT');

    res.json({
      success: true,
      message: 'Your password has been successfully reset! You may now sign in with your new credentials.'
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Reset password error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to reset password. Please try again.'
    });
  } finally {
    client.release();
  }
});

// 8. GET CURRENT USER PROFILE
router.get('/profile', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, email, name, role, phone, avatar_url, is_verified, created_at 
       FROM public.users WHERE id = $1`,
      [req.user.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'User profile not found'
      });
    }

    res.json({
      success: true,
      data: { user: result.rows[0] }
    });
  } catch (error) {
    console.error('Profile fetch error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch user profile'
    });
  }
});

// 9. UPDATE USER PROFILE
router.put('/profile', authenticateToken, async (req, res) => {
  try {
    const { name, phone } = req.body;
    const userId = req.user.id;

    if (name !== undefined && (typeof name !== 'string' || name.trim().length < 2 || name.trim().length > 100)) {
      return res.status(400).json({ success: false, message: 'Name must be between 2 and 100 characters' });
    }

    if (phone !== undefined && (typeof phone !== 'string' || phone.length > 32)) {
      return res.status(400).json({ success: false, message: 'Phone number is invalid' });
    }

    const result = await pool.query(
      `UPDATE public.users 
       SET name = COALESCE($1, name), 
           phone = COALESCE($2, phone),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3 
       RETURNING id, email, name, role, phone, avatar_url, is_verified, updated_at`,
      [name?.trim(), phone?.trim() || null, userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'User profile not found'
      });
    }

    // Sync metadata to auth.users raw_user_meta_data
    await pool.query(
      `UPDATE auth.users
       SET raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) || $1::jsonb,
           updated_at = now()
       WHERE id = $2::uuid`,
      [JSON.stringify({ name: result.rows[0].name, phone: result.rows[0].phone || null }), userId]
    );

    // Audit log
    await pool.query(
      `INSERT INTO public.audit_logs (user_id, action, table_name, record_id, new_values, ip_address)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        userId,
        'UPDATE_PROFILE',
        'users',
        userId,
        JSON.stringify({ name: result.rows[0].name, phone: result.rows[0].phone }),
        req.ip && (req.ip.includes('.') || req.ip.includes(':')) ? req.ip : '127.0.0.1'
      ]
    );

    res.json({
      success: true,
      message: 'Profile updated successfully',
      data: { user: result.rows[0] }
    });
  } catch (error) {
    console.error('Profile update error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to update profile'
    });
  }
});

// 10. CHANGE PASSWORD
router.put('/change-password', authenticateToken, passwordChangeLimiter, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const userId = req.user.id;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        message: 'Current password and new password are required'
      });
    }

    if (newPassword.length < 10 || !/[a-z]/.test(newPassword) || !/[A-Z]/.test(newPassword) || !/\d/.test(newPassword)) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 10 characters with uppercase, lowercase, and a number'
      });
    }

    const authResult = await pool.query(
      'SELECT encrypted_password FROM auth.users WHERE id = $1',
      [userId]
    );

    if (authResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'User credentials not found'
      });
    }

    const isValidPassword = await bcrypt.compare(
      currentPassword,
      authResult.rows[0].encrypted_password
    );

    if (!isValidPassword) {
      return res.status(400).json({
        success: false,
        message: 'Current password is incorrect'
      });
    }

    const saltRounds = 12;
    const hashedNewPassword = await bcrypt.hash(newPassword, saltRounds);

    await pool.query(
      `UPDATE auth.users
       SET encrypted_password = $1, updated_at = now()
       WHERE id = $2`,
      [hashedNewPassword, userId]
    );

    const updateResult = await pool.query(
      `UPDATE public.users
       SET auth_version = auth_version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
       RETURNING id, email, name, role, auth_version`,
      [userId]
    );

    setSessionCookie(res, updateResult.rows[0]);

    await pool.query(
      `INSERT INTO public.audit_logs (user_id, action, table_name, record_id, ip_address)
       VALUES ($1, $2, $3, $4, $5)`,
      [userId, 'CHANGE_PASSWORD', 'users', userId, req.ip && (req.ip.includes('.') || req.ip.includes(':')) ? req.ip : '127.0.0.1']
    );

    res.json({
      success: true,
      message: 'Password changed successfully'
    });
  } catch (error) {
    console.error('Password change error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to change password'
    });
  }
});

// 11. LOGOUT
router.post('/logout', authenticateToken, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // auth_version is shared by a user's sessions, so logout revokes all of them.
    await client.query('UPDATE public.users SET auth_version = auth_version + 1 WHERE id = $1', [req.user.id]);
    await client.query(
      `INSERT INTO public.audit_logs (user_id, action, table_name, record_id, ip_address)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.user.id, 'LOGOUT', 'users', req.user.id, req.ip && (req.ip.includes('.') || req.ip.includes(':')) ? req.ip : '127.0.0.1']
    );

    await client.query('COMMIT');

    clearSessionCookie(res);

    res.json({
      success: true,
      message: 'Logged out successfully'
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Logout error:', error);
    res.status(500).json({
      success: false,
      message: 'Logout failed'
    });
  } finally {
    client.release();
  }
});

module.exports = router;
