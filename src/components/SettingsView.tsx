import { useState } from 'react';
import { Check, Copy, Loader2, ShieldCheck, ShieldOff, Trash2 } from 'lucide-react';
import type { AnalysisMode, ScannerSettings, UsageStats } from '../types/study';
import type { PairedDeviceRecord, StudySessionRecord } from '../types/companion';
import { DEFAULT_SCAN_REGION } from '../services/vision/scanGeometry';
import { DevSupabaseConnectionPanel } from './companion/DevSupabaseConnectionPanel';
import { SupabaseAuthPanel } from './companion/SupabaseAuthPanel';
import { AudioDiagnosticTestPanel } from './AudioDiagnosticTestPanel';
import { ErrorDiagnosticsPanel } from './ErrorDiagnosticsPanel';
import { NaraRouterDashboard } from './NaraRouterDashboard';

interface SettingsViewProps {
  settings: ScannerSettings;
  usageStats: UsageStats;
  historyCount: number;
  activeStudySession: StudySessionRecord | null;
  pairedDevices: PairedDeviceRecord[];
  companionSessionBusy: boolean;
  companionSessionError: string | null;
  companionNeedsAuth: boolean;
  liveSessionSyncEnabled: boolean;
  onToggleLiveSessionSync: (enabled: boolean) => void;
  onStartStudySession: () => Promise<void>;
  onRevokeStudySession: () => Promise<void>;
  onRevokePairedDevice: (deviceId: string) => Promise<void>;
  onRetryCompanionSession: () => void;
  onUpdateSettings: (next: ScannerSettings) => void;
  onResetUsageCounter: () => void;
  onClearHistory: () => void;
  onClearCache: () => void;
}

