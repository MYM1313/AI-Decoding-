export type ApiKeyStatus =
  | 'active'
  | 'standby'
  | 'quota_exhausted'
  | 'auth_failed'
  | 'unconfigured';

export interface NaraRouterCredentialSlot {
  id: 'api-1' | 'api-2' | 'api-3' | 'api-4';
  label: string;
  shortLabel: string;
  envVar: string;
  apiKey: string;
  maskedKey: string;
  configured: boolean;
  status: ApiKeyStatus;
  requests: number;
  successes: number;
  failures: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  usageReportedCount: number;
  providerQuotaRemaining: number | null;
  providerQuotaLimit: number | null;
  providerQuotaResetAt: string | null;
  exhaustedAt: string | null;
  exhaustedReason: string | null;
  lastUsedAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
}

export interface NaraRouterErrorEntry {
  timestamp: string;
  code: string;
  status: number | null;
  message: string;
  apiKeyId: string | null;
  apiKeyLabel: string | null;
  model: string | null;
}

export interface NaraRouterUsageDelta {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ProviderQuotaHeaders {
  remaining: number | null;
  limit: number | null;
  resetAt: string | null;
}

export interface PublicApiKeyStatus {
  id: string;
  label: string;
  shortLabel: string;
  envVar: string;
  maskedKey: string;
  configured: boolean;
  status: ApiKeyStatus;
  requests: number;
  successes: number;
  failures: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  usageReportedCount: number;
  providerQuotaRemaining: number | null;
  providerQuotaLimit: number | null;
  providerQuotaResetAt: string | null;
  exhaustedAt: string | null;
  exhaustedReason: string | null;
  lastUsedAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
}

const PLACEHOLDER_KEY_PATTERNS = [
  /^your_/i,
  /^my_/i,
  /^replace/i,
  /^placeholder/i,
  /^example/i,
  /^changeme/i,
];

const MAX_RECENT_ERRORS = 25;
const SLOT_DEFS: Array<{
  id: 'api-1' | 'api-2' | 'api-3' | 'api-4';
  label: string;
  shortLabel: string;
  envVar: string;
}> = [
  { id: 'api-1', label: 'API 1', shortLabel: 'api 1', envVar: 'NARAROUTER_API_KEY_1' },
  { id: 'api-2', label: 'API 2', shortLabel: 'api 2', envVar: 'NARAROUTER_API_KEY_2' },
  { id: 'api-3', label: 'API 3', shortLabel: 'api 3', envVar: 'NARAROUTER_API_KEY_3' },
  { id: 'api-4', label: 'API 4', shortLabel: 'api 4', envVar: 'NARAROUTER_API_KEY_4' },
];

export function sanitizeSecretMessage(raw: string): string {
  return raw
    .replace(/sk-nry-[A-Za-z0-9_-]{4,}/gi, '[REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{12,}/gi, '[REDACTED]')
    .replace(/nvapi-[A-Za-z0-9_-]{8,}/gi, '[REDACTED]')
    .replace(/AIza[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, '$1[REDACTED]');
}

export function maskApiKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (!trimmed) return 'Not configured';
  if (trimmed.length <= 8) return '****';
  const tail = trimmed.slice(-4);
  return `sk-••••${tail}`;
}

function isUsableApiKey(raw?: string): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || trimmed.length < 8) return '';
  if (PLACEHOLDER_KEY_PATTERNS.some((re) => re.test(trimmed))) return '';
  return trimmed;
}

export function extractProviderQuotaHeaders(
  headers?: Headers | Record<string, string | undefined> | null
): ProviderQuotaHeaders {
  if (!headers) return { remaining: null, limit: null, resetAt: null };
  const get = (name: string): string | null => {
    if (typeof (headers as Headers).get === 'function') {
      return (headers as Headers).get(name) ?? (headers as Headers).get(name.toLowerCase());
    }
    const rec = headers as Record<string, string | undefined>;
    return rec[name] ?? rec[name.toLowerCase()] ?? null;
  };

  const remRaw =
    get('x-ratelimit-remaining-tokens') ??
    get('x-quota-remaining-tokens') ??
    get('x-quota-remaining') ??
    get('x-daily-tokens-remaining');
  const limitRaw =
    get('x-ratelimit-limit-tokens') ??
    get('x-quota-limit-tokens') ??
    get('x-quota-limit') ??
    get('x-daily-tokens-limit');
  const resetRaw =
    get('x-ratelimit-reset-tokens') ??
    get('x-quota-reset') ??
    get('x-daily-tokens-reset');

  const parsedRem = remRaw !== null ? Number(remRaw) : NaN;
  const parsedLimit = limitRaw !== null ? Number(limitRaw) : NaN;

  return {
    remaining: Number.isFinite(parsedRem) && parsedRem >= 0 ? parsedRem : null,
    limit: Number.isFinite(parsedLimit) && parsedLimit >= 0 ? parsedLimit : null,
    resetAt: resetRaw && resetRaw.trim() ? resetRaw.trim() : null,
  };
}

