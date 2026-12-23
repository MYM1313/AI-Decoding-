import type { PostgrestError } from '@supabase/supabase-js';
import type {
  PairedDeviceRecord,
  PairedDeviceSession,
  ReceivedStudyContent,
  SessionValidationOutcome,
  StudySessionRecord,
  SyncedStudyItemRecord,
} from '../../types/companion';
import { ensureAuthenticatedSession, getSupabaseClient } from './supabaseClient';
import {
  companionStorage,
  generateCryptographicDeviceCredential,
} from '../companion/companionStorage';
import { syncDiagnostics } from '../companion/syncDiagnostics';
import {
  compareStudyItemsChronologically,
  decodeOrderedClientItemId,
  encodeOrderedClientItemId,
  nextSyncSequence,
} from '../companion/syncSequencer';

import {
  normalizeScannerLivePhase,
  type ScannerLiveStatusState,
} from '../../utils/scannerLiveStatus';

interface StudySessionRow {
  id: string;
  host_user_id: string;
  pairing_code: string;
  session_label: string;
  status: 'active' | 'paused' | 'revoked' | 'expired';
  sync_authorized: boolean;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  scanner_live_status?: string | null;
  scanner_live_detail?: string | null;
  scanner_live_visible?: boolean | null;
  scanner_live_updated_at?: string | null;
}

interface PairedDeviceRow {
  id: string;
  session_id: string;
  device_user_id: string;
  client_device_key?: string | null;
  device_name: string;
  paired_at: string;
  last_seen_at: string;
  revoked_at: string | null;
}

interface SyncedStudyItemRow {
  id: string;
  session_id: string;
  host_user_id: string;
  client_item_id: string;
  question: string;
  options: unknown;
  correct_option: string | null;
  answer: string | null;
  explanation: string | null;
  confidence: number | null;
  estimated_duration_seconds: number | null;
  countdown_started_at: string | null;
  status: 'active' | 'processing' | 'idle';
  created_at: string;
}

export class SupabaseSyncError extends Error {
  readonly code: string;
  readonly needsAuth: boolean;
  readonly migrationRequired: boolean;

  constructor(
    message: string,
    options?: { code?: string; needsAuth?: boolean; migrationRequired?: boolean }
  ) {
    super(message);
    this.name = 'SupabaseSyncError';
    this.code = options?.code ?? 'SUPABASE_ERROR';
    this.needsAuth = Boolean(options?.needsAuth);
    this.migrationRequired = Boolean(options?.migrationRequired);
  }
}

export function normalizePairingCode(code: string): string {
  return code
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '');
}

export function generateSecurePairingCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(6);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    throw new Error('Cryptographic random generator is unavailable.');
  }
  let code = '';
  for (let i = 0; i < bytes.length; i += 1) {
    code += alphabet[bytes[i] % alphabet.length];
  }
  return code;
}

function mapStudySessionRow(row: StudySessionRow): StudySessionRecord {
  return {
    id: row.id,
    hostUserId: row.host_user_id,
    pairingCode: row.pairing_code,
    sessionLabel: row.session_label,
    status: row.status,
    syncAuthorized: row.sync_authorized,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    scannerLiveStatus: row.scanner_live_status
      ? normalizeScannerLivePhase(row.scanner_live_status)
      : undefined,
    scannerLiveDetail: row.scanner_live_detail ?? undefined,
    scannerLiveVisible:
      typeof row.scanner_live_visible === 'boolean' ? row.scanner_live_visible : undefined,
    scannerLiveUpdatedAt: row.scanner_live_updated_at ?? undefined,
  };
}

function mapPairedDeviceRow(row: PairedDeviceRow): PairedDeviceRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    deviceUserId: row.device_user_id,
    deviceName: row.device_name,
    pairedAt: row.paired_at,
    lastSeenAt: row.last_seen_at,
    revokedAt: row.revoked_at,
  };
}

