import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  KeyRound,
  Loader2,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import {
  fetchNaraRouterStatus,
  resetNaraRouterQuota,
  testNaraRouterConnection,
  type NaraRouterGatewayTestResponse,
  type NaraRouterKeyStatus,
  type NaraRouterStatusResponse,
} from '../services/api/practiceClient';

function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Date(parsed).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function connectionBadge(status: NaraRouterStatusResponse['connectionStatus']) {
  switch (status) {
    case 'connected':
      return {
        label: 'Connected',
        cls: 'bg-[#16A34A]/10 border-[#16A34A]/30 text-[#16A34A]',
      };
    case 'degraded':
      return {
        label: 'Degraded',
        cls: 'bg-amber-50 border-amber-300 text-amber-800',
      };
    case 'quota_exhausted':
      return {
        label: 'All Keys Exhausted',
        cls: 'bg-rose-50 border-rose-300 text-rose-700',
      };
    case 'unconfigured':
      return {
        label: 'Keys Not Configured',
        cls: 'bg-amber-50 border-amber-300 text-amber-800',
      };
    default:
      return {
        label: 'Error',
        cls: 'bg-rose-50 border-rose-300 text-rose-700',
      };
  }
}

function keyStatusBadge(status: NaraRouterKeyStatus['status']) {
  switch (status) {
    case 'active':
      return {
        label: 'Active',
        cls: 'bg-[#16A34A]/10 border-[#16A34A]/30 text-[#16A34A]',
      };
    case 'standby':
      return {
        label: 'Standby',
        cls: 'bg-[#F7F8FA] border-[#E5E7EB] text-[#52525B]',
      };
    case 'quota_exhausted':
      return {
        label: 'Tokens Over',
        cls: 'bg-rose-50 border-rose-300 text-rose-700',
      };
    case 'auth_failed':
      return {
        label: 'Auth Failed',
        cls: 'bg-rose-50 border-rose-300 text-rose-700',
      };
    default:
      return {
        label: 'Not Set',
        cls: 'bg-[#F7F8FA] border-dashed border-[#D4D4D8] text-[#737373]',
      };
  }
}

