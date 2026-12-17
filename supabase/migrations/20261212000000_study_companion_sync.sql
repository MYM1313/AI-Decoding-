-- Authorized Study-Session & Companion Synchronization Schema
-- Safe to run in Supabase SQL Editor (idempotent, non-destructive).
-- Enables Row Level Security (RLS) on all tables with restrictive authenticated
-- and paired-device access policies (no unrestricted public read/write).

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- 1. Authorized Study Sessions (owned by authenticated host user)
CREATE TABLE IF NOT EXISTS public.study_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  host_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  pairing_code text NOT NULL UNIQUE,
  session_label text NOT NULL DEFAULT 'Practice Study Session',
  status text NOT NULL DEFAULT 'active',
  sync_authorized boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '4 hours'),
  revoked_at timestamptz NULL,
  CONSTRAINT study_sessions_pairing_code_format CHECK (pairing_code ~ '^[A-Z0-9-]{4,16}$'),
  CONSTRAINT study_sessions_status_check CHECK (status IN ('active', 'paused', 'revoked', 'expired'))
);

CREATE INDEX IF NOT EXISTS idx_study_sessions_host_user
  ON public.study_sessions (host_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_study_sessions_active_code
  ON public.study_sessions (pairing_code)
  WHERE status = 'active' AND revoked_at IS NULL;

-- 2. Paired Companion Devices (joined only via validated pairing code RPC)
CREATE TABLE IF NOT EXISTS public.paired_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES public.study_sessions(id) ON DELETE CASCADE,
  device_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  device_name text NOT NULL DEFAULT 'Companion Screen',
  pairing_token_hash text NOT NULL,
  paired_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz NULL,
  CONSTRAINT paired_devices_session_device_unique UNIQUE (session_id, device_user_id)
);

CREATE INDEX IF NOT EXISTS idx_paired_devices_session
  ON public.paired_devices (session_id)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_paired_devices_user
  ON public.paired_devices (device_user_id);

-- 3. Synced Study Items (explicitly authorized practice content shared in session)
CREATE TABLE IF NOT EXISTS public.synced_study_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL REFERENCES public.study_sessions(id) ON DELETE CASCADE,
  host_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  client_item_id text NOT NULL,
  question text NOT NULL,
  options jsonb NOT NULL DEFAULT '[]'::jsonb,
  correct_option text NULL,
  answer text NULL,
  explanation text NULL,
  confidence double precision NULL,
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT synced_study_items_confidence_check CHECK (
    confidence IS NULL OR (confidence >= 0 AND confidence <= 1)
  ),
  CONSTRAINT synced_study_items_status_check CHECK (
    status IN ('active', 'processing', 'idle')
  )
);

CREATE INDEX IF NOT EXISTS idx_synced_study_items_session_created
  ON public.synced_study_items (session_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_synced_study_items_session_created_asc
  ON public.synced_study_items (session_id, created_at ASC, id ASC);

-- 4. Enable Row Level Security on all exposed tables
ALTER TABLE public.study_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.paired_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.synced_study_items ENABLE ROW LEVEL SECURITY;

-- Restrict base privileges: deny anonymous/public role direct table access
REVOKE ALL ON public.study_sessions FROM PUBLIC, anon;
REVOKE ALL ON public.paired_devices FROM PUBLIC, anon;
REVOKE ALL ON public.synced_study_items FROM PUBLIC, anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.study_sessions TO authenticated;
GRANT SELECT, UPDATE, DELETE ON public.paired_devices TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.synced_study_items TO authenticated;

-- 5. Non-recursive SECURITY DEFINER helper functions for RLS checks
CREATE OR REPLACE FUNCTION public.is_current_user_session_host(p_session_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.study_sessions ss
    WHERE ss.id = p_session_id
      AND ss.host_user_id = auth.uid()
  );
$$;

CREATE OR REPLACE FUNCTION public.is_current_user_paired_to_session(p_session_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.paired_devices pd
    WHERE pd.session_id = p_session_id
      AND pd.device_user_id = auth.uid()
      AND pd.revoked_at IS NULL
  );
$$;

REVOKE ALL ON FUNCTION public.is_current_user_session_host(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_current_user_paired_to_session(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_current_user_session_host(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_current_user_paired_to_session(uuid) TO authenticated;

-- 6. Restrictive RLS Policies (clear any legacy/permissive policies first)
DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT schemaname, tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('study_sessions', 'paired_devices', 'synced_study_items')
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', pol.policyname, pol.schemaname, pol.tablename);
  END LOOP;
END
$$;

DROP POLICY IF EXISTS "study_sessions_select_authorized" ON public.study_sessions;
CREATE POLICY "study_sessions_select_authorized"
  ON public.study_sessions
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() = host_user_id
    OR public.is_current_user_paired_to_session(id)
  );

DROP POLICY IF EXISTS "study_sessions_insert_host" ON public.study_sessions;
CREATE POLICY "study_sessions_insert_host"
  ON public.study_sessions
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = host_user_id);

DROP POLICY IF EXISTS "study_sessions_update_host" ON public.study_sessions;
CREATE POLICY "study_sessions_update_host"
  ON public.study_sessions
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = host_user_id)
  WITH CHECK (auth.uid() = host_user_id);

DROP POLICY IF EXISTS "study_sessions_delete_host" ON public.study_sessions;
CREATE POLICY "study_sessions_delete_host"
  ON public.study_sessions
  FOR DELETE
  TO authenticated
  USING (auth.uid() = host_user_id);

DROP POLICY IF EXISTS "paired_devices_select_authorized" ON public.paired_devices;
CREATE POLICY "paired_devices_select_authorized"
  ON public.paired_devices
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() = device_user_id
    OR public.is_current_user_session_host(session_id)
  );

