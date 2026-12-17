-- Persistent Permanent Scanner ID & Multi-Device Companion Pairing Migration
-- Safe to run in Supabase SQL Editor (idempotent, non-destructive).
-- Preserves Row Level Security (RLS) on all tables with authenticated-only access.

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- 1. Permanent Scanner Identities (one persistent scanner ID per host user)
CREATE TABLE IF NOT EXISTS public.scanner_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  host_user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  scanner_key text NOT NULL UNIQUE,
  permanent_pairing_code text NOT NULL UNIQUE,
  scanner_label text NOT NULL DEFAULT 'Primary Practice Scanner',
  created_at timestamptz NOT NULL DEFAULT now(),
  last_active_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT scanner_identities_pairing_code_format CHECK (permanent_pairing_code ~ '^[A-Z0-9-]{4,16}$'),
  CONSTRAINT scanner_identities_key_length CHECK (char_length(scanner_key) >= 8)
);

CREATE INDEX IF NOT EXISTS idx_scanner_identities_host_user
  ON public.scanner_identities (host_user_id);

-- 2. Link study_sessions to scanner_id and use long-lived expiration for persistent recovery
ALTER TABLE public.study_sessions
  ADD COLUMN IF NOT EXISTS scanner_id uuid NULL REFERENCES public.scanner_identities(id) ON DELETE SET NULL;

ALTER TABLE public.study_sessions
  ALTER COLUMN expires_at SET DEFAULT (now() + interval '365 days');

CREATE INDEX IF NOT EXISTS idx_study_sessions_scanner_id
  ON public.study_sessions (scanner_id, created_at DESC);

-- Extend any non-revoked active sessions so existing sessions survive extended inactivity
UPDATE public.study_sessions
SET expires_at = GREATEST(expires_at, now() + interval '365 days')
WHERE status IN ('active', 'paused')
  AND revoked_at IS NULL;

-- 3. Multi-Device Companion Support: key paired_devices by (session_id, client_device_key)
-- instead of (session_id, device_user_id) so multiple companion devices can connect
-- simultaneously to the same pairing code without overwriting or disconnecting each other.
ALTER TABLE public.paired_devices
  ADD COLUMN IF NOT EXISTS client_device_key text NULL;

UPDATE public.paired_devices
SET client_device_key = id::text
WHERE client_device_key IS NULL OR trim(client_device_key) = '';

ALTER TABLE public.paired_devices
  ALTER COLUMN client_device_key SET DEFAULT (gen_random_uuid()::text),
  ALTER COLUMN client_device_key SET NOT NULL;

ALTER TABLE public.paired_devices
  DROP CONSTRAINT IF EXISTS paired_devices_session_device_unique;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'paired_devices_session_client_key_unique'
      AND conrelid = 'public.paired_devices'::regclass
  ) THEN
    ALTER TABLE public.paired_devices
      ADD CONSTRAINT paired_devices_session_client_key_unique UNIQUE (session_id, client_device_key);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_paired_devices_client_key
  ON public.paired_devices (session_id, client_device_key);

-- 4. RLS & Privileges for scanner_identities
ALTER TABLE public.scanner_identities ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.scanner_identities FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.scanner_identities TO authenticated;

DROP POLICY IF EXISTS "scanner_identities_select_owner" ON public.scanner_identities;
CREATE POLICY "scanner_identities_select_owner"
  ON public.scanner_identities
  FOR SELECT
  TO authenticated
  USING (auth.uid() = host_user_id);

DROP POLICY IF EXISTS "scanner_identities_insert_owner" ON public.scanner_identities;
CREATE POLICY "scanner_identities_insert_owner"
  ON public.scanner_identities
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = host_user_id);

DROP POLICY IF EXISTS "scanner_identities_update_owner" ON public.scanner_identities;
CREATE POLICY "scanner_identities_update_owner"
  ON public.scanner_identities
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = host_user_id)
  WITH CHECK (auth.uid() = host_user_id);

DROP POLICY IF EXISTS "scanner_identities_delete_owner" ON public.scanner_identities;
CREATE POLICY "scanner_identities_delete_owner"
  ON public.scanner_identities
  FOR DELETE
  TO authenticated
  USING (auth.uid() = host_user_id);

