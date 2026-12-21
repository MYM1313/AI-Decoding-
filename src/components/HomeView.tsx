import { useState } from 'react';
import {
  AlertCircle,
  Camera,
  Check,
  ChevronRight,
  Clock,
  Copy,
  KeyRound,
  Loader2,
  Monitor,
  RefreshCw,
  ShieldCheck,
  ShieldOff,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { PracticeResultRecord } from '../types/study';
import type { PairedDeviceRecord, StudySessionRecord } from '../types/companion';
import { SupabaseAuthPanel } from './companion/SupabaseAuthPanel';
import { DevSupabaseConnectionPanel } from './companion/DevSupabaseConnectionPanel';

type HostPairingVisualState =
  | 'loading'
  | 'pairing'
  | 'reconnecting'
  | 'waiting'
  | 'connected'
  | 'disconnected'
  | 'revoked'
  | 'expired';

interface HomeViewProps {
  recentItems: PracticeResultRecord[];
  activeStudySession: StudySessionRecord | null;
  pairedDevices: PairedDeviceRecord[];
  hostSessionLoading: boolean;
  hostSessionOutcome: 'none' | 'revoked' | 'expired';
  isOnline: boolean;
  hostRealtimeConnected: boolean;
  hostRealtimeStatus?: 'connecting' | 'connected' | 'error' | 'closed';
  companionSessionBusy: boolean;
  companionSessionError: string | null;
  companionNeedsAuth: boolean;
  onStartStudySession: () => Promise<void>;
  onRevokeStudySession: () => Promise<void>;
  onRevokePairedDevice: (deviceId: string) => Promise<void>;
  onRetryCompanionSession: () => void;
  onRefreshSession: () => Promise<void>;
  onStartScanning: () => void;
  onSelectHistoryItem: (item: PracticeResultRecord) => void;
  onViewAllHistory: () => void;
  onOpenCompanion?: () => void;
}

function HostPairingStatusBadge({ state }: { state: HostPairingVisualState }) {
  if (state === 'loading' || state === 'pairing' || state === 'reconnecting') {
    return (
      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#6D5DFB]/10 border border-[#6D5DFB]/25 text-xs font-medium text-[#6D5DFB]">
        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
        <span>
          {state === 'loading'
            ? 'Checking session...'
            : state === 'reconnecting'
              ? 'Reconnecting...'
              : 'Generating code...'}
        </span>
      </span>
    );
  }

  if (state === 'connected') {
    return (
      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#16A34A]/10 border border-[#16A34A]/25 text-xs font-medium text-[#16A34A]">
        <Wifi className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>Connected</span>
      </span>
    );
  }

  if (state === 'waiting') {
    return (
      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#6D5DFB]/10 border border-[#6D5DFB]/25 text-xs font-medium text-[#6D5DFB]">
        <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>Waiting for Companion</span>
      </span>
    );
  }

  if (state === 'revoked') {
    return (
      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-rose-50 border border-rose-200 text-xs font-medium text-rose-700">
        <ShieldOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>Revoked</span>
      </span>
    );
  }

  if (state === 'expired') {
    return (
      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-amber-50 border border-amber-200 text-xs font-medium text-amber-800">
        <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        <span>Expired</span>
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#F7F8FA] border border-[#E5E7EB] text-xs font-medium text-[#52525B]">
      <WifiOff className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
      <span>Disconnected</span>
    </span>
  );
}

export function HomeView({
  recentItems,
  activeStudySession,
  pairedDevices,
  hostSessionLoading,
  hostSessionOutcome,
  isOnline,
  hostRealtimeConnected,
  hostRealtimeStatus,
  companionSessionBusy,
  companionSessionError,
  companionNeedsAuth,
  onStartStudySession,
  onRevokeStudySession,
  onRevokePairedDevice,
  onRetryCompanionSession,
  onRefreshSession,
  onStartScanning,
  onSelectHistoryItem,
  onViewAllHistory,
  onOpenCompanion,
}: HomeViewProps) {
  const [copiedCode, setCopiedCode] = useState(false);

  const handleCopyCode = (code: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(code).then(() => {
        setCopiedCode(true);
        setTimeout(() => setCopiedCode(false), 2000);
      });
    }
  };

  const isExpired = Boolean(activeStudySession && activeStudySession.status === 'expired');

  const visualState: HostPairingVisualState = (() => {
    if (companionSessionBusy) return 'pairing';
    if (hostSessionLoading && !activeStudySession) return 'loading';
    if (!isOnline) return 'disconnected';
    if (!activeStudySession) {
      if (hostSessionOutcome === 'revoked') return 'revoked';
      if (hostSessionOutcome === 'expired') return 'expired';
      return 'disconnected';
    }
    if (isExpired) return 'expired';
    if (pairedDevices.length > 0 && hostRealtimeConnected) return 'connected';
    if (pairedDevices.length > 0 && !hostRealtimeConnected) {
      return hostRealtimeStatus === 'connecting' || hostRealtimeStatus === 'error'
        ? 'reconnecting'
        : 'disconnected';
    }
    return 'waiting';
  })();

  return (
    <div className="space-y-8">
      {/* Minimalist Hero with Prominent Scanner CTA & Persistent Companion Pairing */}
      <section className="rounded-2xl border border-[#E5E7EB] bg-[#F7F8FA] px-6 py-10 sm:px-10 sm:py-12 text-center space-y-6">
        <div className="max-w-lg mx-auto space-y-2.5">
          <h1 className="text-2xl sm:text-4xl font-semibold tracking-tight text-[#171717] [text-wrap:balance]">
            Continuous AI Practice Scanner
          </h1>
          <p className="text-sm sm:text-base text-[#52525B] leading-relaxed">
            Point your camera at objective practice questions. Each steady question is captured automatically and updated as soon as you move to the next one.
          </p>
        </div>

        <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
          <button
            type="button"
            onClick={onStartScanning}
            className="min-h-[54px] w-full sm:w-auto sm:min-w-[220px] inline-flex items-center justify-center gap-2.5 px-7 py-3.5 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] text-white text-sm sm:text-base font-semibold tracking-wide transition-colors whitespace-nowrap"
          >
            <Camera className="w-5 h-5" aria-hidden="true" />
            START SCANNING
          </button>
          <a
            href="/companion"
            onClick={(e) => {
              e.preventDefault();
              onOpenCompanion?.();
            }}
            className="min-h-[54px] w-full sm:w-auto sm:min-w-[220px] inline-flex items-center justify-center gap-2 px-4 sm:px-6 py-3.5 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-[#171717] text-sm font-medium transition-colors text-center"
          >
            <Monitor className="w-4 h-4 text-[#6D5DFB] shrink-0" aria-hidden="true" />
            <span>
              Open Companion Receiver<span className="hidden sm:inline"> (/companion)</span>
            </span>
          </a>
        </div>
        <p className="text-xs text-[#737373] max-w-sm mx-auto">
          No manual capture needed. The camera stays live and only picks a frame when a new question appears.
        </p>

        {/* Persistent Device-Pairing Card on Home Page */}
        <div className="max-w-xl mx-auto pt-6 border-t border-[#E5E7EB] text-left">
          <div className="rounded-2xl border border-[#E5E7EB] bg-white p-5 sm:p-6 shadow-xs space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-sm font-semibold text-[#171717]">
                    Companion Device Pairing
                  </h2>
                  <HostPairingStatusBadge state={visualState} />
                </div>
                <p className="text-xs text-[#52525B]">
                  Generate a secure pairing code to connect a second screen and sync authorized practice items in real time.
                </p>
              </div>

              {(!activeStudySession || isExpired) ? (
                <button
                  type="button"
                  disabled={companionSessionBusy || hostSessionLoading || !isOnline}
                  onClick={() => void onStartStudySession()}
                  className="min-h-[42px] inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] disabled:opacity-50 text-white text-xs font-semibold tracking-wide transition-colors shrink-0"
                >
                  {companionSessionBusy ? (
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <KeyRound className="w-4 h-4" aria-hidden="true" />
                  )}
                  <span>Generate Pairing Code</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={companionSessionBusy || !isOnline}
                  onClick={() => void onRevokeStudySession()}
                  className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 disabled:opacity-50 text-xs font-medium text-rose-700 transition-colors shrink-0"
                >
                  {companionSessionBusy ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <ShieldOff className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>Revoke Pairing</span>
                </button>
              )}
            </div>

            {!isOnline && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 flex items-center justify-between gap-3">
                <span>
                  Internet connection temporarily lost. Your pairing session is preserved and will reconnect automatically when back online.
                </span>
              </div>
            )}

            {companionSessionError && (
              <div
                role="alert"
                className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700 leading-relaxed"
              >
                {companionSessionError}
              </div>
            )}

            {companionNeedsAuth && (
              <SupabaseAuthPanel onAuthenticated={onRetryCompanionSession} />
            )}

            {activeStudySession && !isExpired && (
              <div className="space-y-4 pt-1">
                <div className="rounded-xl border border-[#16A34A]/30 bg-[#16A34A]/5 p-4 flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-1">
                    <p className="text-[11px] font-medium text-[#16A34A]">
                      Active Pairing Code (Multi-Device Ready)
                    </p>
                    <p
                      data-testid="active-pairing-code"
                      className="text-xl sm:text-2xl font-mono font-bold tracking-widest text-[#171717]"
                    >
                      {activeStudySession.pairingCode}
                    </p>
                    <p className="text-[11px] text-[#52525B]">
                      Authorized study session ·{' '}
                      {isOnline
                        ? hostRealtimeConnected
                          ? 'Realtime sync active'
                          : 'Reconnecting Realtime...'
                        : 'Offline (session saved)'}
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleCopyCode(activeStudySession.pairingCode)}
                      className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-xs font-medium text-[#171717]"
                    >
                      {copiedCode ? (
                        <>
                          <Check className="w-4 h-4 text-[#16A34A]" aria-hidden="true" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-4 h-4" aria-hidden="true" />
                          <span>Copy Code</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={!isOnline}
                      onClick={() => void onRefreshSession()}
                      aria-label="Refresh pairing status"
                      className="min-h-[40px] inline-flex items-center justify-center px-2.5 py-2 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] disabled:opacity-50 text-xs text-[#52525B]"
                    >
                      <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs font-medium text-[#52525B]">
                    <span>Paired Devices</span>
                    <span className="tabular-nums">
                      {pairedDevices.length > 0
                        ? `${pairedDevices.length} connected`
                        : 'Waiting for Companion'}
                    </span>
                  </div>

                  {pairedDevices.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-[#E5E7EB] bg-[#F7F8FA] p-3.5 text-center space-y-1">
                      <p className="text-xs font-medium text-[#171717]">
                        Waiting for Companion
                      </p>
                      <p className="text-[11px] text-[#52525B]">
                        Open{' '}
                        <span className="font-mono text-[#6D5DFB]">/companion</span> on your second
                        screen and enter{' '}
                        <span className="font-mono font-semibold text-[#171717]">
                          {activeStudySession.pairingCode}
                        </span>
                        .
                      </p>
                    </div>
                  ) : (
                    <ul className="divide-y divide-[#E5E7EB] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA]">
                      {pairedDevices.map((dev) => (
                        <li
                          key={dev.id}
                          className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <ShieldCheck
                              className="w-4 h-4 text-[#16A34A] shrink-0"
                              aria-hidden="true"
                            />
                            <div className="min-w-0">
                              <p className="font-medium text-[#171717] truncate">
                                {dev.deviceName}
                              </p>
                              <p className="text-[11px] text-[#737373] font-mono-tabular">
                                Paired at{' '}
                                {new Date(dev.pairedAt).toLocaleTimeString([], {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                              </p>
                            </div>
                          </div>
                          <button
                            type="button"
                            disabled={!isOnline}
                            onClick={() => void onRevokePairedDevice(dev.id)}
                            className="px-2.5 py-1 rounded-lg border border-rose-200 bg-white hover:bg-rose-50 disabled:opacity-50 text-[11px] font-medium text-rose-700 shrink-0"
                          >
                            Revoke
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}

            {!activeStudySession && hostSessionOutcome === 'revoked' && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-xs text-rose-700 flex flex-wrap items-center justify-between gap-3">
                <span>
                  Pairing session revoked. Previously paired devices can no longer connect until you generate a new code.
                </span>
              </div>
            )}

            {(isExpired || (!activeStudySession && hostSessionOutcome === 'expired')) && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-800 flex flex-wrap items-center justify-between gap-3">
                <span>
                  This pairing session has expired. Generate a new code to pair your companion device.
                </span>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Recent History Summary */}
      {recentItems.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-[#171717]">Recent Practice History</h2>
            <button
              type="button"
              onClick={onViewAllHistory}
              className="text-xs font-medium text-[#6D5DFB] hover:underline min-h-[36px] px-2"
            >
              View All
            </button>
          </div>

          <div className="rounded-2xl border border-[#E5E7EB] bg-white divide-y divide-[#E5E7EB]">
            {recentItems.slice(0, 3).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectHistoryItem(item)}
                className="w-full flex items-center justify-between gap-3 p-4 text-left hover:bg-[#F7F8FA] transition-colors first:rounded-t-2xl last:rounded-b-2xl"
              >
                <div className="min-w-0 space-y-1">
                  <p className="text-sm font-medium text-[#171717] truncate">{item.question}</p>
                  <div className="flex items-center gap-1.5 text-xs text-[#52525B] tabular-nums">
                    <span className="font-medium text-[#16A34A]">
                      {item.correctOption !== 'N/A' ? `Option ${item.correctOption}` : 'Answer'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="truncate max-w-[200px] sm:max-w-md">{item.answer}</span>
                    <span aria-hidden="true">·</span>
                    <span>{Math.round(item.confidence * 100)}%</span>
                  </div>
                </div>
                <ChevronRight className="w-4 h-4 text-[#737373] shrink-0" aria-hidden="true" />
              </button>
            ))}
          </div>
        </section>
      )}

      <DevSupabaseConnectionPanel />
    </div>
  );
}
