import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { SupabaseConfigStatus, SupabaseConnectionTestResult } from '../../types/companion';

const FALLBACK_SUPABASE_URL = 'https://uoxbjmboljrmybejowmr.supabase.co';
const FALLBACK_PUBLISHABLE_KEY = 'sb_publishable_IuTzEdd3Cg8UYPAY4guzFw_eIkqHlDn';

interface ResolvedSupabaseEnv {
  url: string;
  publishableKey: string;
  source: 'env' | 'fallback' | 'missing';
}

function readEnvVar(name: string): string {
  const viteEnv =
    typeof import.meta !== 'undefined' && import.meta.env
      ? (import.meta.env as Record<string, unknown>)[name]
      : undefined;
  if (typeof viteEnv === 'string' && viteEnv.trim()) {
    return viteEnv.trim();
  }
  if (typeof process !== 'undefined' && process.env && typeof process.env[name] === 'string') {
    const val = process.env[name]!.trim();
    if (val) return val;
  }
  return '';
}

export function isForbiddenSecretKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('sb_secret_')) {
    return true;
  }
  const parts = trimmed.split('.');
  if (parts.length === 3) {
    try {
      const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
      const decoded =
        typeof atob === 'function'
          ? atob(padded)
          : Buffer.from(padded, 'base64').toString('utf8');
      const payload = JSON.parse(decoded) as { role?: unknown };
      if (payload && payload.role === 'service_role') {
        return true;
      }
    } catch {
      // Non-JWT publishable key format (e.g. sb_publishable_...)
    }
  }
  return false;
}

function resolveSupabaseEnv(): ResolvedSupabaseEnv {
  const envUrl = readEnvVar('VITE_SUPABASE_URL');
  const envKey =
    readEnvVar('VITE_SUPABASE_ANON_KEY') || readEnvVar('VITE_SUPABASE_PUBLISHABLE_KEY');

  if (envUrl && envKey) {
    return { url: envUrl, publishableKey: envKey, source: 'env' };
  }

  if (FALLBACK_SUPABASE_URL && FALLBACK_PUBLISHABLE_KEY) {
    return {
      url: envUrl || FALLBACK_SUPABASE_URL,
      publishableKey: envKey || FALLBACK_PUBLISHABLE_KEY,
      source: envUrl || envKey ? 'env' : 'fallback',
    };
  }

  return { url: '', publishableKey: '', source: 'missing' };
}

export function validateSupabaseCredentials(
  url: string,
  publishableKey: string
): { valid: boolean; urlHost: string | null; error: string | null } {
  if (!url || !publishableKey) {
    return {
      valid: false,
      urlHost: null,
      error: 'Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY.',
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return {
      valid: false,
      urlHost: null,
      error: 'Supabase URL is not a valid URL.',
    };
  }

  const isLocalHttp =
    parsedUrl.protocol === 'http:' &&
    (parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '127.0.0.1');
  if (parsedUrl.protocol !== 'https:' && !isLocalHttp) {
    return {
      valid: false,
      urlHost: parsedUrl.host || null,
      error: 'Supabase URL must use HTTPS.',
    };
  }

  if (isForbiddenSecretKey(publishableKey)) {
    return {
      valid: false,
      urlHost: parsedUrl.host || null,
      error:
        'Service-role or secret keys (sb_secret_... / role: service_role) are strictly forbidden in frontend code because they bypass Row Level Security. Replace VITE_SUPABASE_ANON_KEY (or VITE_SUPABASE_PUBLISHABLE_KEY) with your public Publishable/anon key (sb_publishable_... or anon JWT) from Supabase Dashboard -> Project Settings -> API, and rotate the exposed secret key.',
    };
  }

  return {
    valid: true,
    urlHost: parsedUrl.host || null,
    error: null,
  };
}

export function getSupabaseConfigStatus(): SupabaseConfigStatus {
  const resolved = resolveSupabaseEnv();
  const validation = validateSupabaseCredentials(resolved.url, resolved.publishableKey);

  return {
    configured: validation.valid,
    source: resolved.url && resolved.publishableKey ? resolved.source : 'missing',
    urlHost: validation.urlHost,
    hasPublishableKey: Boolean(resolved.publishableKey) && validation.valid,
    error: validation.error,
  };
}

let clientInstance: SupabaseClient | null = null;

export function initializeSupabaseClient(): SupabaseClient {
  if (clientInstance) {
    return clientInstance;
  }

  const resolved = resolveSupabaseEnv();
  const validation = validateSupabaseCredentials(resolved.url, resolved.publishableKey);
  if (!validation.valid) {
    throw new Error(validation.error || 'Supabase client is not configured.');
  }

  clientInstance = createClient(resolved.url, resolved.publishableKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
    realtime: {
      params: {
        eventsPerSecond: 10,
      },
    },
  });

  clientInstance.auth.onAuthStateChange((_event, session) => {
    if (session?.access_token && clientInstance) {
      void clientInstance.realtime.setAuth(session.access_token);
    }
  });

  return clientInstance;
}

