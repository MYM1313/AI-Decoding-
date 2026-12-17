import { useState } from 'react';
import { AlertCircle, ChevronDown, ChevronUp, ShieldAlert, Wrench, RefreshCw, CheckCircle2 } from 'lucide-react';

export interface ErrorCategoryInfo {
  category: string;
  errorName: string;
  whatWentWrong: string;
  componentCaused: string;
  isTemporary: boolean;
  recoveryAction: string;
  suggestedSolution: string;
}

export const ERROR_CATEGORIES: ErrorCategoryInfo[] = [
  {
    category: 'API authentication',
    errorName: 'API key invalid or missing',
    whatWentWrong: 'The NVIDIA API key is missing, invalid, or expired, causing upstream requests to be rejected with 401 Unauthorized.',
    componentCaused: 'nvidiaService.ts / practiceClient.ts',
    isTemporary: false,
    recoveryAction: 'Halting automatic requests to prevent quota lockout and prompting for valid credentials.',
    suggestedSolution: 'Provide a valid NVIDIA API key in environment variables or configuration.',
  },
  {
    category: 'API quota',
    errorName: 'Provider usage limit reached',
    whatWentWrong: 'Upstream rate limit (HTTP 429) or session request quota cap was reached.',
    componentCaused: 'nvidiaService.ts rate limiter & usage tracker',
    isTemporary: true,
    recoveryAction: 'Respecting Retry-After header, pausing background capture, and serving cached results.',
    suggestedSolution: 'Wait for the cooldown duration or increase session limits in settings.',
  },
  {
    category: 'API timeout',
    errorName: 'Provider did not respond in time',
    whatWentWrong: 'Upstream NVIDIA API request exceeded the maximum timeout threshold (e.g. 15 seconds).',
    componentCaused: 'HTTP fetch timeout / AbortController',
    isTemporary: true,
    recoveryAction: 'Aborting stalled request, applying exponential backoff, and preserving local state.',
    suggestedSolution: 'Check network stability or retry the analysis.',
  },
  {
    category: 'API connection',
    errorName: 'Unable to connect to provider',
    whatWentWrong: 'DNS resolution failure or TCP connection drop while attempting to reach NVIDIA API endpoints.',
    componentCaused: 'Network proxy route (/api/practice)',
    isTemporary: true,
    recoveryAction: 'Monitoring network connectivity and scheduling bounded retries with jitter.',
    suggestedSolution: 'Verify internet connection and retry.',
  },
  {
    category: 'Invalid response',
    errorName: 'Provider returned unexpected data',
    whatWentWrong: 'Upstream API returned malformed JSON, empty response, or unexpected payload structure.',
    componentCaused: 'Response JSON parser / schema validator',
    isTemporary: true,
    recoveryAction: 'Sanitizing response, rejecting malformed data, and falling back to local OCR/cache.',
    suggestedSolution: 'Retry the scan or use manual Review / Edit.',
  },
  {
    category: 'Supabase connection',
    errorName: 'Database connection failed',
    whatWentWrong: 'Unable to establish client connection or realtime synchronization channel with Supabase.',
    componentCaused: 'supabaseClient.ts / realtimeCompanionService.ts',
    isTemporary: true,
    recoveryAction: 'Retrying connection with exponential backoff and queuing offline sync actions.',
    suggestedSolution: 'Check Supabase URL, Anon key, and network status.',
  },
  {
    category: 'Database write',
    errorName: 'Unable to save practice result',
    whatWentWrong: 'Failed to write scan result, history item, or sync payload to Supabase database tables.',
    componentCaused: 'studySyncRepository.ts / indexedDbAdapter.ts',
    isTemporary: true,
    recoveryAction: 'Caching records locally in IndexedDB for retry upon reconnection.',
    suggestedSolution: 'Check database RLS policies and table permissions.',
  },
  {
    category: 'Synchronization',
    errorName: 'Companion device did not receive an update',
    whatWentWrong: 'Realtime broadcast or companion payload delivery timed out or failed to reach paired screens.',
    componentCaused: 'realtimeCompanionService.ts / syncSequencer.ts',
    isTemporary: true,
    recoveryAction: 'Re-queuing update and synchronizing state on companion reconnect.',
    suggestedSolution: 'Verify companion device pairing code and active connection.',
  },
  {
    category: 'Network',
    errorName: 'Internet connection unavailable',
    whatWentWrong: 'Device went offline (navigator.onLine reported false).',
    componentCaused: 'Browser network monitor',
    isTemporary: true,
    recoveryAction: 'Entering offline mode, preserving session locally, and pausing remote requests.',
    suggestedSolution: 'Restore internet connection to resume cloud synchronization.',
  },
  {
    category: 'OCR',
    errorName: 'Text could not be recognised reliably',
    whatWentWrong: 'Local Tesseract/OCR engine returned very low confidence (< 30%) or blank text due to blur or lighting.',
    componentCaused: 'frameProcessor.ts / localVisionPipeline.ts',
    isTemporary: true,
    recoveryAction: 'Automatically switching from text-only to cropped vision fallback or prompting user.',
    suggestedSolution: 'Move camera closer, improve lighting, or tap-to-focus on the text.',
  },
  {
    category: 'Unknown',
    errorName: 'Unexpected application error',
    whatWentWrong: 'Uncaught runtime exception or unhandled state error.',
    componentCaused: 'React Error Boundary',
    isTemporary: false,
    recoveryAction: 'Catching error in Error Boundary and offering safe recovery.',
    suggestedSolution: 'Refresh the browser or reset session cache.',
  },
];