-- 5. Helper: generate unique 6-character pairing code using safe unambiguous alphabet
CREATE OR REPLACE FUNCTION public.generate_unique_study_pairing_code()
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_bytes bytea;
  v_code text;
  v_i integer;
  v_attempt integer := 0;
BEGIN
  LOOP
    v_attempt := v_attempt + 1;
    v_bytes := extensions.gen_random_bytes(6);
    v_code := '';
    FOR v_i IN 0..5 LOOP
      v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, v_i) % length(v_alphabet)) + 1, 1);
    END LOOP;

    IF NOT EXISTS (
      SELECT 1 FROM public.scanner_identities si WHERE si.permanent_pairing_code = v_code
    ) AND NOT EXISTS (
      SELECT 1 FROM public.study_sessions ss WHERE ss.pairing_code = v_code
    ) THEN
      RETURN v_code;
    END IF;

    IF v_attempt >= 12 THEN
      RAISE EXCEPTION 'Unable to generate unique pairing code.' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.generate_unique_study_pairing_code() FROM PUBLIC, anon;

-- 6. RPC: Ensure Permanent Scanner Identity & Restore Active Persistent Session
DROP FUNCTION IF EXISTS public.ensure_permanent_scanner(text, text, boolean);
DROP FUNCTION IF EXISTS public.ensure_permanent_scanner(text, text, boolean, boolean);