function createEmptySlot(def: (typeof SLOT_DEFS)[number]): NaraRouterCredentialSlot {
  return {
    id: def.id,
    label: def.label,
    shortLabel: def.shortLabel,
    envVar: def.envVar,
    apiKey: '',
    maskedKey: 'Not configured',
    configured: false,
    status: 'unconfigured',
    requests: 0,
    successes: 0,
    failures: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    usageReportedCount: 0,
    providerQuotaRemaining: null,
    providerQuotaLimit: null,
    providerQuotaResetAt: null,
    exhaustedAt: null,
    exhaustedReason: null,
    lastUsedAt: null,
    lastSuccessAt: null,
    lastError: null,
  };
}

function resolveEnvKeys(env: NodeJS.ProcessEnv): string[] {
  const indexed = [
    isUsableApiKey(env.NARAROUTER_API_KEY_1),
    isUsableApiKey(env.NARAROUTER_API_KEY_2),
    isUsableApiKey(env.NARAROUTER_API_KEY_3),
    isUsableApiKey(env.NARAROUTER_API_KEY_4),
  ];

  if (indexed.some(Boolean)) {
    return indexed;
  }

  const csvRaw = env.NARAROUTER_API_KEYS?.trim() ?? '';
  if (csvRaw) {
    const parts = csvRaw
      .split(/[\n,;]+/)
      .map((item) => isUsableApiKey(item))
      .filter(Boolean)
      .slice(0, 4);
    if (parts.length > 0) {
      return [parts[0] ?? '', parts[1] ?? '', parts[2] ?? '', parts[3] ?? ''];
    }
  }

  const single = isUsableApiKey(env.NARAROUTER_API_KEY);
  return [single, '', '', ''];
}

/**
 * Manages up to 4 NaraRouter server credentials (`api-1`..`api-4`).
 * Strict rotation rule: rotates to the next key ONLY when the current key's
 * token quota is exhausted. NEVER rotates for RPM rate limits (429 RPM),
 * transient 503 outages, 400 bad requests, or timeouts.
 */
export class NaraRouterKeyPool {
  private slots: NaraRouterCredentialSlot[] = SLOT_DEFS.map(createEmptySlot);
  private activeIndex = 0;
  private lastEnvSignature = '';

  private lastSuccessAt: string | null = null;
  private lastSuccessApiKeyId: string | null = null;
  private lastSuccessApiKeyLabel: string | null = null;
  private lastSuccessModel: string | null = null;
  private lastError: NaraRouterErrorEntry | null = null;
  private recentErrors: NaraRouterErrorEntry[] = [];
  private totalRequests = 0;
  private totalSuccesses = 0;
  private totalPromptTokens = 0;
  private totalCompletionTokens = 0;
  private totalTokens = 0;
  private usageAvailableFromProvider = false;
  private lastProviderQuota: ProviderQuotaHeaders = {
    remaining: null,
    limit: null,
    resetAt: null,
  };
  private modelUnavailableUntil = new Map<string, number>();

  private readonly envProvider?: () => NodeJS.ProcessEnv;

  constructor(envProvider?: () => NodeJS.ProcessEnv) {
    this.envProvider = envProvider;
    this.syncFromEnv();
  }

  markModelUnavailableTemporarily(model: string, ttlMs = 20_000, nowMs = Date.now()): void {
    const clean = model.trim();
    if (!clean) return;
    this.modelUnavailableUntil.set(clean, nowMs + Math.max(1_000, ttlMs));
  }

  clearModelUnavailable(model: string): void {
    const clean = model.trim();
    if (!clean) return;
    this.modelUnavailableUntil.delete(clean);
  }

  isModelTemporarilyUnavailable(model: string, nowMs = Date.now()): boolean {
    const clean = model.trim();
    if (!clean) return false;
    const until = this.modelUnavailableUntil.get(clean);
    if (!until) return false;
    if (nowMs >= until) {
      this.modelUnavailableUntil.delete(clean);
      return false;
    }
    return true;
  }

