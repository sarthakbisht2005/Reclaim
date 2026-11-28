const { createClient } = require('@supabase/supabase-js');
const env = require('./env');

// Create one client per request, so authentication state cannot leak between
// users in a shared serverless process.
function createAuthClient() {
  if (!env.supabaseUrl || !env.supabaseAnonKey) {
    throw new Error('Supabase Auth is not configured');
  }

  return createClient(env.supabaseUrl, env.supabaseAnonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

module.exports = { createAuthClient };