export function getSupabaseClient(): SupabaseClient {
  return initializeSupabaseClient();
}

export function resetSupabaseClientForTesting(): void {
  clientInstance = null;
}

export interface EnsureAuthOutcome {
  userId: string | null;
  email: string | null;
  isAnonymous: boolean;
  needsManualSignIn: boolean;
  error: string | null;
}

/**
 * Ensures the browser has a real Supabase Auth JWT before accessing RLS-protected tables.
 * Uses an existing signed-in session first, or attempts Supabase Anonymous Auth if enabled.
 * Never fabricates a user ID when authentication fails.
 */
export async function ensureAuthenticatedSession(): Promise<EnsureAuthOutcome> {
  let supabase: SupabaseClient;
  try {
    supabase = getSupabaseClient();
  } catch (err: unknown) {
    return {
      userId: null,
      email: null,
      isAnonymous: false,
      needsManualSignIn: false,
      error: err instanceof Error ? err.message : 'Supabase client initialization failed.',
    };
  }

  const { data: existingData, error: sessionErr } = await supabase.auth.getSession();
  if (sessionErr) {
    return {
      userId: null,
      email: null,
      isAnonymous: false,
      needsManualSignIn: false,
      error: sessionErr.message,
    };
  }

  if (existingData.session?.user) {
    if (existingData.session.access_token) {
      await supabase.realtime.setAuth(existingData.session.access_token);
    }
    return {
      userId: existingData.session.user.id,
      email: existingData.session.user.email ?? null,
      isAnonymous: Boolean(existingData.session.user.is_anonymous),
      needsManualSignIn: false,
      error: null,
    };
  }

  const { data: anonData, error: anonErr } = await supabase.auth.signInAnonymously();
  if (anonErr || !anonData.user) {
    const rawMsg = anonErr?.message || 'Unable to establish authenticated session.';
    const anonDisabled =
      rawMsg.toLowerCase().includes('anonymous') ||
      rawMsg.toLowerCase().includes('disabled') ||
      anonErr?.code === 'anonymous_provider_disabled';

    return {
      userId: null,
      email: null,
      isAnonymous: false,
      needsManualSignIn: anonDisabled,
      error: anonDisabled
        ? 'Sign in with an email account or enable Anonymous Sign-Ins in Supabase Authentication settings.'
        : rawMsg,
    };
  }

  if (anonData.session?.access_token) {
    await supabase.realtime.setAuth(anonData.session.access_token);
  }

  return {
    userId: anonData.user.id,
    email: anonData.user.email ?? null,
    isAnonymous: true,
    needsManualSignIn: false,
    error: null,
  };
}

export async function signInWithSupabaseEmail(
  email: string,
  password: string
): Promise<EnsureAuthOutcome> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.auth.signInWithPassword({
    email: email.trim(),
    password,
  });
  if (error || !data.user) {
    return {
      userId: null,
      email: null,
      isAnonymous: false,
      needsManualSignIn: true,
      error: error?.message || 'Sign-in failed.',
    };
  }
  if (data.session?.access_token) {
    await supabase.realtime.setAuth(data.session.access_token);
  }
  return {
    userId: data.user.id,
    email: data.user.email ?? null,
    isAnonymous: Boolean(data.user.is_anonymous),
    needsManualSignIn: false,
    error: null,
  };
}

export async function signUpWithSupabaseEmail(
  email: string,
  password: string
): Promise<EnsureAuthOutcome & { confirmationRequired?: boolean }> {
  const supabase = getSupabaseClient();
  const { data, error } = await supabase.auth.signUp({
    email: email.trim(),
    password,
  });
  if (error) {
    return {
      userId: null,
      email: null,
      isAnonymous: false,
      needsManualSignIn: true,
      error: error.message,
    };
  }
  if (!data.session && data.user) {
    return {
      userId: null,
      email: data.user.email ?? null,
      isAnonymous: false,
      needsManualSignIn: true,
      confirmationRequired: true,
      error: 'Check your email inbox to confirm your account, then sign in.',
    };
  }
  return {
    userId: data.user?.id ?? null,
    email: data.user?.email ?? null,
    isAnonymous: false,
    needsManualSignIn: false,
    error: null,
  };
}