export function SettingsView({
  settings,
  usageStats,
  historyCount,
  activeStudySession,
  pairedDevices,
  companionSessionBusy,
  companionSessionError,
  companionNeedsAuth,
  liveSessionSyncEnabled,
  onToggleLiveSessionSync,
  onStartStudySession,
  onRevokeStudySession,
  onRevokePairedDevice,
  onRetryCompanionSession,
  onUpdateSettings,
  onResetUsageCounter,
  onClearHistory,
  onClearCache,
}: SettingsViewProps) {
  const [copiedCode, setCopiedCode] = useState(false);
  const [activeTab, setActiveTab] = useState<'scanner' | 'api'>('scanner');

  const handleCopyCode = (code: string) => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(code).then(() => {
        setCopiedCode(true);
        setTimeout(() => setCopiedCode(false), 2000);
      });
    }
  };
  const updateField = <K extends keyof ScannerSettings>(key: K, value: ScannerSettings[K]) => {
    onUpdateSettings({ ...settings, [key]: value });
  };

  return (
    <div className={`space-y-6 ${activeTab === 'api' ? 'max-w-5xl' : 'max-w-2xl'}`}>
      <div className="space-y-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-semibold text-[#171717]">Settings</h1>
          <p className="text-sm text-[#52525B] mt-0.5">
            Configure OCR confidence thresholds, NaraRouter AI gateway settings, scan box defaults, and local storage.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Settings sections"
          className="inline-flex rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-1 gap-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'scanner'}
            onClick={() => setActiveTab('scanner')}
            className={`min-h-[38px] px-4 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
              activeTab === 'scanner'
                ? 'bg-white text-[#171717] shadow-xs border border-[#E5E7EB]'
                : 'text-[#52525B] hover:text-[#171717] border border-transparent'
            }`}
          >
            Scanner Settings
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'api'}
            onClick={() => setActiveTab('api')}
            className={`min-h-[38px] px-4 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap ${
              activeTab === 'api'
                ? 'bg-white text-[#171717] shadow-xs border border-[#E5E7EB]'
                : 'text-[#52525B] hover:text-[#171717] border border-transparent'
            }`}
          >
            NaraRouter API
          </button>
        </div>
      </div>

      {activeTab === 'api' ? (
        <NaraRouterDashboard />
      ) : (
        <>
      {/* NaraRouter AI Token Efficiency & Usage Caps */}
      <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-[#171717]">Session AI Usage</h2>
            <p className="text-xs text-[#52525B] mt-0.5 tabular-nums">
              {usageStats.sessionRequests} / {settings.maxRequestsPerSession} AI requests used ·{' '}
              {usageStats.totalCachedHits} cached matches served at 0 tokens
            </p>
          </div>
          <button
            type="button"
            onClick={onResetUsageCounter}
            className="min-h-[40px] px-3.5 py-2 rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] hover:bg-[#EFEFF2] text-xs font-medium text-[#171717] transition-colors whitespace-nowrap"
          >
            Reset Session Counter
          </button>
        </div>

        <hr className="border-[#E5E7EB]" />

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-6">
          <div className="min-w-0 flex-1">
            <label htmlFor="analysis-mode-select" className="text-sm font-medium text-[#171717]">
              AI Request Mode
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Smart Hybrid removes repeating watermarks locally, sends scrubbed text first, and only sends a spotless tight crop when OCR is incomplete.
            </p>
          </div>
          <select
            id="analysis-mode-select"
            value={settings.analysisMode ?? 'smart-hybrid'}
            onChange={(e) => updateField('analysisMode', e.target.value as AnalysisMode)}
            className="w-full sm:w-64 shrink-0 min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value="smart-hybrid">Smart Hybrid (Recommended)</option>
            <option value="text-only">Text Only (Lowest tokens)</option>
            <option value="vision-fallback">Cropped Vision Always</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-sm">
            <label htmlFor="max-tokens-select" className="text-sm font-medium text-[#171717]">
              Output Token Budget
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Caps standard AI response length; easy questions automatically use a fast compact tier while difficult math gets extra verification budget.
            </p>
          </div>
          <select
            id="max-tokens-select"
            value={settings.maxOutputTokens ?? 420}
            onChange={(e) => updateField('maxOutputTokens', Number(e.target.value))}
            className="min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={280}>280 tokens (Ultra concise)</option>
            <option value={420}>420 tokens (Balanced)</option>
            <option value={600}>600 tokens (Detailed)</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-sm">
            <label htmlFor="session-limit-select" className="text-sm font-medium text-[#171717]">
              Max AI Requests Per Session
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Caps NaraRouter AI API usage per session (global server limit is strictly 30 RPM).
            </p>
          </div>
          <select
            id="session-limit-select"
            value={settings.maxRequestsPerSession}
            onChange={(e) => updateField('maxRequestsPerSession', Number(e.target.value))}
            className="min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={50}>50 requests</option>
            <option value={200}>200 requests</option>
            <option value={99999}>Unlimited (Default)</option>
          </select>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-sm">
            <label htmlFor="cooldown-select" className="text-sm font-medium text-[#171717]">
              AI Request Cooldown
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Minimum delay between consecutive auto-captured questions.
            </p>
          </div>
          <select
            id="cooldown-select"
            value={settings.cooldownMs}
            onChange={(e) => updateField('cooldownMs', Number(e.target.value))}
            className="min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={50}>50 ms (Instant)</option>
            <option value={100}>100 ms (Ultra Fast)</option>
            <option value={200}>200 ms (Very Fast)</option>
            <option value={350}>350 ms (Lightning Fast)</option>
            <option value={800}>800 ms (Fast)</option>
            <option value={1500}>1.5 seconds</option>
            <option value={3000}>3 seconds (Default)</option>
          </select>
        </div>
      </section>

      {/* Authorized Companion Study Session & Supabase Realtime */}
      <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-[#171717]">
              Authorized Companion Study Session
            </h2>
            <p className="text-xs text-[#52525B] mt-0.5">
              Start an authorized Supabase session to pair a second screen at{' '}
              <span className="font-mono font-medium text-[#6D5DFB]">/companion</span>. Sessions
              expire automatically and never relay answers unattended.
            </p>
          </div>
          {activeStudySession ? (
            <button
              type="button"
              disabled={companionSessionBusy}
              onClick={() => void onRevokeStudySession()}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 disabled:opacity-50 text-xs font-medium text-rose-700 transition-colors"
            >
              {companionSessionBusy ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <ShieldOff className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>End &amp; Revoke Session</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={companionSessionBusy}
              onClick={() => void onStartStudySession()}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] disabled:opacity-50 text-white text-xs font-semibold transition-colors"
            >
              {companionSessionBusy ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>Start Authorized Session</span>
            </button>
          )}
        </div>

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

        {activeStudySession && (
          <div className="space-y-4 pt-1">
            <div className="rounded-xl border border-[#16A34A]/30 bg-[#16A34A]/5 p-4 flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <p className="text-[11px] font-medium text-[#16A34A]">
                  Active Authorized Pairing Code (Multi-Device Ready)
                </p>
                <p className="text-lg font-mono font-bold tracking-wider text-[#171717]">
                  {activeStudySession.pairingCode}
                </p>
                <p className="text-[11px] text-[#52525B]">
                  Active session · Multiple companion devices can join with this code
                </p>
              </div>
              <button
                type="button"
                onClick={() => handleCopyCode(activeStudySession.pairingCode)}
                className="min-h-[38px] inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-xs font-medium text-[#171717]"
              >
                {copiedCode ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-[#16A34A]" aria-hidden="true" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Copy Code</span>
                  </>
                )}
              </button>
            </div>

            <div className="flex items-center justify-between gap-4">
              <div>
                <label htmlFor="live-session-sync-toggle" className="text-sm font-medium text-[#171717]">
                  Foreground-Only Auto Sync (Active Tab Only)
                </label>
                <p className="text-xs text-[#52525B] mt-0.5">
                  Off by default—use &ldquo;Send to Companion&rdquo; per question, or enable to sync while this scanner tab stays visible in the foreground.
                </p>
              </div>
              <input
                id="live-session-sync-toggle"
                type="checkbox"
                checked={liveSessionSyncEnabled}
                onChange={(e) => onToggleLiveSessionSync(e.target.checked)}
                className="w-5 h-5 accent-[#6D5DFB] rounded"
              />
            </div>

            <div className="space-y-2">
              <p className="text-xs font-medium text-[#52525B]">
                Paired Companion Devices ({pairedDevices.length})
              </p>
              {pairedDevices.length === 0 ? (
                <p className="text-xs text-[#737373] rounded-xl border border-dashed border-[#E5E7EB] p-3">
                  No companion screens paired yet. Open /companion on your second screen and enter the code above.
                </p>
              ) : (
                <ul className="divide-y divide-[#E5E7EB] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA]">
                  {pairedDevices.map((dev) => (
                    <li key={dev.id} className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs">
                      <div className="min-w-0">
                        <p className="font-medium text-[#171717] truncate">{dev.deviceName}</p>
                        <p className="text-[11px] text-[#737373] font-mono-tabular">
                          Paired {new Date(dev.pairedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void onRevokePairedDevice(dev.id)}
                        className="px-2.5 py-1 rounded-lg border border-rose-200 bg-white hover:bg-rose-50 text-[11px] font-medium text-rose-700"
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

        <DevSupabaseConnectionPanel />
      </section>

      {/* Local OCR & Scene Detection */}
      <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-sm">
            <label htmlFor="min-ocr-select" className="text-sm font-medium text-[#171717]">
              Minimum Local OCR Confidence
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Below this score (default 30%), Smart Hybrid sends the cropped question image directly to Vision AI instead of OCR text alone.
            </p>
          </div>
          <select
            id="min-ocr-select"
            value={Math.max(0.1, Math.min(0.8, Math.round((settings.minOcrConfidence ?? 0.3) * 10) / 10))}
            onChange={(e) => updateField('minOcrConfidence', Number(e.target.value))}
            className="min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={0.1}>10% (Ultra Permissive)</option>
            <option value={0.2}>20% (Low)</option>
            <option value={0.3}>30% (Default — Crop Vision below 30%)</option>
            <option value={0.4}>40% (Moderate)</option>
            <option value={0.5}>50% (Standard)</option>
            <option value={0.6}>60% (Balanced)</option>
            <option value={0.7}>70% (Strict)</option>
            <option value={0.8}>80% (Very Strict)</option>
          </select>
        </div>

        <hr className="border-[#E5E7EB]" />

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-sm">
            <label htmlFor="sampling-interval-select" className="text-sm font-medium text-[#171717]">
              Scene Watch Cadence
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              How frequently the active scan box checks locally for movement to a new question.
            </p>
          </div>
          <select
            id="sampling-interval-select"
            value={settings.samplingIntervalMs}
            onChange={(e) => updateField('samplingIntervalMs', Number(e.target.value))}
            className="min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={100}>100 ms (Instant Watch)</option>
            <option value={140}>140 ms (Lightning Fast)</option>
            <option value={220}>220 ms (Fast)</option>
            <option value={320}>320 ms (Default)</option>
          </select>
        </div>

        <hr className="border-[#E5E7EB]" />

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-sm">
            <label htmlFor="change-sensitivity-select" className="text-sm font-medium text-[#171717]">
              Question Change Sensitivity
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Controls how much visual change inside the scan box triggers a new scan.
            </p>
          </div>
          <select
            id="change-sensitivity-select"
            value={settings.changeSensitivity ?? 0.03}
            onChange={(e) => updateField('changeSensitivity', Number(e.target.value))}
            className="min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={0.03}>Most Sensitive (Instant scan on question change)</option>
            <option value={0.045}>Sensitive (Small screen text change)</option>
            <option value={0.065}>Balanced</option>
            <option value={0.1}>Strict (Major page turn)</option>
          </select>
        </div>

        <hr className="border-[#E5E7EB]" />

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-sm">
            <label htmlFor="frame-size-select" className="text-sm font-medium text-[#171717]">
              Cropped Frame Resolution
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Higher resolution preserves tiny subscripts and small text; lower resolution uses fewer tokens.
            </p>
          </div>
          <select
            id="frame-size-select"
            value={settings.imageMaxDimension}
            onChange={(e) => updateField('imageMaxDimension', Number(e.target.value))}
            className="min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717]"
          >
            <option value={800}>800 px (Fastest)</option>
            <option value={1024}>1024 px (Balanced)</option>
            <option value={1280}>1280 px (Default — Small print &amp; math)</option>
          </select>
        </div>
      </section>

      {/* IndexedDB & Privacy */}
      <section className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-4">
        <div className="flex items-center justify-between gap-4">
          <div>
            <label htmlFor="retain-image-toggle" className="text-sm font-medium text-[#171717]">
              Save Cropped Snapshots with History
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Off by default. Live video is never recorded; enable only to keep cropped question thumbnails locally.
            </p>
          </div>
          <input
            id="retain-image-toggle"
            type="checkbox"
            checked={settings.retainImagesOnRequest}
            onChange={(e) => updateField('retainImagesOnRequest', e.target.checked)}
            className="w-5 h-5 accent-[#6D5DFB] rounded"
          />
        </div>

        <hr className="border-[#E5E7EB]" />

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-6">
          <div className="min-w-0 flex-1">
            <label htmlFor="privacy-blocklist-input" className="text-sm font-medium text-[#171717]">
              Hide Sensitive Words / Codes (Optional)
            </label>
            <p className="text-xs text-[#52525B] mt-0.5">
              Comma-separated names, roll numbers, or IDs stripped locally before any text leaves this device. Stored only on this device.
            </p>
          </div>
          <input
            id="privacy-blocklist-input"
            type="text"
            value={settings.privacyBlocklist ?? ''}
            onChange={(e) => updateField('privacyBlocklist', e.target.value)}
            placeholder="e.g. name, 4521624632"
            autoComplete="off"
            spellCheck={false}
            className="w-full sm:w-64 shrink-0 min-h-[44px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-sm text-[#171717] placeholder:text-[#9CA3AF]"
          />
        </div>

        <hr className="border-[#E5E7EB]" />

        <div className="flex flex-wrap gap-2.5">
          <button
            type="button"
            onClick={() => updateField('scanRegion', DEFAULT_SCAN_REGION)}
            className="min-h-[42px] px-3.5 py-2 rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] hover:bg-[#EFEFF2] text-xs font-medium text-[#171717] transition-colors whitespace-nowrap"
          >
            Reset Scan Box
          </button>
          <button
            type="button"
            onClick={onClearCache}
            className="min-h-[42px] px-3.5 py-2 rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] hover:bg-[#EFEFF2] text-xs font-medium text-[#171717] transition-colors whitespace-nowrap"
          >
            Clear Deduplication Cache
          </button>
          <button
            type="button"
            onClick={onClearHistory}
            disabled={historyCount === 0}
            className="min-h-[42px] inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border border-rose-200 bg-white hover:bg-rose-50 disabled:opacity-45 text-xs font-medium text-rose-600 transition-colors whitespace-nowrap"
          >
            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            Clear IndexedDB History ({historyCount})
          </button>
        </div>
      </section>

      {/* Honest Browser & Hardware Constraints */}
      <section className="rounded-2xl border border-[#E5E7EB] bg-[#F7F8FA] p-5 space-y-2">
        <h2 className="text-sm font-semibold text-[#171717]">
          Browser &amp; Long-Session Constraints
        </h2>
        <p className="text-xs text-[#52525B] leading-relaxed">
          Web browsers and mobile operating systems automatically suspend background tabs, pause camera streams when the screen locks, revoke hardware access if permissions change, and throttle frame rates during thermal or low-battery states. Keep this tab active in the foreground while scanning; if interrupted or offline, use Resume Camera once back in view.
        </p>
      </section>

      {/* Standalone Audio Playback Test Panel */}
      <AudioDiagnosticTestPanel />

      {/* Detailed Error Diagnostics Panel */}
      <ErrorDiagnosticsPanel />
        </>
      )}
    </div>
  );
}