export function mapSyncedStudyItemRow(row: SyncedStudyItemRow): SyncedStudyItemRecord {
  const decoded = decodeOrderedClientItemId(row.client_item_id);
  return {
    id: row.id,
    sessionId: row.session_id,
    hostUserId: row.host_user_id,
    clientItemId: row.client_item_id,
    sequence: decoded.sequence ?? undefined,
    occurredAt: decoded.occurredAtIso ?? row.created_at,
    question: row.question,
    options: Array.isArray(row.options)
      ? row.options.filter((opt): opt is string => typeof opt === 'string')
      : [],
    correctOption: row.correct_option ?? undefined,
    answer: row.answer ?? undefined,
    explanation: row.explanation ?? undefined,
    confidence: typeof row.confidence === 'number' ? row.confidence : undefined,
    estimatedDurationSeconds:
      typeof row.estimated_duration_seconds === 'number' ? row.estimated_duration_seconds : undefined,
    countdownStartedAt: row.countdown_started_at ?? undefined,
    status: row.status,
    createdAt: row.created_at,
  };
}

export function toReceivedStudyContent(record: SyncedStudyItemRecord): ReceivedStudyContent {
  const decoded = decodeOrderedClientItemId(record.clientItemId);
  const occurredAt = record.occurredAt ?? decoded.occurredAtIso ?? record.createdAt;
  return {
    id: record.id || decoded.baseId || record.clientItemId,
    clientItemId: decoded.baseId || record.clientItemId,
    sequence: record.sequence ?? decoded.sequence ?? undefined,
    occurredAt,
    serverCreatedAt: record.createdAt,
    question: record.question,
    options: record.options,
    correctOption: record.correctOption,
    answer: record.answer,
    explanation: record.explanation,
    confidence: record.confidence,
    estimatedDurationSeconds: record.estimatedDurationSeconds,
    countdownStartedAt: record.countdownStartedAt,
    timestamp: occurredAt,
    status: record.status,
  };
}

function translatePostgrestError(err: PostgrestError, fallbackMessage: string): SupabaseSyncError {
  const msg = err.message || fallbackMessage;
  const lower = msg.toLowerCase();

  if (
    err.code === 'PGRST205' ||
    err.code === 'PGRST204' ||
    err.code === 'PGRST202' ||
    err.code === '42P01' ||
    err.code === '42703' ||
    err.code === '42883' ||
    lower.includes('could not find the table') ||
    lower.includes('could not find the function') ||
    lower.includes('could not find the') ||
    lower.includes('has no field') ||
    lower.includes('does not exist')
  ) {
    return new SupabaseSyncError(
      'Supabase study-session database columns or RPCs need updating. Run the updated SQL script in Supabase SQL Editor.',
      { code: err.code || 'MIGRATION_REQUIRED', migrationRequired: true }
    );
  }

  if (err.code === 'P0002') {
    return new SupabaseSyncError(
      'No active authorized study session was found for that pairing code.',
      { code: 'PAIRING_NOT_FOUND' }
    );
  }

  if (err.code === '22023') {
    return new SupabaseSyncError(
      'Invalid pairing code format. Use 4 to 16 letters, numbers, or hyphens.',
      { code: 'INVALID_PAIRING_CODE' }
    );
  }

  if (err.code === '42501' || lower.includes('permission denied') || lower.includes('row-level security')) {
    return new SupabaseSyncError(
      'Access denied by Supabase Row Level Security. Sign in or pair an authorized device first.',
      { code: 'RLS_DENIED', needsAuth: true }
    );
  }

  return new SupabaseSyncError(msg, { code: err.code || 'POSTGREST_ERROR' });
}

async function requireAuthUserId(): Promise<string> {
  const auth = await ensureAuthenticatedSession();
  if (!auth.userId) {
    throw new SupabaseSyncError(
      auth.error || 'Authentication is required to access Supabase study sync.',
      { code: 'AUTH_REQUIRED', needsAuth: auth.needsManualSignIn }
    );
  }
  return auth.userId;
}

const HOST_SESSION_CACHE_KEY = 'study_host_session_cache_v1';

export function loadCachedHostStudySession(): StudySessionRecord | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(HOST_SESSION_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StudySessionRecord> | null;
    if (
      !parsed ||
      typeof parsed.id !== 'string' ||
      typeof parsed.pairingCode !== 'string' ||
      typeof parsed.expiresAt !== 'string'
    ) {
      return null;
    }
    return parsed as StudySessionRecord;
  } catch {
    return null;
  }
}

export function saveCachedHostStudySession(session: StudySessionRecord | null): void {
  if (typeof localStorage === 'undefined') return;
  try {
    if (!session) {
      localStorage.removeItem(HOST_SESSION_CACHE_KEY);
    } else {
      localStorage.setItem(HOST_SESSION_CACHE_KEY, JSON.stringify(session));
    }
  } catch {
    // Ignore storage quota errors
  }
}