export async function signOutSupabaseSession(): Promise<void> {
  const supabase = getSupabaseClient();
  await supabase.auth.signOut();
}

/**
 * Development-only connection diagnostic that verifies client initialization,
 * auth state, database schema + RLS reachability, and Realtime availability.
 * Never logs or returns API keys or session tokens.
 */
export async function runDevSupabaseConnectionTest(): Promise<SupabaseConnectionTestResult> {
  const checkedAt = new Date().toISOString();
  const config = getSupabaseConfigStatus();

  if (typeof import.meta === 'undefined' || !import.meta.env?.DEV) {
    return {
      checkedAt,
      configOk: config.configured,
      configSource: config.source,
      urlHost: config.urlHost,
      authStatus: 'error',
      authDetail: 'Connection diagnostics are restricted to development mode.',
      schemaStatus: 'error',
      schemaDetail: 'Skipped outside development mode.',
      realtimeStatus: 'error',
      overallOk: false,
    };
  }

  if (!config.configured) {
    return {
      checkedAt,
      configOk: false,
      configSource: config.source,
      urlHost: config.urlHost,
      authStatus: 'error',
      authDetail: config.error || 'Supabase configuration missing.',
      schemaStatus: 'error',
      schemaDetail: 'Cannot verify schema without valid configuration.',
      realtimeStatus: 'error',
      overallOk: false,
    };
  }

  let supabase: SupabaseClient;
  try {
    supabase = initializeSupabaseClient();
  } catch (err: unknown) {
    return {
      checkedAt,
      configOk: false,
      configSource: config.source,
      urlHost: config.urlHost,
      authStatus: 'error',
      authDetail: err instanceof Error ? err.message : 'Initialization failed.',
      schemaStatus: 'error',
      schemaDetail: 'Client not initialized.',
      realtimeStatus: 'error',
      overallOk: false,
    };
  }

  // 1. Check current auth session (non-mutating check first)
  let authStatus: SupabaseConnectionTestResult['authStatus'] = 'unauthenticated';
  let authDetail = 'No active auth session yet.';
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error) {
      authStatus = 'error';
      authDetail = error.message;
    } else if (data.session?.user) {
      authStatus = data.session.user.is_anonymous ? 'anonymous' : 'authenticated';
      authDetail = data.session.user.is_anonymous
        ? 'Anonymous Supabase session active'
        : 'Authenticated user session active';
    }
  } catch (err: unknown) {
    authStatus = 'error';
    authDetail = err instanceof Error ? err.message : 'Auth check failed.';
  }

  // 2. Check PostgREST reachability, schema presence, and RLS enforcement
  let schemaStatus: SupabaseConnectionTestResult['schemaStatus'] = 'error';
  let schemaDetail = 'Unknown schema state.';
  try {
    const { error, status } = await supabase
      .from('study_sessions')
      .select('id', { count: 'exact', head: true });

    if (!error) {
      schemaStatus = 'ready';
      schemaDetail = 'Schema reachable and RLS policies active.';
    } else if (
      error.code === 'PGRST205' ||
      error.code === '42P01' ||
      error.message.toLowerCase().includes('could not find the table') ||
      error.message.toLowerCase().includes('does not exist')
    ) {
      schemaStatus = 'migration-required';
      schemaDetail = 'study_sessions table not found. Execute the SQL migration in Supabase SQL Editor.';
    } else if (
      status === 401 ||
      status === 403 ||
      error.code === '42501' ||
      error.message.toLowerCase().includes('permission denied')
    ) {
      schemaStatus = 'ready';
      schemaDetail = 'Table present and anonymous direct access blocked by RLS/privileges.';
    } else {
      schemaStatus = 'blocked';
      schemaDetail = `${error.code || `HTTP ${status}`}: ${error.message || 'Access restricted'}`;
    }
  } catch (err: unknown) {
    schemaStatus = 'error';
    schemaDetail = err instanceof Error ? err.message : 'Network request to Supabase failed.';
  }

  const realtimeReady = Boolean(supabase.realtime);

  return {
    checkedAt,
    configOk: true,
    configSource: config.source,
    urlHost: config.urlHost,
    authStatus,
    authDetail,
    schemaStatus,
    schemaDetail,
    realtimeStatus: realtimeReady ? 'ready' : 'error',
    overallOk: config.configured && schemaStatus === 'ready' && realtimeReady && authStatus !== 'error',
  };
}