interface ErrorDiagnosticsPanelProps {
  currentError?: string | null;
  activeCategory?: string;
}

export function ErrorDiagnosticsPanel({ currentError, activeCategory }: ErrorDiagnosticsPanelProps) {
  const [open, setOpen] = useState(false);
  const [selectedCategory, setSelectedCategory] = useState<string | null>(activeCategory || null);

  const matchedError = ERROR_CATEGORIES.find(
    (e) => e.category.toLowerCase() === (selectedCategory || '').toLowerCase()
  ) || ERROR_CATEGORIES[0];

  return (
    <div className="rounded-2xl border border-[#E5E7EB] bg-white overflow-hidden shadow-sm">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full px-4 py-3 flex items-center justify-between text-xs font-semibold text-[#171717] hover:bg-[#F7F8FA] transition-colors"
      >
        <div className="flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 text-[#6D5DFB]" aria-hidden="true" />
          <span>Error Diagnostics &amp; System Health Matrix</span>
          {currentError && (
            <span className="px-2 py-0.5 rounded-full bg-rose-50 border border-rose-200 text-rose-700 text-[10px]">
              Active Fault
            </span>
          )}
        </div>
        {open ? <ChevronUp className="w-4 h-4 text-[#52525B]" /> : <ChevronDown className="w-4 h-4 text-[#52525B]" />}
      </button>

      {open && (
        <div className="p-4 border-t border-[#E5E7EB] space-y-4 text-xs">
          {currentError && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-rose-800 space-y-1">
              <div className="flex items-center gap-1.5 font-semibold">
                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" aria-hidden="true" />
                <span>Current Fault Detected</span>
              </div>
              <p className="font-mono text-[11px]">{currentError}</p>
            </div>
          )}

          <div className="space-y-2">
            <label htmlFor="error-category-selector" className="font-medium text-[#52525B]">
              Select Error Category to Inspect Diagnostics:
            </label>
            <select
              id="error-category-selector"
              value={selectedCategory || ERROR_CATEGORIES[0].category}
              onChange={(e) => setSelectedCategory(e.target.value)}
              className="w-full rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-[#171717] font-medium"
            >
              {ERROR_CATEGORIES.map((cat) => (
                <option key={cat.category} value={cat.category}>
                  {cat.category} — {cat.errorName}
                </option>
              ))}
            </select>
          </div>

          <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E7EB] pb-2">
              <span className="font-bold text-[#171717] text-sm">{matchedError.category}</span>
              <span
                className={`px-2.5 py-0.5 rounded-full text-[10px] font-semibold border ${
                  matchedError.isTemporary
                    ? 'bg-amber-50 text-amber-800 border-amber-200'
                    : 'bg-rose-50 text-rose-800 border-rose-200'
                }`}
              >
                {matchedError.isTemporary ? 'Temporary (Auto-Recoverable)' : 'Action Required'}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <p className="text-[10px] uppercase tracking-wider font-semibold text-[#737373]">What went wrong</p>
                <p className="text-[#171717] leading-relaxed">{matchedError.whatWentWrong}</p>
              </div>
              <div className="space-y-1">
                <p className="text-[10px] uppercase tracking-wider font-semibold text-[#737373]">Component caused</p>
                <p className="font-mono text-[11px] text-[#171717]">{matchedError.componentCaused}</p>
              </div>
            </div>

            <div className="space-y-1 pt-1">
              <p className="text-[10px] uppercase tracking-wider font-semibold text-[#737373]">
                What the application is doing to recover
              </p>
              <div className="flex items-start gap-1.5 text-[#171717] bg-white p-2 rounded-lg border border-[#E5E7EB]">
                <RefreshCw className="w-3.5 h-3.5 text-[#6D5DFB] shrink-0 mt-0.5" aria-hidden="true" />
                <span>{matchedError.recoveryAction}</span>
              </div>
            </div>

            <div className="space-y-1 pt-1">
              <p className="text-[10px] uppercase tracking-wider font-semibold text-[#737373]">Short suggested solution</p>
              <div className="flex items-start gap-1.5 text-[#16A34A] bg-[#16A34A]/5 p-2 rounded-lg border border-[#16A34A]/20 font-medium">
                <Wrench className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{matchedError.suggestedSolution}</span>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
