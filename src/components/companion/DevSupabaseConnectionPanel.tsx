import { memo, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronUp, Loader2, RefreshCw, XCircle } from 'lucide-react';
import type { SupabaseConnectionTestResult } from '../../types/companion';
import { runDevSupabaseConnectionTest } from '../../services/supabase/supabaseClient';
import { useSyncDiagnostics } from '../../services/companion/syncDiagnostics';

/**
 * Development-only Supabase connection and realtime sync diagnostic panel.
 * Never renders when import.meta.env.DEV is false and never exposes keys or tokens.
 */
export const DevSupabaseConnectionPanel = memo(function DevSupabaseConnectionPanel() {
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<SupabaseConnectionTestResult | null>(null);
  const syncDiag = useSyncDiagnostics();

  if (!import.meta.env.DEV) {
    return null;
  }

  const handleRunTest = async () => {
    setRunning(true);
    try {
      const outcome = await runDevSupabaseConnectionTest();
      setResult(outcome);
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="rounded-2xl border border-[#CBD5E1] dark:border-[#3F3F46] bg-[#F8FAFC] dark:bg-[#141417] overflow-hidden">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next && !result && !running) {
            void handleRunTest();
          }
        }}
        className="w-full min-h-[44px] px-4 py-3 flex items-center justify-between text-xs font-semibold text-[#27272A] dark:text-[#E4E4E7] hover:text-[#09090B] dark:hover:text-[#FAFAFA] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#3730A3] dark:focus-visible:ring-[#A5B4FC]"
      >
        <span>Dev Diagnostics (Supabase Sync &amp; RLS)</span>
        {open ? (
          <ChevronUp className="w-4 h-4 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronDown className="w-4 h-4 shrink-0" aria-hidden="true" />
        )}
      </button>

      {open && (
        <div className="px-4 pb-4 pt-3 border-t border-[#CBD5E1] dark:border-[#3F3F46] bg-white dark:bg-[#09090B] space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[#27272A] dark:text-[#D4D4D8]">
              Live sync pipeline state, Realtime subscription health, and RLS readiness (no secrets exposed).
            </p>
            <button
              type="button"
              disabled={running}
              onClick={() => void handleRunTest()}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#CBD5E1] dark:border-[#3F3F46] bg-[#F8FAFC] dark:bg-[#18181B] hover:bg-[#E2E8F0] dark:hover:bg-[#27272A] disabled:opacity-50 text-xs font-semibold text-[#09090B] dark:text-[#FAFAFA]"
            >
              {running ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>{running ? 'Testing...' : 'Run Connection Test'}</span>
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 font-mono-tabular">
            <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#141417] border border-[#CBD5E1] dark:border-[#3F3F46] space-y-0.5 min-w-0">
              <p className="text-[11px] text-[#3F3F46] dark:text-[#D4D4D8]">1. Write Status</p>
              <p
                data-testid="diag-write-status"
                className={`font-medium truncate ${
                  syncDiag.writeState === 'succeeded'
                    ? 'text-[#065F46] dark:text-[#6EE7B7]'
                    : syncDiag.writeState === 'failed'
                      ? 'text-[#9F1239] dark:text-[#FDA4AF]'
                      : 'text-[#09090B] dark:text-[#FAFAFA]'
                }`}
                title={syncDiag.writeDetail}
              >
                {syncDiag.writeState === 'succeeded'
                  ? `Succeeded (${syncDiag.writeCount})`
                  : syncDiag.writeState === 'failed'
                    ? `Failed: ${syncDiag.writeDetail}`
                    : syncDiag.writeDetail}
              </p>
            </div>

            <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#141417] border border-[#CBD5E1] dark:border-[#3F3F46] space-y-0.5 min-w-0">
              <p className="text-[11px] text-[#3F3F46] dark:text-[#D4D4D8]">2. Subscription</p>
              <p
                data-testid="diag-subscription-status"
                className={`font-medium truncate ${
                  syncDiag.subscriptionState === 'established'
                    ? 'text-[#065F46] dark:text-[#6EE7B7]'
                    : syncDiag.subscriptionState === 'error'
                      ? 'text-[#9F1239] dark:text-[#FDA4AF]'
                      : 'text-[#09090B] dark:text-[#FAFAFA]'
                }`}
                title={syncDiag.subscriptionDetail}
              >
                {syncDiag.subscriptionState === 'established'
                  ? `Established (${syncDiag.subscriptionRole ?? 'sync'})`
                  : syncDiag.subscriptionDetail}
              </p>
            </div>

            <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#141417] border border-[#CBD5E1] dark:border-[#3F3F46] space-y-0.5 min-w-0">
              <p className="text-[11px] text-[#3F3F46] dark:text-[#D4D4D8]">3. Update Received</p>
              <p
                data-testid="diag-receive-status"
                className={`font-medium truncate ${
                  syncDiag.updateReceivedState === 'received'
                    ? 'text-[#065F46] dark:text-[#6EE7B7]'
                    : 'text-[#27272A] dark:text-[#D4D4D8]'
                }`}
              >
                {syncDiag.updateReceivedState === 'received'
                  ? `Received (${syncDiag.receivedCount} · ${syncDiag.lastReceivedSource ?? 'realtime'})`
                  : 'None yet'}
              </p>
            </div>

            <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#141417] border border-[#CBD5E1] dark:border-[#3F3F46] space-y-0.5 min-w-0">
              <p className="text-[11px] text-[#3F3F46] dark:text-[#D4D4D8]">4. UI Updated</p>
              <p
                data-testid="diag-ui-status"
                className={`font-medium truncate ${
                  syncDiag.uiUpdateState === 'updated'
                    ? 'text-[#065F46] dark:text-[#6EE7B7]'
                    : 'text-[#27272A] dark:text-[#D4D4D8]'
                }`}
              >
                {syncDiag.uiUpdateState === 'updated'
                  ? `Updated (${syncDiag.uiUpdateCount} · ${syncDiag.lastUiItemId?.slice(0, 8) ?? ''})`
                  : 'Waiting for item'}
              </p>
            </div>

            <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#141417] border border-[#CBD5E1] dark:border-[#3F3F46] space-y-0.5 sm:col-span-2 min-w-0">
              <p className="text-[11px] text-[#3F3F46] dark:text-[#D4D4D8]">5. Reconnection Status</p>
              <p
                data-testid="diag-reconnect-status"
                className={`font-medium truncate ${
                  syncDiag.reconnectionState === 'recovered' || syncDiag.reconnectionState === 'stable'
                    ? 'text-[#065F46] dark:text-[#6EE7B7]'
                    : syncDiag.reconnectionState === 'failed'
                      ? 'text-[#9F1239] dark:text-[#FDA4AF]'
                      : 'text-[#92400E] dark:text-[#FCD34D]'
                }`}
                title={syncDiag.reconnectionDetail}
              >
                {syncDiag.reconnectionState.toUpperCase()} · {syncDiag.reconnectionDetail}
              </p>
            </div>
          </div>

          {syncDiag.recentEvents.length > 0 && (
            <div className="rounded-lg border border-[#CBD5E1] dark:border-[#3F3F46] bg-[#F8FAFC] dark:bg-[#141417] p-2.5 space-y-1">
              <p className="text-[11px] font-semibold text-[#27272A] dark:text-[#D4D4D8]">
                Recent Sync Events
              </p>
              <ul className="space-y-0.5 font-mono-tabular text-[11px] max-h-28 overflow-y-auto">
                {syncDiag.recentEvents.slice(0, 6).map((evt, idx) => (
                  <li
                    key={`${evt.timestamp}-${idx}`}
                    className={
                      evt.status === 'error'
                        ? 'text-[#9F1239] dark:text-[#FDA4AF]'
                        : evt.status === 'warn'
                          ? 'text-[#92400E] dark:text-[#FCD34D]'
                          : evt.status === 'ok'
                            ? 'text-[#065F46] dark:text-[#6EE7B7]'
                            : 'text-[#27272A] dark:text-[#D4D4D8]'
                    }
                  >
                    [{new Date(evt.timestamp).toLocaleTimeString()}] {evt.message}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {result && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 font-mono-tabular pt-2 border-t border-[#CBD5E1] dark:border-[#3F3F46]">
              <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#141417] border border-[#CBD5E1] dark:border-[#3F3F46] space-y-0.5 min-w-0">
                <p className="text-[11px] text-[#3F3F46] dark:text-[#D4D4D8]">Client Config</p>
                <div className="flex items-center gap-1.5 font-medium text-[#09090B] dark:text-[#FAFAFA]">
                  {result.configOk ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-[#065F46] dark:text-[#6EE7B7] shrink-0" aria-hidden="true" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-[#9F1239] dark:text-[#FDA4AF] shrink-0" aria-hidden="true" />
                  )}
                  <span className="truncate">
                    {result.configOk
                      ? `OK (${result.configSource}) · ${result.urlHost ?? 'host'}`
                      : 'Misconfigured'}
                  </span>
                </div>
              </div>

              <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#141417] border border-[#CBD5E1] dark:border-[#3F3F46] space-y-0.5 min-w-0">
                <p className="text-[11px] text-[#3F3F46] dark:text-[#D4D4D8]">Auth Session</p>
                <div className="flex items-center gap-1.5 font-medium text-[#09090B] dark:text-[#FAFAFA]">
                  {result.authStatus === 'error' ? (
                    <XCircle className="w-3.5 h-3.5 text-[#9F1239] dark:text-[#FDA4AF] shrink-0" aria-hidden="true" />
                  ) : (
                    <CheckCircle2
                      className={`w-3.5 h-3.5 shrink-0 ${
                        result.authStatus === 'unauthenticated'
                          ? 'text-[#92400E] dark:text-[#FCD34D]'
                          : 'text-[#065F46] dark:text-[#6EE7B7]'
                      }`}
                      aria-hidden="true"
                    />
                  )}
                  <span className="truncate">{result.authDetail}</span>
                </div>
              </div>

              <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#141417] border border-[#CBD5E1] dark:border-[#3F3F46] space-y-0.5 min-w-0">
                <p className="text-[11px] text-[#3F3F46] dark:text-[#D4D4D8]">Schema &amp; RLS</p>
                <div className="flex items-center gap-1.5 font-medium text-[#09090B] dark:text-[#FAFAFA]">
                  {result.schemaStatus === 'ready' ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-[#065F46] dark:text-[#6EE7B7] shrink-0" aria-hidden="true" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-[#9F1239] dark:text-[#FDA4AF] shrink-0" aria-hidden="true" />
                  )}
                  <span className="truncate" title={result.schemaDetail}>
                    {result.schemaDetail}
                  </span>
                </div>
              </div>

              <div className="p-2.5 rounded-lg bg-[#F8FAFC] dark:bg-[#141417] border border-[#CBD5E1] dark:border-[#3F3F46] space-y-0.5 min-w-0">
                <p className="text-[11px] text-[#3F3F46] dark:text-[#D4D4D8]">Realtime Client</p>
                <div className="flex items-center gap-1.5 font-medium text-[#09090B] dark:text-[#FAFAFA]">
                  {result.realtimeStatus === 'ready' ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-[#065F46] dark:text-[#6EE7B7] shrink-0" aria-hidden="true" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-[#9F1239] dark:text-[#FDA4AF] shrink-0" aria-hidden="true" />
                  )}
                  <span>{result.realtimeStatus === 'ready' ? 'Initialized' : 'Unavailable'}</span>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