CREATE OR REPLACE FUNCTION public.ensure_permanent_scanner(
  p_scanner_key text DEFAULT NULL,
  p_scanner_label text DEFAULT 'Primary Practice Scanner',
  p_activate_session boolean DEFAULT true,
  p_force_new_code boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_clean_key text := coalesce(nullif(left(trim(p_scanner_key), 120), ''), gen_random_uuid()::text);
  v_clean_label text := left(coalesce(nullif(trim(p_scanner_label), ''), 'Primary Practice Scanner'), 80);
  v_scanner public.scanner_identities%ROWTYPE;
  v_session public.study_sessions%ROWTYPE;
  v_new_code text;
  v_has_revoked_only boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required before initializing scanner identity.'
      USING ERRCODE = '42501';
  END IF;

  IF char_length(v_clean_key) < 8 THEN
    v_clean_key := v_clean_key || '-' || encode(extensions.gen_random_bytes(8), 'hex');
  END IF;

  SELECT *
  INTO v_scanner
  FROM public.scanner_identities
  WHERE host_user_id = v_uid
  LIMIT 1;

  IF NOT FOUND THEN
    -- Reuse existing active session pairing code if this host already created one before migrating
    SELECT ss.*
    INTO v_session
    FROM public.study_sessions ss
    WHERE ss.host_user_id = v_uid
      AND ss.status = 'active'
      AND ss.revoked_at IS NULL
    ORDER BY ss.created_at DESC
    LIMIT 1;

    v_new_code := coalesce(v_session.pairing_code, public.generate_unique_study_pairing_code());

    INSERT INTO public.scanner_identities (
      host_user_id,
      scanner_key,
      permanent_pairing_code,
      scanner_label,
      created_at,
      last_active_at
    )
    VALUES (
      v_uid,
      v_clean_key,
      v_new_code,
      v_clean_label,
      now(),
      now()
    )
    ON CONFLICT (host_user_id)
    DO UPDATE SET
      last_active_at = now()
    RETURNING *
    INTO v_scanner;
  ELSE
    IF p_force_new_code THEN
      v_new_code := public.generate_unique_study_pairing_code();
      UPDATE public.scanner_identities
      SET permanent_pairing_code = v_new_code,
          last_active_at = now()
      WHERE id = v_scanner.id
      RETURNING * INTO v_scanner;
    ELSE
      UPDATE public.scanner_identities
      SET last_active_at = now()
      WHERE id = v_scanner.id
      RETURNING * INTO v_scanner;
    END IF;
  END IF;

  -- Look for existing active or paused session tied to this scanner or host user
  SELECT *
  INTO v_session
  FROM public.study_sessions
  WHERE host_user_id = v_uid
    AND (scanner_id = v_scanner.id OR scanner_id IS NULL)
    AND status IN ('active', 'paused')
    AND revoked_at IS NULL
  ORDER BY created_at DESC, id DESC
  LIMIT 1;

  IF FOUND THEN
    IF p_force_new_code THEN
      -- Explicitly rotate session when user asks for a brand-new code
      UPDATE public.study_sessions
      SET status = 'revoked',
          sync_authorized = false,
          revoked_at = now()
      WHERE id = v_session.id;
      v_session.id := NULL;
    ELSE
      -- Bind scanner_id and auto-renew expiration across extended inactivity
      UPDATE public.study_sessions
      SET scanner_id = v_scanner.id,
          status = CASE WHEN status = 'expired' THEN 'active' ELSE status END,
          expires_at = GREATEST(expires_at, now() + interval '365 days')
      WHERE id = v_session.id
      RETURNING * INTO v_session;
    END IF;
  END IF;

  IF v_session.id IS NULL AND NOT p_force_new_code THEN
    -- Check if the host explicitly revoked their most recent session
    SELECT EXISTS (
      SELECT 1
      FROM public.study_sessions ss
      WHERE ss.host_user_id = v_uid
        AND ss.revoked_at IS NOT NULL
    ) INTO v_has_revoked_only;
  END IF;

  IF v_session.id IS NULL AND p_activate_session AND (NOT v_has_revoked_only OR p_force_new_code) THEN
    -- Ensure no stale revoked row holds the permanent_pairing_code unique index
    UPDATE public.study_sessions
    SET pairing_code = left(pairing_code || '-R' || substr(replace(id::text, '-', ''), 1, 6), 16)
    WHERE pairing_code = v_scanner.permanent_pairing_code
      AND (revoked_at IS NOT NULL OR status = 'revoked');

    INSERT INTO public.study_sessions (
      host_user_id,
      scanner_id,
      pairing_code,
      session_label,
      status,
      sync_authorized,
      expires_at
    )
    VALUES (
      v_uid,
      v_scanner.id,
      v_scanner.permanent_pairing_code,
      'Persistent Study Session',
      'active',
      true,
      now() + interval '365 days'
    )
    ON CONFLICT (pairing_code)
    DO UPDATE SET
      scanner_id = EXCLUDED.scanner_id,
      status = 'active',
      sync_authorized = true,
      revoked_at = NULL,
      expires_at = now() + interval '365 days'
    RETURNING *
    INTO v_session;
  ELSIF v_session.id IS NULL AND p_activate_session AND v_has_revoked_only THEN
    -- Explicit user-triggered restart after revocation: reuse permanent scanner ID & current permanent code
    UPDATE public.study_sessions
    SET pairing_code = left(pairing_code || '-R' || substr(replace(id::text, '-', ''), 1, 6), 16)
    WHERE pairing_code = v_scanner.permanent_pairing_code
      AND (revoked_at IS NOT NULL OR status = 'revoked');

    INSERT INTO public.study_sessions (
      host_user_id,
      scanner_id,
      pairing_code,
      session_label,
      status,
      sync_authorized,
      expires_at
    )
    VALUES (
      v_uid,
      v_scanner.id,
      v_scanner.permanent_pairing_code,
      'Persistent Study Session',
      'active',
      true,
      now() + interval '365 days'
    )
    RETURNING *
    INTO v_session;
  END IF;

  RETURN jsonb_build_object(
    'scanner', jsonb_build_object(
      'id', v_scanner.id,
      'hostUserId', v_scanner.host_user_id,
      'scannerKey', v_scanner.scanner_key,
      'permanentPairingCode', v_scanner.permanent_pairing_code,
      'scannerLabel', v_scanner.scanner_label,
      'createdAt', v_scanner.created_at,
      'lastActiveAt', v_scanner.last_active_at
    ),
    'session', CASE
      WHEN v_session.id IS NOT NULL THEN jsonb_build_object(
        'id', v_session.id,
        'hostUserId', v_session.host_user_id,
        'scannerId', v_session.scanner_id,
        'pairingCode', v_session.pairing_code,
        'sessionLabel', v_session.session_label,
        'status', v_session.status,
        'syncAuthorized', v_session.sync_authorized,
        'createdAt', v_session.created_at,
        'expiresAt', v_session.expires_at,
        'revokedAt', v_session.revoked_at
      )
      ELSE NULL
    END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_permanent_scanner(text, text, boolean, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ensure_permanent_scanner(text, text, boolean, boolean) TO authenticated;

-- 7. Update pair_companion_device to support multiple concurrent companion devices per pairing code
-- and idempotent reconnection by persistent client_device_key without duplicates.
DROP FUNCTION IF EXISTS public.pair_companion_device(text, text);
DROP FUNCTION IF EXISTS public.pair_companion_device(text, text, text);
DROP FUNCTION IF EXISTS public.pair_companion_device(text, text, text, text);

CREATE OR REPLACE FUNCTION public.pair_companion_device(
  p_pairing_code text,
  p_device_name text DEFAULT 'Companion Screen',
  p_device_credential text DEFAULT NULL,
  p_client_device_key text DEFAULT NULL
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
  v_client_key text := coalesce(nullif(left(trim(p_client_device_key), 120), ''), gen_random_uuid()::text);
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
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No active authorized study session found for this pairing code.'
      USING ERRCODE = 'P0002';
  END IF;

  -- Renew expiration cleanly so active paired sessions persist across inactivity
  IF v_session.expires_at < now() + interval '30 days' THEN
    UPDATE public.study_sessions
    SET expires_at = now() + interval '365 days'
    WHERE id = v_session.id
    RETURNING * INTO v_session;
  END IF;

  v_raw_token := coalesce(v_clean_cred, encode(extensions.gen_random_bytes(32), 'hex'));
  v_token_hash := encode(extensions.digest(v_raw_token, 'sha256'), 'hex');

  INSERT INTO public.paired_devices (
    session_id,
    device_user_id,
    client_device_key,
    device_name,
    pairing_token_hash,
    paired_at,
    last_seen_at,
    revoked_at
  )
  VALUES (
    v_session.id,
    v_uid,
    v_client_key,
    v_clean_name,
    v_token_hash,
    now(),
    now(),
    NULL
  )
  ON CONFLICT (session_id, client_device_key)
  DO UPDATE SET
    device_user_id = EXCLUDED.device_user_id,
    device_name = EXCLUDED.device_name,
    pairing_token_hash = EXCLUDED.pairing_token_hash,
    last_seen_at = now(),
    revoked_at = NULL
  RETURNING *
  INTO v_device;

  RETURN jsonb_build_object(
    'deviceId', v_device.id,
    'clientDeviceKey', v_device.client_device_key,
    'sessionId', v_session.id,
    'scannerId', v_session.scanner_id,
    'deviceName', v_device.device_name,
    'pairingCode', v_session.pairing_code,
    'pairedAt', v_device.paired_at,
    'expiresAt', v_session.expires_at,
    'authUserId', v_uid
  );
END;
$$;

-- 8. Update validate_companion_pairing to auto-renew non-revoked sessions across inactivity
-- and verify individual device persistence cleanly.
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

  -- Renew non-revoked session lifetime automatically on reconnect / activity
  IF v_session.expires_at <= now() + interval '30 days' OR v_session.status = 'expired' THEN
    UPDATE public.study_sessions
    SET status = CASE WHEN status = 'expired' THEN 'active' ELSE status END,
        expires_at = now() + interval '365 days'
    WHERE id = v_session.id
    RETURNING * INTO v_session;
  END IF;

  UPDATE public.paired_devices
  SET last_seen_at = now()
  WHERE id = v_device.id;

  RETURN jsonb_build_object(
    'valid', true,
    'sessionStatus', v_session.status,
    'syncAuthorized', v_session.sync_authorized,
    'expiresAt', v_session.expires_at,
    'scannerId', v_session.scanner_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.pair_companion_device(text, text, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.validate_companion_pairing(uuid, uuid, text) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.pair_companion_device(text, text, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.validate_companion_pairing(uuid, uuid, text) TO authenticated;

-- 9. Add scanner_identities to Realtime publication if available
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'scanner_identities'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.scanner_identities;
    END IF;
  END IF;
END
$$;