export async function createAuthorizedStudySession(params?: {
  sessionLabel?: string;
  pairingCode?: string;
  ttlHours?: number;
}): Promise<StudySessionRecord> {
  const userId = await requireAuthUserId();
  const supabase = getSupabaseClient();

  await supabase
    .from('study_sessions')
    .update({ status: 'revoked', sync_authorized: false, revoked_at: new Date().toISOString() })
    .eq('host_user_id', userId)
    .eq('status', 'active');

  const ttlHours = Math.max(1, Math.min(8760, params?.ttlHours ?? 8760));
  const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000).toISOString();
  const maxAttempts = params?.pairingCode ? 1 : 4;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const cleanCode = params?.pairingCode
      ? normalizePairingCode(params.pairingCode)
      : generateSecurePairingCode();

    if (!/^[A-Z0-9-]{4,16}$/.test(cleanCode)) {
      throw new SupabaseSyncError(
        'Pairing code must be 4–16 characters (letters, numbers, or hyphens).',
        { code: 'INVALID_PAIRING_CODE' }
      );
    }

    const { data, error } = await supabase
      .from('study_sessions')
      .insert({
        host_user_id: userId,
        pairing_code: cleanCode,
        session_label: (params?.sessionLabel || 'Practice Study Session').trim().slice(0, 80),
        status: 'active',
        sync_authorized: true,
        expires_at: expiresAt,
      })
      .select('*')
      .single();

    if (!error) {
      const mapped = mapStudySessionRow(data as StudySessionRow);
      saveCachedHostStudySession(mapped);
      return mapped;
    }

    if (error.code === '23505') {
      if (!params?.pairingCode && attempt < maxAttempts - 1) {
        continue;
      }
      throw new SupabaseSyncError(
        'That pairing code is already in use. Generate a new code and try again.',
        { code: 'DUPLICATE_PAIRING_CODE' }
      );
    }

    throw translatePostgrestError(error, 'Failed to create authorized study session.');
  }

  throw new SupabaseSyncError('Unable to generate a unique pairing code. Please try again.', {
    code: 'PAIRING_GENERATION_FAILED',
  });
}

export async function getHostActiveStudySession(): Promise<StudySessionRecord | null> {
  const auth = await ensureAuthenticatedSession();
  const userId = auth.userId;
  if (!userId) {
    if (auth.needsManualSignIn) {
      throw new SupabaseSyncError(
        auth.error || 'Authentication is required to restore your host study session.',
        { code: 'AUTH_REQUIRED', needsAuth: true }
      );
    }
    return null;
  }

  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('study_sessions')
    .select('*')
    .eq('host_user_id', userId)
    .eq('status', 'active')
    .is('revoked_at', null)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw translatePostgrestError(error, 'Failed to load active study session.');
  }

  const mapped = data ? mapStudySessionRow(data as StudySessionRow) : null;
  if (mapped) {
    saveCachedHostStudySession(mapped);
  }
  return mapped;
}

export async function getHostStudySessionRecordById(
  sessionId: string
): Promise<StudySessionRecord | null> {
  if (!sessionId) return null;
  const auth = await ensureAuthenticatedSession();
  const userId = auth.userId;
  if (!userId) {
    return null;
  }

  const supabase = getSupabaseClient();
  const { data, error } = await supabase
    .from('study_sessions')
    .select('*')
    .eq('id', sessionId)
    .eq('host_user_id', userId)
    .maybeSingle();

  if (error || !data) {
    return null;
  }

  return mapStudySessionRow(data as StudySessionRow);
}

export async function updateStudySessionAuthorization(
  sessionId: string,
  patch: { syncAuthorized?: boolean; status?: 'active' | 'paused' | 'revoked' }
): Promise<StudySessionRecord> {
  await requireAuthUserId();
  const supabase = getSupabaseClient();

  const updatePayload: Record<string, unknown> = {};
  if (typeof patch.syncAuthorized === 'boolean') {
    updatePayload.sync_authorized = patch.syncAuthorized;
  }
  if (patch.status) {
    updatePayload.status = patch.status;
    if (patch.status === 'revoked') {
      updatePayload.revoked_at = new Date().toISOString();
      updatePayload.sync_authorized = false;
    }
  }

  const { data, error } = await supabase
    .from('study_sessions')
    .update(updatePayload)
    .eq('id', sessionId)
    .select('*')
    .single();

  if (error) {
    throw translatePostgrestError(error, 'Failed to update study session authorization.');
  }

  return mapStudySessionRow(data as StudySessionRow);
}

