-- VOX core schema for Neon Postgres.
-- Enable Managed Better Auth (and the Data API if you want RLS policies) before
-- running this migration. SERVER-SIDE CODE ONLY: the DATABASE_URL must never be
-- sent to the browser.

CREATE TABLE IF NOT EXISTS public.vox_profiles (
  user_id uuid PRIMARY KEY,
  profile text NOT NULL DEFAULT 'standard'
    CHECK (profile IN ('standard', 'blind', 'elderly')),
  display_name text CHECK (display_name IS NULL OR char_length(display_name) <= 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.vox_settings (
  user_id uuid PRIMARY KEY,
  prefs jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.vox_reminders (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  due_at timestamptz NOT NULL,
  notified boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.vox_contacts (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  phone text NOT NULL CHECK (char_length(phone) BETWEEN 1 AND 40),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.vox_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  workspace text NOT NULL CHECK (workspace IN ('general', 'farm', 'access', 'fix')),
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 4000),
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS vox_reminders_user_due_idx
  ON public.vox_reminders (user_id, due_at);
CREATE INDEX IF NOT EXISTS vox_contacts_user_created_idx
  ON public.vox_contacts (user_id, created_at);
CREATE INDEX IF NOT EXISTS vox_conversations_user_position_idx
  ON public.vox_conversations (user_id, position);

CREATE OR REPLACE FUNCTION public.vox_touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS vox_profiles_touch_updated_at ON public.vox_profiles;
CREATE TRIGGER vox_profiles_touch_updated_at
  BEFORE UPDATE ON public.vox_profiles
  FOR EACH ROW EXECUTE FUNCTION public.vox_touch_updated_at();

DROP TRIGGER IF EXISTS vox_settings_touch_updated_at ON public.vox_settings;
CREATE TRIGGER vox_settings_touch_updated_at
  BEFORE UPDATE ON public.vox_settings
  FOR EACH ROW EXECUTE FUNCTION public.vox_touch_updated_at();

DROP TRIGGER IF EXISTS vox_reminders_touch_updated_at ON public.vox_reminders;
CREATE TRIGGER vox_reminders_touch_updated_at
  BEFORE UPDATE ON public.vox_reminders
  FOR EACH ROW EXECUTE FUNCTION public.vox_touch_updated_at();

DROP TRIGGER IF EXISTS vox_contacts_touch_updated_at ON public.vox_contacts;
CREATE TRIGGER vox_contacts_touch_updated_at
  BEFORE UPDATE ON public.vox_contacts
  FOR EACH ROW EXECUTE FUNCTION public.vox_touch_updated_at();

-- Row-Level Security is a second layer for the Neon Data API. The Express API
-- always filters by the authenticated Neon user id from the managed session.
DO $$
DECLARE
  table_name text;
BEGIN
  IF to_regprocedure('auth.user_id()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    RETURN;
  END IF;

  FOREACH table_name IN ARRAY ARRAY[
    'vox_profiles', 'vox_settings', 'vox_reminders', 'vox_contacts', 'vox_conversations'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'vox_own_' || table_name, table_name);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL TO authenticated '
      'USING (auth.user_id()::uuid = user_id) '
      'WITH CHECK (auth.user_id()::uuid = user_id)',
      'vox_own_' || table_name,
      table_name
    );
  END LOOP;

  EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON '
    'public.vox_profiles, public.vox_settings, public.vox_reminders, '
    'public.vox_contacts, public.vox_conversations TO authenticated';
END;
$$;