DROP POLICY IF EXISTS "paired_devices_update_authorized" ON public.paired_devices;
CREATE POLICY "paired_devices_update_authorized"
  ON public.paired_devices
  FOR UPDATE
  TO authenticated
  USING (
    auth.uid() = device_user_id
    OR public.is_current_user_session_host(session_id)
  )
  WITH CHECK (
    auth.uid() = device_user_id
    OR public.is_current_user_session_host(session_id)
  );

DROP POLICY IF EXISTS "paired_devices_delete_authorized" ON public.paired_devices;
CREATE POLICY "paired_devices_delete_authorized"
  ON public.paired_devices
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() = device_user_id
    OR public.is_current_user_session_host(session_id)
  );

DROP POLICY IF EXISTS "synced_study_items_select_authorized" ON public.synced_study_items;
CREATE POLICY "synced_study_items_select_authorized"
  ON public.synced_study_items
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.study_sessions ss
      WHERE ss.id = synced_study_items.session_id
        AND ss.status = 'active'
        AND ss.sync_authorized = true
        AND ss.revoked_at IS NULL
        AND ss.expires_at > now()
        AND (
          ss.host_user_id = auth.uid()
          OR public.is_current_user_paired_to_session(ss.id)
        )
    )
  );

DROP POLICY IF EXISTS "synced_study_items_insert_host" ON public.synced_study_items;
CREATE POLICY "synced_study_items_insert_host"
  ON public.synced_study_items
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() = host_user_id
    AND EXISTS (
      SELECT 1
      FROM public.study_sessions ss
      WHERE ss.id = synced_study_items.session_id
        AND ss.host_user_id = auth.uid()
        AND ss.status = 'active'
        AND ss.sync_authorized = true
        AND ss.revoked_at IS NULL
        AND ss.expires_at > now()
    )
  );

DROP POLICY IF EXISTS "synced_study_items_update_host" ON public.synced_study_items;
CREATE POLICY "synced_study_items_update_host"
  ON public.synced_study_items
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = host_user_id)
  WITH CHECK (auth.uid() = host_user_id);

DROP POLICY IF EXISTS "synced_study_items_delete_host" ON public.synced_study_items;
CREATE POLICY "synced_study_items_delete_host"
  ON public.synced_study_items
  FOR DELETE
  TO authenticated
  USING (auth.uid() = host_user_id);

-- 7. Secure Pairing RPCs (prevent pairing-code enumeration and store hashed browser credentials)
DROP FUNCTION IF EXISTS public.pair_companion_device(text, text);
DROP FUNCTION IF EXISTS public.pair_companion_device(text, text, text);