export async function revokeStudySession(sessionId: string): Promise<void> {
  await updateStudySessionAuthorization(sessionId, {
    status: 'revoked',
    syncAuthorized: false,
  });
  saveCachedHostStudySession(null);
}

export async function listPairedDevicesForSession(sessionId: string): Promise<PairedDeviceRecord[]> {
  await requireAuthUserId();
  const supabase = getSupabaseClient();

  const { data, error } = await supabase
    .from('paired_devices')
    .select('*')
    .eq('session_id', sessionId)
    .is('revoked_at', null)
    .order('paired_at', { ascending: false })
    .order('id', { ascending: false });

  if (error) {
    throw translatePostgrestError(error, 'Failed to list paired devices.');
  }

  return (data as PairedDeviceRow[]).map(mapPairedDeviceRow);
}

export async function revokePairedDevice(sessionId: string, deviceId: string): Promise<void> {
  await requireAuthUserId();
  const supabase = getSupabaseClient();

  const { error } = await supabase.rpc('revoke_companion_pairing', {
    p_session_id: sessionId,
    p_device_id: deviceId,
  });

  if (error) {
    throw translatePostgrestError(error, 'Failed to revoke companion device.');
  }
}

export async function publishSyncedStudyItem(
  sessionId: string,
  content: ReceivedStudyContent
): Promise<SyncedStudyItemRecord> {
  const clientItemId = content.id.startsWith('seq:')
    ? content.id
    : encodeOrderedClientItemId(
        content.clientItemId || content.id,
        typeof content.sequence === 'number' ? content.sequence : nextSyncSequence(sessionId),
        content.occurredAt || content.timestamp
      );

  syncDiagnostics.recordWriteAttempt(clientItemId);
  try {
    const userId = await requireAuthUserId();
    const supabase = getSupabaseClient();

    const { data, error } = await supabase
      .from('synced_study_items')
      .insert({
        session_id: sessionId,
        host_user_id: userId,
        client_item_id: clientItemId,
        question: content.question,
        options: content.options,
        correct_option: content.correctOption ?? null,
        answer: content.answer ?? null,
        explanation: content.explanation ?? null,
        confidence: typeof content.confidence === 'number' ? content.confidence : null,
        estimated_duration_seconds:
          typeof content.estimatedDurationSeconds === 'number' ? content.estimatedDurationSeconds : null,
        countdown_started_at: content.countdownStartedAt ?? null,
        status: content.status,
      })
      .select('*')
      .single();

    if (error) {
      const translated = translatePostgrestError(
        error,
        'Failed to publish study item to paired companion.'
      );
      syncDiagnostics.recordWriteFailure(translated.message);
      throw translated;
    }

    const mapped = mapSyncedStudyItemRow(data as SyncedStudyItemRow);
    syncDiagnostics.recordWriteSuccess(mapped.id, mapped.clientItemId);
    return mapped;
  } catch (err: unknown) {
    if (!(err instanceof SupabaseSyncError)) {
      syncDiagnostics.recordWriteFailure(
        err instanceof Error ? err.message : 'Unknown write error'
      );
    }
    throw err;
  }
}

