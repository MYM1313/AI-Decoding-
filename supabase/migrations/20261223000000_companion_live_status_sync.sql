-- Real-Time Scanner Live Status & Toggle Synchronization for Companion Page
-- Safe, idempotent migration to run in Supabase SQL Editor.
-- Adds live status columns to public.study_sessions, enables Realtime streaming,
-- updates validate_companion_pairing, and adds bidirectional toggle RPC.

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- 1. Add real-time scanner live status columns to public.study_sessions
ALTER TABLE IF EXISTS public.study_sessions
  ADD COLUMN IF NOT EXISTS scanner_live_status text NOT NULL DEFAULT 'idle',
  ADD COLUMN IF NOT EXISTS scanner_live_detail text NULL,
  ADD COLUMN IF NOT EXISTS scanner_live_visible boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS scanner_live_updated_at timestamptz NULL;

GRANT SELECT, UPDATE ON public.study_sessions TO authenticated;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'study_sessions_scanner_live_status_check'
      AND conrelid = 'public.study_sessions'::regclass
  ) THEN
    ALTER TABLE public.study_sessions
      ADD CONSTRAINT study_sessions_scanner_live_status_check
      CHECK (
        scanner_live_status IN (
          'idle',
          'scanning',
          'reading',
          'solving',
          'answered',
          'offline',
          'paused',
          'error'
        )
      );
  END IF;
END
$$;

-- 2. Ensure FULL replica identity and Realtime publication membership
ALTER TABLE public.study_sessions REPLICA IDENTITY FULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = 'study_sessions'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.study_sessions;
    END IF;
  END IF;
END
$$;

-- 3. Update validate_companion_pairing so connecting/reloading companions
-- immediately receive the latest live scanner status and toggle state.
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
    'scannerLiveStatus', v_session.scanner_live_status,
    'scannerLiveDetail', v_session.scanner_live_detail,
    'scannerLiveVisible', v_session.scanner_live_visible,
    'scannerLiveUpdatedAt', v_session.scanner_live_updated_at
  );
END;
$$;

-- 4. RPC allowing either host user OR authenticated paired device to sync the live status toggle
DROP FUNCTION IF EXISTS public.update_companion_live_status_toggle(uuid, boolean, uuid, text);

CREATE OR REPLACE FUNCTION public.update_companion_live_status_toggle(
  p_session_id uuid,
  p_visible boolean,
  p_device_id uuid DEFAULT NULL,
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
  v_authorized boolean := false;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  SELECT *
  INTO v_session
  FROM public.study_sessions
  WHERE id = p_session_id
    AND revoked_at IS NULL
    AND status IN ('active', 'paused')
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Active study session not found.' USING ERRCODE = 'P0002';
  END IF;

  IF v_session.host_user_id = v_uid THEN
    v_authorized := true;
  ELSIF p_device_id IS NOT NULL AND v_clean_cred IS NOT NULL THEN
    SELECT *
    INTO v_device
    FROM public.paired_devices
    WHERE id = p_device_id
      AND session_id = p_session_id
      AND device_user_id = v_uid
      AND revoked_at IS NULL
    LIMIT 1;

    IF FOUND THEN
      v_expected_hash := encode(extensions.digest(v_clean_cred, 'sha256'), 'hex');
      IF v_device.pairing_token_hash IS NOT DISTINCT FROM v_expected_hash THEN
        v_authorized := true;
      END IF;
    END IF;
  END IF;

  IF NOT v_authorized THEN
    RAISE EXCEPTION 'Not authorized to toggle live status for this study session.'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.study_sessions
  SET scanner_live_visible = coalesce(p_visible, true),
      scanner_live_updated_at = now()
  WHERE id = v_session.id
  RETURNING * INTO v_session;

  RETURN jsonb_build_object(
    'sessionId', v_session.id,
    'scannerLiveStatus', v_session.scanner_live_status,
    'scannerLiveDetail', v_session.scanner_live_detail,
    'scannerLiveVisible', v_session.scanner_live_visible,
    'scannerLiveUpdatedAt', v_session.scanner_live_updated_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.validate_companion_pairing(uuid, uuid, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.update_companion_live_status_toggle(uuid, boolean, uuid, text) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.validate_companion_pairing(uuid, uuid, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.update_companion_live_status_toggle(uuid, boolean, uuid, text) TO authenticated;
