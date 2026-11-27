-- Manual support reference only: do not run through the application migration
-- runner. On hosted Supabase, the Auth service owner must reconcile this
-- schema and its migration history. Contact Supabase Support before applying.
--
-- This mirrors Supabase Auth migration 20261116120000 for the missing fields
-- that cause /auth/v1/admin/custom-providers to return HTTP 500.

ALTER TABLE ONLY auth.custom_oauth_providers
    ADD COLUMN IF NOT EXISTS client_auth_method text NOT NULL DEFAULT 'client_secret',
    ADD COLUMN IF NOT EXISTS client_assertion_audience text NULL;