export async function fetchLatestSyncedStudyItem(
  sessionId: string
): Promise<SyncedStudyItemRecord | null> {
  await requireAuthUserId();
  const supabase = getSupabaseClient();

  const { data, error } = await supabase
    .from('synced_study_items')
    .select('*')
    .eq('session_id', sessionId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(10);

  if (error) {
    throw translatePostgrestError(error, 'Failed to fetch latest synced study item.');
  }

  const rows = (data as SyncedStudyItemRow[] | null) ?? [];
  if (rows.length === 0) return null;

  const mapped = rows.map(mapSyncedStudyItemRow);
  mapped.sort(compareStudyItemsChronologically);
  return mapped[mapped.length - 1] ?? null;
}

/**
 * Fetches synced study items in strict ascending chronological order so reconnecting
 * companions catch up on any missed items without gaps or reordering.
 */
export async function fetchSyncedStudyItemsSince(
  sessionId: string,
  sinceIso?: string | null,
  limit = 30
): Promise<SyncedStudyItemRecord[]> {
  await requireAuthUserId();
  const supabase = getSupabaseClient();
  const boundedLimit = Math.max(1, Math.min(100, limit));

  const parsedMs = sinceIso ? Date.parse(sinceIso) : NaN;
  if (Number.isFinite(parsedMs)) {
    const overlapFloorIso = new Date(Math.max(0, parsedMs - 5000)).toISOString();
    const { data, error } = await supabase
      .from('synced_study_items')
      .select('*')
      .eq('session_id', sessionId)
      .gte('created_at', overlapFloorIso)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(boundedLimit);

    if (error) {
      throw translatePostgrestError(error, 'Failed to catch up synced study items.');
    }

    const rows = (data as SyncedStudyItemRow[] | null) ?? [];
    return rows.map(mapSyncedStudyItemRow).sort(compareStudyItemsChronologically);
  }

  // Without a prior watermark, fetch the most recent items and return in ascending chronological order
  const { data, error } = await supabase
    .from('synced_study_items')
    .select('*')
    .eq('session_id', sessionId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(boundedLimit);

  if (error) {
    throw translatePostgrestError(error, 'Failed to catch up synced study items.');
  }

  const rows = (data as SyncedStudyItemRow[] | null) ?? [];
  return rows.map(mapSyncedStudyItemRow).sort(compareStudyItemsChronologically);
}

function isMissingRpcParamSignature(
  err: PostgrestError | null,
  fnName: string,
  paramName: string
): boolean {
  if (!err) return false;
  const msg = (err.message || '').toLowerCase();
  return (
    err.code === 'PGRST202' &&
    msg.includes(fnName.toLowerCase()) &&
    msg.includes(paramName.toLowerCase())
  );
}

export async function pairCompanionViaRpc(
  pairingCode: string,
  deviceName = 'Companion Screen',
  deviceCredential?: string
): Promise<PairedDeviceSession> {
  const cleanCode = normalizePairingCode(pairingCode);
  if (!/^[A-Z0-9-]{4,16}$/.test(cleanCode)) {
    throw new SupabaseSyncError(
      'Invalid pairing code. Please enter 4 to 16 letters or numbers.',
      { code: 'INVALID_PAIRING_CODE' }
    );
  }

  const credential =
    deviceCredential && deviceCredential.trim().length >= 32
      ? deviceCredential.trim()
      : generateCryptographicDeviceCredential();

  await requireAuthUserId();
  const supabase = getSupabaseClient();

  let rpcRes = await supabase.rpc('pair_companion_device', {
    p_pairing_code: cleanCode,
    p_device_name: deviceName,
    p_device_credential: credential,
  });

  if (rpcRes.error) {
    throw translatePostgrestError(rpcRes.error, 'Failed to pair companion device.');
  }

  const parsed = rpcRes.data as Record<string, unknown> | null;
  if (
    !parsed ||
    typeof parsed.deviceId !== 'string' ||
    typeof parsed.sessionId !== 'string' ||
    typeof parsed.pairingCode !== 'string' ||
    typeof parsed.pairedAt !== 'string'
  ) {
    throw new SupabaseSyncError('Unexpected pairing response from Supabase.', {
      code: 'INVALID_RPC_RESPONSE',
    });
  }

  return {
    deviceId: parsed.deviceId,
    sessionId: parsed.sessionId,
    deviceName: typeof parsed.deviceName === 'string' ? parsed.deviceName : deviceName,
    pairingCode: parsed.pairingCode,
    deviceCredential: credential,
    pairedAt: parsed.pairedAt,
    expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt : undefined,
    authUserId: typeof parsed.authUserId === 'string' ? parsed.authUserId : undefined,
  };
}

export async function validateCompanionViaRpc(
  sessionId: string,
  deviceId: string,
  deviceCredential?: string
): Promise<SessionValidationOutcome> {
  if (!sessionId || !deviceId) {
    return { valid: false, reason: 'missing_identifiers' };
  }

  if (!deviceCredential || deviceCredential.trim().length < 32) {
    return { valid: false, reason: 'credential_missing' };
  }

  const auth = await ensureAuthenticatedSession();
  if (!auth.userId) {
    return { valid: false, reason: auth.needsManualSignIn ? 'auth_required' : 'unauthenticated' };
  }

  const supabase = getSupabaseClient();
  let rpcRes = await supabase.rpc('validate_companion_pairing', {
    p_session_id: sessionId,
    p_device_id: deviceId,
    p_device_credential: deviceCredential.trim(),
  });

  if (isMissingRpcParamSignature(rpcRes.error, 'validate_companion_pairing', 'p_device_credential')) {
    rpcRes = await supabase.rpc('validate_companion_pairing', {
      p_session_id: sessionId,
      p_device_id: deviceId,
    });
  }

  if (rpcRes.error) {
    throw translatePostgrestError(rpcRes.error, 'Failed to validate paired session.');
  }

  const parsed = rpcRes.data as Record<string, unknown> | null;
  if (!parsed || typeof parsed.valid !== 'boolean') {
    return { valid: false, reason: 'invalid_response' };
  }

  return {
    valid: parsed.valid,
    reason: typeof parsed.reason === 'string' ? parsed.reason : undefined,
    sessionStatus: typeof parsed.sessionStatus === 'string' ? parsed.sessionStatus : undefined,
    syncAuthorized:
      typeof parsed.syncAuthorized === 'boolean' ? parsed.syncAuthorized : undefined,
    expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt : undefined,
    scannerLiveStatus: parsed.scannerLiveStatus
      ? normalizeScannerLivePhase(parsed.scannerLiveStatus)
      : undefined,
    scannerLiveDetail:
      typeof parsed.scannerLiveDetail === 'string' ? parsed.scannerLiveDetail : undefined,
    scannerLiveVisible:
      typeof parsed.scannerLiveVisible === 'boolean' ? parsed.scannerLiveVisible : undefined,
    scannerLiveUpdatedAt:
      typeof parsed.scannerLiveUpdatedAt === 'string' ? parsed.scannerLiveUpdatedAt : undefined,
  };
}

let liveStatusColumnsSupported: boolean | null = null;
let liveToggleRpcSupported: boolean | null = null;

function isMissingColumnOrFunctionError(err: PostgrestError | null): boolean {
  if (!err) return false;
  const lower = (err.message || '').toLowerCase();
  return (
    err.code === '42703' ||
    err.code === 'PGRST204' ||
    err.code === '42883' ||
    err.code === 'PGRST202' ||
    lower.includes('could not find the') ||
    lower.includes('does not exist')
  );
}

/**
 * Persists real-time scanner status & preview-toggle state to study_sessions so connected
 * companion devices receive instant Postgres Changes updates and recover state on refresh.
 */
export async function publishStudySessionLiveStatus(
  sessionId: string,
  state: ScannerLiveStatusState
): Promise<boolean> {
  if (!sessionId || liveStatusColumnsSupported === false) {
    return false;
  }
  try {
    const auth = await ensureAuthenticatedSession();
    if (!auth.userId) return false;
    const supabase = getSupabaseClient();

    const { error } = await supabase
      .from('study_sessions')
      .update({
        scanner_live_status: state.phase,
        scanner_live_detail: state.detail.slice(0, 140),
        scanner_live_visible: state.visible,
        scanner_live_updated_at: state.updatedAt || new Date().toISOString(),
      })
      .eq('id', sessionId)
      .eq('host_user_id', auth.userId);

    if (error) {
      if (isMissingColumnOrFunctionError(error)) {
        liveStatusColumnsSupported = false;
      }
      return false;
    }

    liveStatusColumnsSupported = true;
    return true;
  } catch {
    return false;
  }
}

/**
 * Syncs the preview status toggle cleanly from either Host or paired Companion device via RPC.
 */
export async function updateCompanionLiveStatusToggle(params: {
  sessionId: string;
  visible: boolean;
  deviceId?: string;
  deviceCredential?: string;
}): Promise<boolean> {
  if (!params.sessionId || liveToggleRpcSupported === false) {
    return false;
  }
  try {
    const auth = await ensureAuthenticatedSession();
    if (!auth.userId) return false;
    const supabase = getSupabaseClient();

    const { error } = await supabase.rpc('update_companion_live_status_toggle', {
      p_session_id: params.sessionId,
      p_visible: params.visible,
      p_device_id: params.deviceId ?? null,
      p_device_credential: params.deviceCredential ?? null,
    });

    if (error) {
      if (isMissingColumnOrFunctionError(error)) {
        liveToggleRpcSupported = false;
      }
      return false;
    }

    liveToggleRpcSupported = true;
    return true;
  } catch {
    return false;
  }
}