  syncFromEnv(explicitEnv?: NodeJS.ProcessEnv): void {
    const env = explicitEnv ?? (this.envProvider ? this.envProvider() : process.env);
    const keys = resolveEnvKeys(env);
    const signature = keys.map((k) => (k ? `${k.length}:${k.slice(-4)}` : '')).join('|');
    if (signature === this.lastEnvSignature) {
      return;
    }
    this.lastEnvSignature = signature;

    for (let i = 0; i < SLOT_DEFS.length; i++) {
      const slot = this.slots[i];
      const nextKey = keys[i] ?? '';
      const keyChanged = slot.apiKey !== nextKey;
      slot.apiKey = nextKey;
      slot.configured = Boolean(nextKey);
      slot.maskedKey = nextKey ? maskApiKey(nextKey) : 'Not configured';
      if (!slot.configured) {
        slot.status = 'unconfigured';
        slot.exhaustedAt = null;
        slot.exhaustedReason = null;
      } else if (keyChanged || slot.status === 'unconfigured') {
        slot.status = 'standby';
        slot.exhaustedAt = null;
        slot.exhaustedReason = null;
      }
    }

    this.recomputeActiveStatuses();
  }

  private recomputeActiveStatuses(): void {
    // Keep current activeIndex if it is configured & not exhausted/auth_failed
    const current = this.slots[this.activeIndex];
    if (!current || !current.configured || current.status === 'quota_exhausted' || current.status === 'auth_failed') {
      const nextIdx = this.slots.findIndex(
        (s) => s.configured && s.status !== 'quota_exhausted' && s.status !== 'auth_failed'
      );
      if (nextIdx !== -1) {
        this.activeIndex = nextIdx;
      }
    }

    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      if (!s.configured) {
        s.status = 'unconfigured';
      } else if (s.status === 'quota_exhausted' || s.status === 'auth_failed') {
        // preserve terminal states until explicitly reset or env key changes
      } else {
        s.status = i === this.activeIndex ? 'active' : 'standby';
      }
    }
  }

  getConfiguredCount(): number {
    this.syncFromEnv();
    return this.slots.filter((s) => s.configured).length;
  }

  hasAvailableKey(): boolean {
    this.syncFromEnv();
    return this.slots.some(
      (s) => s.configured && s.status !== 'quota_exhausted' && s.status !== 'auth_failed'
    );
  }

  areAllConfiguredKeysExhausted(): boolean {
    this.syncFromEnv();
    const configured = this.slots.filter((s) => s.configured);
    return configured.length > 0 && configured.every((s) => s.status === 'quota_exhausted');
  }

  getActiveCredential(): NaraRouterCredentialSlot | null {
    this.syncFromEnv();
    this.recomputeActiveStatuses();
    const slot = this.slots[this.activeIndex];
    if (!slot || !slot.configured || slot.status === 'quota_exhausted' || slot.status === 'auth_failed') {
      return null;
    }
    return slot;
  }

  getAllConfiguredCredentials(): NaraRouterCredentialSlot[] {
    this.syncFromEnv();
    this.recomputeActiveStatuses();
    return this.slots.filter((s) => s.configured);
  }

  getCredentialById(keyId: string): NaraRouterCredentialSlot | null {
    this.syncFromEnv();
    return this.slots.find((s) => s.id === keyId && s.configured) ?? null;
  }

  /**
   * Explicitly rotates the active credential for developer verification/testing.
   * Automatic runtime rotation continues to happen ONLY via markQuotaExhaustedAndRotate.
   */
  rotateActiveKey(targetKeyId?: string): NaraRouterCredentialSlot | null {
    this.syncFromEnv();
    if (targetKeyId) {
      const idx = this.slots.findIndex(
        (s) =>
          s.id === targetKeyId &&
          s.configured &&
          s.status !== 'quota_exhausted' &&
          s.status !== 'auth_failed'
      );
      if (idx === -1) return null;
      this.activeIndex = idx;
      this.recomputeActiveStatuses();
      return this.slots[idx];
    }

    for (let offset = 1; offset <= this.slots.length; offset++) {
      const candidateIdx = (this.activeIndex + offset) % this.slots.length;
      const candidate = this.slots[candidateIdx];
      if (
        candidate.configured &&
        candidate.status !== 'quota_exhausted' &&
        candidate.status !== 'auth_failed'
      ) {
        this.activeIndex = candidateIdx;
        this.recomputeActiveStatuses();
        return candidate;
      }
    }
    return null;
  }

  /**
   * Marks the specified key as token-quota-exhausted and rotates smoothly to the
   * next configured non-exhausted key. Returns the newly active key (or null if all exhausted).
   * MUST ONLY be called for explicit token/credit quota exhaustion — NEVER for 429 RPM or 503.
   */
  markQuotaExhaustedAndRotate(
    keyId: string,
    reason: string
  ): NaraRouterCredentialSlot | null {
    const idx = this.slots.findIndex((s) => s.id === keyId);
    if (idx === -1) return this.getActiveCredential();

    const exhaustedSlot = this.slots[idx];
    const nowIso = new Date().toISOString();
    exhaustedSlot.status = 'quota_exhausted';
    exhaustedSlot.exhaustedAt = nowIso;
    exhaustedSlot.exhaustedReason = sanitizeSecretMessage(reason).slice(0, 200);
    exhaustedSlot.lastError = exhaustedSlot.exhaustedReason;

    // Search forward circularly for the next usable key
    for (let offset = 1; offset < this.slots.length; offset++) {
      const candidateIdx = (idx + offset) % this.slots.length;
      const candidate = this.slots[candidateIdx];
      if (
        candidate.configured &&
        candidate.status !== 'quota_exhausted' &&
        candidate.status !== 'auth_failed'
      ) {
        this.activeIndex = candidateIdx;
        this.recomputeActiveStatuses();
        return candidate;
      }
    }

    this.recomputeActiveStatuses();
    return null;
  }

  markAuthFailed(keyId: string, message: string): void {
    const slot = this.slots.find((s) => s.id === keyId);
    if (!slot) return;
    slot.status = 'auth_failed';
    slot.lastError = sanitizeSecretMessage(message).slice(0, 200);
    this.recomputeActiveStatuses();
  }

  recordAttemptStart(keyId: string): void {
    const slot = this.slots.find((s) => s.id === keyId);
    const nowIso = new Date().toISOString();
    this.totalRequests += 1;
    if (slot) {
      slot.requests += 1;
      slot.lastUsedAt = nowIso;
    }
  }

  recordSuccess(
    keyId: string,
    model: string,
    usage: NaraRouterUsageDelta | null,
    quota?: ProviderQuotaHeaders
  ): void {
    const slot = this.slots.find((s) => s.id === keyId);
    const nowIso = new Date().toISOString();
    this.totalSuccesses += 1;
    this.lastSuccessAt = nowIso;
    this.lastSuccessApiKeyId = keyId;
    this.lastSuccessApiKeyLabel = slot?.shortLabel ?? keyId;
    this.lastSuccessModel = model;

    if (slot) {
      slot.successes += 1;
      slot.lastSuccessAt = nowIso;
      slot.lastError = null;
      if (usage) {
        slot.promptTokens += usage.promptTokens;
        slot.completionTokens += usage.completionTokens;
        slot.totalTokens += usage.totalTokens;
        slot.usageReportedCount += 1;
      }
      if (quota) {
        if (quota.remaining !== null) slot.providerQuotaRemaining = quota.remaining;
        if (quota.limit !== null) slot.providerQuotaLimit = quota.limit;
        if (quota.resetAt !== null) slot.providerQuotaResetAt = quota.resetAt;
      }
    }

    if (usage) {
      this.usageAvailableFromProvider = true;
      this.totalPromptTokens += usage.promptTokens;
      this.totalCompletionTokens += usage.completionTokens;
      this.totalTokens += usage.totalTokens;
    }

    if (quota && (quota.remaining !== null || quota.limit !== null)) {
      this.lastProviderQuota = quota;
    }
  }

  recordError(entry: {
    code: string;
    status: number | null;
    message: string;
    apiKeyId?: string | null;
    model?: string | null;
  }): void {
    const safeMsg = sanitizeSecretMessage(entry.message).slice(0, 220);
    const slot = entry.apiKeyId ? this.slots.find((s) => s.id === entry.apiKeyId) : undefined;
    if (slot) {
      slot.failures += 1;
      slot.lastError = safeMsg;
    }

    const record: NaraRouterErrorEntry = {
      timestamp: new Date().toISOString(),
      code: entry.code,
      status: entry.status,
      message: safeMsg,
      apiKeyId: entry.apiKeyId ?? null,
      apiKeyLabel: slot?.shortLabel ?? null,
      model: entry.model ?? null,
    };
    this.lastError = record;
    this.recentErrors.unshift(record);
    if (this.recentErrors.length > MAX_RECENT_ERRORS) {
      this.recentErrors.length = MAX_RECENT_ERRORS;
    }
  }

  resetExhaustedStatus(keyId?: string): number {
    this.syncFromEnv();
    let count = 0;
    for (const slot of this.slots) {
      if (keyId && slot.id !== keyId) continue;
      if (slot.configured && (slot.status === 'quota_exhausted' || slot.status === 'auth_failed')) {
        slot.status = 'standby';
        slot.exhaustedAt = null;
        slot.exhaustedReason = null;
        slot.lastError = null;
        count += 1;
      }
    }
    this.recomputeActiveStatuses();
    return count;
  }

  getPublicSnapshot(): {
    configuredCount: number;
    activeKeyId: string | null;
    activeKeyLabel: string | null;
    allKeysExhausted: boolean;
    keys: PublicApiKeyStatus[];
    totalRequests: number;
    totalSuccesses: number;
    totalPromptTokens: number;
    totalCompletionTokens: number;
    totalTokens: number;
    usageAvailableFromProvider: boolean;
    providerQuota: ProviderQuotaHeaders;
    lastSuccessAt: string | null;
    lastSuccessApiKeyId: string | null;
    lastSuccessApiKeyLabel: string | null;
    lastSuccessModel: string | null;
    lastError: NaraRouterErrorEntry | null;
    recentErrors: NaraRouterErrorEntry[];
  } {
    this.syncFromEnv();
    this.recomputeActiveStatuses();
    const active = this.getActiveCredential();
    const keys: PublicApiKeyStatus[] = this.slots.map((s) => ({
      id: s.id,
      label: s.label,
      shortLabel: s.shortLabel,
      envVar: s.envVar,
      maskedKey: s.maskedKey,
      configured: s.configured,
      status: s.status,
      requests: s.requests,
      successes: s.successes,
      failures: s.failures,
      promptTokens: s.promptTokens,
      completionTokens: s.completionTokens,
      totalTokens: s.totalTokens,
      usageReportedCount: s.usageReportedCount,
      providerQuotaRemaining: s.providerQuotaRemaining,
      providerQuotaLimit: s.providerQuotaLimit,
      providerQuotaResetAt: s.providerQuotaResetAt,
      exhaustedAt: s.exhaustedAt,
      exhaustedReason: s.exhaustedReason,
      lastUsedAt: s.lastUsedAt,
      lastSuccessAt: s.lastSuccessAt,
      lastError: s.lastError,
    }));

    return {
      configuredCount: keys.filter((k) => k.configured).length,
      activeKeyId: active?.id ?? null,
      activeKeyLabel: active?.shortLabel ?? null,
      allKeysExhausted: this.areAllConfiguredKeysExhausted(),
      keys,
      totalRequests: this.totalRequests,
      totalSuccesses: this.totalSuccesses,
      totalPromptTokens: this.totalPromptTokens,
      totalCompletionTokens: this.totalCompletionTokens,
      totalTokens: this.totalTokens,
      usageAvailableFromProvider: this.usageAvailableFromProvider,
      providerQuota: { ...this.lastProviderQuota },
      lastSuccessAt: this.lastSuccessAt,
      lastSuccessApiKeyId: this.lastSuccessApiKeyId,
      lastSuccessApiKeyLabel: this.lastSuccessApiKeyLabel,
      lastSuccessModel: this.lastSuccessModel,
      lastError: this.lastError ? { ...this.lastError } : null,
      recentErrors: this.recentErrors.map((e) => ({ ...e })),
    };
  }

  resetAllForTests(): void {
    this.slots = SLOT_DEFS.map(createEmptySlot);
    this.activeIndex = 0;
    this.lastEnvSignature = '';
    this.lastSuccessAt = null;
    this.lastSuccessApiKeyId = null;
    this.lastSuccessApiKeyLabel = null;
    this.lastSuccessModel = null;
    this.lastError = null;
    this.recentErrors = [];
    this.totalRequests = 0;
    this.totalSuccesses = 0;
    this.totalPromptTokens = 0;
    this.totalCompletionTokens = 0;
    this.totalTokens = 0;
    this.usageAvailableFromProvider = false;
    this.lastProviderQuota = { remaining: null, limit: null, resetAt: null };
    this.modelUnavailableUntil.clear();
    this.syncFromEnv();
  }
}

export const globalNaraRouterKeyPool = new NaraRouterKeyPool();