export function NaraRouterDashboard() {
  const [status, setStatus] = useState<NaraRouterStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<NaraRouterGatewayTestResponse | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  const [resettingKeyId, setResettingKeyId] = useState<string | 'all' | null>(null);
  const [resetMessage, setResetMessage] = useState<string | null>(null);

  const loadStatus = useCallback(async (isInitial = false) => {
    if (isInitial) setLoading(true);
    else setRefreshing(true);
    setError(null);
    try {
      const next = await fetchNaraRouterStatus();
      setStatus(next);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to load NaraRouter status.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus(true);
  }, [loadStatus]);

  const handleTestGateway = async () => {
    setTesting(true);
    setTestError(null);
    setTestResult(null);
    try {
      const result = await testNaraRouterConnection();
      setTestResult(result);
    } catch (err: unknown) {
      setTestError(err instanceof Error ? err.message : 'Gateway reachability test failed.');
    } finally {
      setTesting(false);
    }
  };

  const handleResetQuota = async (keyId?: string) => {
    setResettingKeyId(keyId ?? 'all');
    setResetMessage(null);
    setError(null);
    try {
      const updated = await resetNaraRouterQuota(keyId);
      setStatus(updated);
      setResetMessage(
        keyId
          ? `Reset exhausted/error status for ${keyId.replace('-', ' ')}.`
          : 'Reset exhausted/error status for all configured keys.'
      );
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to reset key status.');
    } finally {
      setResettingKeyId(null);
    }
  };

  if (loading && !status) {
    return (
      <div className="rounded-2xl border border-[#E5E7EB] bg-white p-8 flex items-center justify-center gap-2.5 text-sm text-[#52525B]">
        <Loader2 className="w-4 h-4 animate-spin text-[#6D5DFB]" aria-hidden="true" />
        <span>Loading NaraRouter API configuration...</span>
      </div>
    );
  }

  const rpmPct = status
    ? Math.min(
        100,
        Math.round(
          (status.rateLimit.requestsInWindow / Math.max(1, status.rateLimit.maxRequestsPerMinute)) *
            100
        )
      )
    : 0;
  const connBadge = status ? connectionBadge(status.connectionStatus) : null;
  const hasAnyExhaustedOrFailed = Boolean(
    status?.credentials.keys.some(
      (k) => k.status === 'quota_exhausted' || k.status === 'auth_failed'
    )
  );

  return (
    <div className="space-y-6">
      {/* Connection Overview */}
      <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Server className="w-4 h-4 text-[#6D5DFB] shrink-0" aria-hidden="true" />
              <h2 className="text-sm font-semibold text-[#171717]">NaraRouter AI Gateway</h2>
              {connBadge && (
                <span
                  className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${connBadge.cls}`}
                >
                  {connBadge.label}
                </span>
              )}
            </div>
            <p className="text-xs text-[#52525B] break-all">
              Endpoint:{' '}
              <span className="font-mono text-[#171717]">
                {status?.baseUrl ?? 'https://router.bynara.id/v1'}
              </span>{' '}
              · Sole AI provider for practice question solving
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void handleTestGateway()}
              disabled={testing}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] disabled:opacity-50 text-white text-xs font-semibold transition-colors whitespace-nowrap"
            >
              {testing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Activity className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>{testing ? 'Testing...' : 'Test Gateway'}</span>
            </button>
            <button
              type="button"
              onClick={() => void loadStatus(false)}
              disabled={refreshing}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] hover:bg-[#EFEFF2] disabled:opacity-50 text-xs font-medium text-[#171717] transition-colors whitespace-nowrap"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700 flex items-center gap-2"
          >
            <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        {resetMessage && (
          <div className="rounded-xl border border-[#16A34A]/30 bg-[#16A34A]/5 p-3 text-xs text-[#16A34A] flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
            <span>{resetMessage}</span>
          </div>
        )}

        {testResult && (
          <div
            className={`rounded-xl border p-3 text-xs space-y-1 ${
              testResult.reachable
                ? 'border-[#16A34A]/30 bg-[#16A34A]/5 text-[#171717]'
                : 'border-rose-200 bg-rose-50 text-rose-800'
            }`}
          >
            <div className="flex flex-wrap items-center gap-2 font-semibold">
              {testResult.reachable ? (
                <CheckCircle2 className="w-4 h-4 text-[#16A34A] shrink-0" aria-hidden="true" />
              ) : (
                <XCircle className="w-4 h-4 text-rose-600 shrink-0" aria-hidden="true" />
              )}
              <span>
                {testResult.reachable
                  ? `Gateway reachable (HTTP ${testResult.status}) in ${testResult.latencyMs} ms`
                  : `Gateway unreachable${testResult.status ? ` (HTTP ${testResult.status})` : ''}`}
              </span>
            </div>
            {testResult.reachable ? (
              <p className="text-[#52525B]">
                {testResult.message ||
                  `Connected to NaraRouter${
                    typeof testResult.modelCount === 'number'
                      ? ` (${testResult.modelCount} models available)`
                      : ''
                  }.`}{' '}
                (0 completion tokens spent)
              </p>
            ) : (
              <p>
                {testResult.message ||
                  'Check network connectivity and NARAROUTER_API_BASE_URL.'}
              </p>
            )}
          </div>
        )}

        {testError && (
          <div
            role="alert"
            className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700"
          >
            {testError}
          </div>
        )}

        {/* Models Row */}
        {status && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 pt-1">
            <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-3 space-y-0.5">
              <p className="text-[11px] font-medium text-[#52525B]">Fast Easy Model</p>
              <p className="text-xs font-mono font-semibold text-[#171717] break-all">
                {status.models.fast ?? status.models.primary}
              </p>
              <p className="text-[10px] font-mono text-[#737373]">NARAROUTER_FAST_MODEL</p>
            </div>
            <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-3 space-y-0.5">
              <p className="text-[11px] font-medium text-[#52525B]">Complex Math / Logic</p>
              <p className="text-xs font-mono font-semibold text-[#171717] break-all">
                {status.models.reasoning ?? status.models.primary}
              </p>
              <p className="text-[10px] font-mono text-[#737373]">NARAROUTER_REASONING_MODEL</p>
            </div>
            <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-3 space-y-0.5">
              <p className="text-[11px] font-medium text-[#52525B]">Standard Model</p>
              <p className="text-xs font-mono font-semibold text-[#171717] break-all">
                {status.models.primary}
              </p>
              <p className="text-[10px] font-mono text-[#737373]">NARAROUTER_MODEL</p>
            </div>
            <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-3 space-y-0.5">
              <p className="text-[11px] font-medium text-[#52525B]">Vision Model</p>
              <p className="text-xs font-mono font-semibold text-[#171717] break-all">
                {status.models.vision}
              </p>
              <p className="text-[10px] font-mono text-[#737373]">NARAROUTER_VISION_MODEL</p>
            </div>
            <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-3 space-y-0.5">
              <p className="text-[11px] font-medium text-[#52525B]">Fallback Model</p>
              <p className="text-xs font-mono font-semibold text-[#171717] break-all">
                {status.models.fallback ?? 'Disabled'}
              </p>
              <p className="text-[10px] font-mono text-[#737373]">NARAROUTER_FALLBACK_MODEL</p>
            </div>
          </div>
        )}
      </section>

      {/* Rolling 60s Rate Limit & Real Token Usage */}
      {status && (
        <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0 flex-1">
              <h2 className="text-sm font-semibold text-[#171717]">
                Global Rate Limit (Rolling 60s Window)
              </h2>
              <p className="text-xs text-[#52525B] mt-0.5">
                {status.serverScopeNote}
              </p>
            </div>
            <div className="text-right font-mono-tabular shrink-0">
              <p className="text-lg font-bold text-[#171717]">
                {status.rateLimit.requestsInWindow}{' '}
                <span className="text-xs font-medium text-[#737373]">
                  / {status.rateLimit.maxRequestsPerMinute} RPM
                </span>
              </p>
              <p className="text-[11px] text-[#52525B]">
                {status.rateLimit.remainingInWindow} remaining · Queue {status.rateLimit.queueDepth}/
                {status.rateLimit.maxQueueSize}
              </p>
            </div>
          </div>

          <div
            role="progressbar"
            aria-valuenow={status.rateLimit.requestsInWindow}
            aria-valuemin={0}
            aria-valuemax={status.rateLimit.maxRequestsPerMinute}
            aria-label="Current requests per minute"
            className="h-2.5 w-full rounded-full bg-[#F7F8FA] overflow-hidden border border-[#E5E7EB]"
          >
            <div
              className={`h-full transition-all duration-300 ${
                rpmPct >= 90 ? 'bg-rose-500' : rpmPct >= 70 ? 'bg-amber-500' : 'bg-[#6D5DFB]'
              }`}
              style={{ width: `${rpmPct}%` }}
            />
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-3">
              <p className="text-[11px] text-[#52525B]">Allowed / Queued</p>
              <p className="text-sm font-semibold font-mono-tabular text-[#171717] mt-0.5">
                {status.rateLimit.totalAllowed} / {status.rateLimit.totalQueued}
              </p>
            </div>
            <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-3">
              <p className="text-[11px] text-[#52525B]">429 Rejected</p>
              <p className="text-sm font-semibold font-mono-tabular text-[#171717] mt-0.5">
                {status.rateLimit.totalRejected}
              </p>
            </div>
            <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-3">
              <p className="text-[11px] text-[#52525B]">Tokens Used (Total)</p>
              <p className="text-sm font-semibold font-mono-tabular text-[#171717] mt-0.5">
                {status.usage.totalTokens.toLocaleString()}
              </p>
              <p className="text-[10px] text-[#737373] font-mono-tabular">
                {status.usage.totalPromptTokens.toLocaleString()} in ·{' '}
                {status.usage.totalCompletionTokens.toLocaleString()} out
              </p>
            </div>
            <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-3">
              <p className="text-[11px] text-[#52525B]">Dedup Cache Hits</p>
              <p className="text-sm font-semibold font-mono-tabular text-[#171717] mt-0.5">
                {status.deduplication.cacheHits + status.deduplication.coalescedHits}
              </p>
              <p className="text-[10px] text-[#737373]">
                {status.deduplication.cacheHits} cached · {status.deduplication.coalescedHits}{' '}
                coalesced
              </p>
            </div>
          </div>

          <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-[#52525B]">Provider Remaining Quota</span>
            <span className="font-medium text-[#171717] font-mono-tabular">
              {status.usage.providerQuota.remaining !== null
                ? `${status.usage.providerQuota.remaining.toLocaleString()}${
                    status.usage.providerQuota.limit !== null
                      ? ` / ${status.usage.providerQuota.limit.toLocaleString()}`
                      : ''
                  } (from provider headers)`
                : 'Not exposed by NaraRouter headers (never estimated)'}
            </span>
          </div>
        </section>
      )}

      {/* Multi-Credential Pool (4 Keys) */}
      {status && (
        <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-[#6D5DFB]" aria-hidden="true" />
                <h2 className="text-sm font-semibold text-[#171717]">
                  Configured API Credentials ({status.credentials.configuredCount} / 4)
                </h2>
              </div>
              <p className="text-xs text-[#52525B] mt-0.5">
                Keys rotate strictly when a key&apos;s token quota is exhausted — never for 30 RPM
                rate limits, HTTP 503 outages, or timeouts.
              </p>
            </div>

            <button
              type="button"
              onClick={() => void handleResetQuota()}
              disabled={resettingKeyId !== null || !hasAnyExhaustedOrFailed}
              className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] hover:bg-[#EFEFF2] disabled:opacity-45 text-xs font-medium text-[#171717] transition-colors whitespace-nowrap"
            >
              {resettingKeyId === 'all' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>Reset Exhausted Status</span>
            </button>
          </div>

          <div className="overflow-x-auto -mx-1 px-1">
            <table className="w-full text-left text-xs border-collapse min-w-[600px]">
              <thead>
                <tr className="border-b border-[#E5E7EB] text-[11px] text-[#737373]">
                  <th className="py-2 pr-3 font-medium">Key Slot</th>
                  <th className="py-2 pr-3 font-medium">Status</th>
                  <th className="py-2 pr-3 font-medium">Masked Secret</th>
                  <th className="py-2 pr-3 font-medium">Requests</th>
                  <th className="py-2 pr-3 font-medium">Tokens</th>
                  <th className="py-2 pr-3 font-medium">Quota</th>
                  <th className="py-2 pr-3 font-medium">Last Used</th>
                  <th className="py-2 text-right font-medium">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E7EB]">
                {status.credentials.keys.map((key) => {
                  const badge = keyStatusBadge(key.status);
                  return (
                    <tr key={key.id} className="align-top">
                      <td className="py-3 pr-3">
                        <p className="font-mono font-semibold text-[#171717] uppercase">
                          {key.shortLabel}
                        </p>
                        <p className="text-[10px] font-mono text-[#737373]">{key.envVar}</p>
                      </td>
                      <td className="py-3 pr-3">
                        <span
                          className={`inline-block px-2 py-0.5 rounded border text-[10px] font-semibold whitespace-nowrap ${badge.cls}`}
                        >
                          {badge.label}
                        </span>
                        {key.lastError && (
                          <p
                            className="text-[10px] text-rose-600 mt-1 max-w-[170px] truncate"
                            title={key.lastError}
                          >
                            {key.lastError}
                          </p>
                        )}
                      </td>
                      <td className="py-3 pr-3 font-mono text-[#52525B] whitespace-nowrap">
                        {key.configured ? key.maskedKey : '—'}
                      </td>
                      <td className="py-3 pr-3 font-mono-tabular whitespace-nowrap">
                        <span className="font-medium text-[#171717]">{key.requests}</span>
                        <span className="block text-[10px] text-[#737373]">
                          {key.successes} ok · {key.failures} err
                        </span>
                      </td>
                      <td className="py-3 pr-3 font-mono-tabular whitespace-nowrap">
                        <span className="font-medium text-[#171717]">
                          {key.totalTokens.toLocaleString()}
                        </span>
                        <span className="block text-[10px] text-[#737373]">
                          {key.promptTokens}p / {key.completionTokens}c
                        </span>
                      </td>
                      <td className="py-3 pr-3 text-[#52525B] whitespace-nowrap font-mono-tabular">
                        {key.providerQuotaRemaining !== null
                          ? `${key.providerQuotaRemaining.toLocaleString()}`
                          : 'Not exposed'}
                      </td>
                      <td className="py-3 pr-3 text-[#52525B] whitespace-nowrap font-mono-tabular">
                        {formatRelativeTime(key.lastUsedAt)}
                      </td>
                      <td className="py-3 text-right">
                        {(key.status === 'quota_exhausted' || key.status === 'auth_failed') && (
                          <button
                            type="button"
                            onClick={() => void handleResetQuota(key.id)}
                            disabled={resettingKeyId !== null}
                            className="px-2.5 py-1 rounded-lg border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-[11px] font-medium text-[#171717]"
                          >
                            {resettingKeyId === key.id ? 'Resetting...' : 'Reset'}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-3.5 text-xs text-[#52525B] space-y-1.5">
            <div className="flex items-center gap-1.5 font-semibold text-[#171717]">
              <ShieldCheck className="w-4 h-4 text-[#16A34A] shrink-0" aria-hidden="true" />
              <span>Server-Only Credential Configuration</span>
            </div>
            <p className="leading-relaxed">
              API keys are never entered in the browser, logged, or bundled into frontend assets.
              Store your 4 keys in server environment variables:{' '}
              <span className="font-mono text-[#171717]">
                NARAROUTER_API_KEY_1, NARAROUTER_API_KEY_2, NARAROUTER_API_KEY_3,
                NARAROUTER_API_KEY_4
              </span>
              . Optional overrides:{' '}
              <span className="font-mono text-[#171717]">
                NARAROUTER_MODEL, NARAROUTER_VISION_MODEL, NARAROUTER_FAST_MODEL,
                NARAROUTER_REASONING_MODEL, NARAROUTER_FALLBACK_MODEL, NARAROUTER_RPM_LIMIT
              </span>
              .
            </p>
          </div>
        </section>
      )}

      {/* Last Success, Last Error & Recent History */}
      {status && (
        <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-3.5 space-y-1">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[#16A34A]">
                <Clock className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Last Successful Request</span>
              </div>
              {status.lastSuccess ? (
                <div className="text-xs text-[#171717] space-y-0.5 font-mono-tabular">
                  <p>{formatRelativeTime(status.lastSuccess.timestamp)}</p>
                  <p className="text-[#52525B] break-all">
                    {status.lastSuccess.apiKeyLabel ?? '—'} ·{' '}
                    {status.lastSuccess.model ?? 'unknown'}
                  </p>
                </div>
              ) : (
                <p className="text-xs text-[#737373]">No completed NaraRouter requests yet.</p>
              )}
            </div>

            <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-3.5 space-y-1">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-rose-700">
                <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Last API Error</span>
              </div>
              {status.lastError ? (
                <div className="text-xs text-[#171717] space-y-0.5">
                  <p className="font-mono font-semibold text-rose-700">
                    {status.lastError.code}
                    {status.lastError.status !== null ? ` (HTTP ${status.lastError.status})` : ''} ·{' '}
                    {formatRelativeTime(status.lastError.timestamp)}
                  </p>
                  <p className="text-[#52525B] break-words">{status.lastError.message}</p>
                </div>
              ) : (
                <p className="text-xs text-[#737373]">No provider errors recorded.</p>
              )}
            </div>
          </div>

          <div className="space-y-2">
            <h3 className="text-xs font-semibold text-[#171717]">
              Recent Provider Error History ({status.recentErrors.length})
            </h3>
            {status.recentErrors.length === 0 ? (
              <p className="text-xs text-[#737373] rounded-xl border border-dashed border-[#E5E7EB] p-3">
                No recent NaraRouter errors logged on this server instance.
              </p>
            ) : (
              <div className="max-h-56 overflow-y-auto rounded-xl border border-[#E5E7EB] divide-y divide-[#E5E7EB]">
                {status.recentErrors.map((err, idx) => (
                  <div key={`${err.timestamp}-${idx}`} className="p-3 text-xs space-y-0.5 bg-white">
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono-tabular">
                      <span className="font-semibold text-rose-700">
                        {err.code}
                        {err.status !== null ? ` · HTTP ${err.status}` : ''}
                        {err.apiKeyLabel ? ` · ${err.apiKeyLabel}` : ''}
                      </span>
                      <span className="text-[11px] text-[#737373]">
                        {formatRelativeTime(err.timestamp)}
                      </span>
                    </div>
                    <p className="text-[#52525B] break-words">{err.message}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