CREATE OR REPLACE FUNCTION public.pair_companion_device(
  p_pairing_code text,
  p_device_name text DEFAULT 'Companion Screen',
  p_device_credential text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_clean_code text := upper(regexp_replace(coalesce(p_pairing_code, ''), '[^A-Za-z0-9-]', '', 'g'));
  v_clean_name text := left(coalesce(nullif(trim(p_device_name), ''), 'Companion Screen'), 80);
  v_clean_cred text := nullif(trim(coalesce(p_device_credential, '')), '');
  v_session public.study_sessions%ROWTYPE;
  v_device public.paired_devices%ROWTYPE;
  v_raw_token text;
  v_token_hash text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required before pairing a companion device.'
      USING ERRCODE = '42501';
  END IF;

  IF v_clean_code !~ '^[A-Z0-9-]{4,16}$' THEN
    RAISE EXCEPTION 'Invalid pairing code format.'
      USING ERRCODE = '22023';
  END IF;

  IF v_clean_cred IS NOT NULL AND length(v_clean_cred) < 32 THEN
    RAISE EXCEPTION 'Invalid device credential length.'
      USING ERRCODE = '22023';
  END IF;

  SELECT *
  INTO v_session
  FROM public.study_sessions
  WHERE pairing_code = v_clean_code
    AND status = 'active'
    AND sync_authorized = true
    AND revoked_at IS NULL
    AND expires_at > now()
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No active authorized study session found for this pairing code.'
      USING ERRCODE = 'P0002';
  END IF;

  v_raw_token := coalesce(v_clean_cred, encode(extensions.gen_random_bytes(32), 'hex'));
  v_token_hash := encode(extensions.digest(v_raw_token, 'sha256'), 'hex');

  INSERT INTO public.paired_devices (
    session_id,
    device_user_id,
    device_name,
    pairing_token_hash,
    paired_at,
    last_seen_at,
    revoked_at
  )
  VALUES (
    v_session.id,
    v_uid,
    v_clean_name,
    v_token_hash,
    now(),
    now(),
    NULL
  )
  ON CONFLICT (session_id, device_user_id)
  DO UPDATE SET
    device_name = EXCLUDED.device_name,
    pairing_token_hash = EXCLUDED.pairing_token_hash,
    paired_at = now(),
    last_seen_at = now(),
    revoked_at = NULL
  RETURNING *
  INTO v_device;

  RETURN jsonb_build_object(
    'deviceId', v_device.id,
    'sessionId', v_session.id,
    'deviceName', v_device.device_name,
    'pairingCode', v_session.pairing_code,
    'pairedAt', v_device.paired_at,
    'expiresAt', v_session.expires_at,
    'authUserId', v_uid
  );
END;
$$;

DROP FUNCTION IF EXISTS public.validate_companion_pairing(uuid, uuid);
DROP FUNCTION IF EXISTS public.validate_companion_pairing(uuid, uuid, text);

CREATE OR REPLACE FUNCTION public.validate_companion_pairing(
  p_session_id uuid,
  p_device_id uuid,
  p_device_credential text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_clean_cred text := nullif(trim(coalesce(p_device_credential, '')), '');
  v_expected_hash text;
  v_session public.study_sessions%ROWTYPE;
  v_device public.paired_devices%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'unauthenticated');
  END IF;

  SELECT *
  INTO v_device
  FROM public.paired_devices
  WHERE id = p_device_id
    AND session_id = p_session_id
    AND device_user_id = v_uid
  LIMIT 1;

  IF NOT FOUND OR v_device.revoked_at IS NOT NULL THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'device_revoked');
  END IF;

  IF v_clean_cred IS NULL THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'credential_missing');
  END IF;

  v_expected_hash := encode(extensions.digest(v_clean_cred, 'sha256'), 'hex');
  IF v_device.pairing_token_hash IS DISTINCT FROM v_expected_hash THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'credential_mismatch');
  END IF;

  SELECT *
  INTO v_session
  FROM public.study_sessions
  WHERE id = p_session_id
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'session_not_found');
  END IF;

  IF v_session.revoked_at IS NOT NULL OR v_session.status = 'revoked' THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'session_revoked');
  END IF;

  IF v_session.expires_at <= now() THEN
    RETURN jsonb_build_object('valid', false, 'reason', 'session_expired');
  END IF;

  UPDATE public.paired_devices
  SET last_seen_at = now()
  WHERE id = v_device.id;

  RETURN jsonb_build_object(
    'valid', true,
    'sessionStatus', v_session.status,
    'syncAuthorized', v_session.sync_authorized,
    'expiresAt', v_session.expires_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.revoke_companion_pairing(
  p_session_id uuid,
  p_device_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid uuid := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.paired_devices pd
  SET revoked_at = now()
  WHERE pd.id = p_device_id
    AND pd.session_id = p_session_id
    AND (
      pd.device_user_id = v_uid
      OR public.is_current_user_session_host(pd.session_id)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.pair_companion_device(text, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.validate_companion_pairing(uuid, uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.revoke_companion_pairing(uuid, uuid) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.pair_companion_device(text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.validate_companion_pairing(uuid, uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.revoke_companion_pairing(uuid, uuid) TO authenticated;

-- 8. Enable Supabase Realtime on authorized sync tables
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'synced_study_items'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.synced_study_items;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'study_sessions'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.study_sessions;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'paired_devices'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.paired_devices;
    END IF;
  END IF;
END
$$;
