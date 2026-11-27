// Inspect a test user by default. Deletion requires an explicit ID and
// confirmation; never store service credentials or user IDs in this script.
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const { createClient } = require('@supabase/supabase-js');

const supabaseUrl = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const userId = process.env.TEST_USER_ID;
const args = process.argv.slice(2);
const deleteRequested = args.includes('--delete');
const confirmation = args.find((arg) => arg.startsWith('--confirm='))?.slice('--confirm='.length);
const validUserId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

if (!supabaseUrl || !serviceKey || !userId || !validUserId.test(userId)) {
  console.error('Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and a valid TEST_USER_ID in your environment.');
  process.exit(1);
}

if (deleteRequested && confirmation !== userId) {
  console.error('Deletion requires --delete and --confirm=<TEST_USER_ID>.');
  process.exit(1);
}

const supabase = createClient(supabaseUrl, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

async function main() {
  const { data, error } = await supabase.auth.admin.getUserById(userId);
  if (error || !data.user || data.user.id !== userId) {
    throw new Error('Could not verify the requested test user.');
  }
  console.log('Test user found:', userId);
  if (!deleteRequested) {
    console.log('Inspection only; no changes made.');
    return;
  }

  const { error: deleteError } = await supabase.auth.admin.deleteUser(userId);
  if (deleteError) throw new Error('Could not delete the requested test user.');
  console.log('Test user deleted.');
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
