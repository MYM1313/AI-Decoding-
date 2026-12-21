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
    category: 'HTTP 400 · Invalid request',
    errorName: 'Invalid request payload',
    whatWentWrong: 'The question text or parameters failed validation before or at NaraRouter (HTTP 400).',
    componentCaused: 'practiceHandler.ts / naraRouterService.ts',
    isTemporary: false,
    recoveryAction: 'Rejecting immediately without rotating API keys or retrying.',
    suggestedSolution: 'Ensure the question has at least 6 characters and valid options.',
  },
  {
    category: 'Unsupported image input',
    errorName: 'Invalid or unsupported image format',
    whatWentWrong: 'Captured frame is corrupted, exceeds size limits, or uses an unsupported MIME type (not JPEG/PNG/WebP).',
    componentCaused: 'frameProcessor.ts / practiceHandler.ts',
    isTemporary: false,
    recoveryAction: 'Rejecting cleanly without rotating keys.',
    suggestedSolution: 'Retry scanning with a clearer camera crop or submit text via Review / Edit.',
  },
  {
    category: 'HTTP 401 · Authentication failure',
    errorName: 'API key invalid or missing',
    whatWentWrong: 'The active NaraRouter API key is missing, revoked, or rejected with HTTP 401 Unauthorized.',
    componentCaused: 'naraRouterPool.ts / naraRouterService.ts',
    isTemporary: false,
    recoveryAction: 'Marking that credential as auth_failed without retrying it repeatedly.',
    suggestedSolution: 'Verify NARAROUTER_API_KEY_1..4 in server environment variables.',
  },
  {
    category: 'HTTP 403 · Permission issue',
    errorName: 'Credential lacks model permission',
    whatWentWrong: 'NaraRouter denied access (HTTP 403) to the requested model or endpoint for the current key.',
    componentCaused: 'naraRouterService.ts',
    isTemporary: false,
    recoveryAction: 'Only rotates if response explicitly indicates exhausted quota; otherwise surfaces permission error.',
    suggestedSolution: 'Check key permissions or switch to an allowed model in NARAROUTER_MODEL.',
  },
  {
    category: 'HTTP 429 · Rate limit reached',
    errorName: 'Global 30 RPM rate limit hit',
    whatWentWrong: 'Application-wide 30 requests/minute rolling 60-second window (or provider RPM cap) was reached.',
    componentCaused: 'naraRouterLimiter.ts',
    isTemporary: true,
    recoveryAction: 'Queuing requests safely with bounded FIFO wait and returning Retry-After without rotating API keys.',
    suggestedSolution: 'Wait a few seconds for the rolling 60-second window to free slots.',
  },
  {
    category: 'Token quota exhaustion',
    errorName: 'API key tokens or credits exhausted',
    whatWentWrong: 'NaraRouter reported exhausted tokens/credits (HTTP 402 or explicit quota exhaustion marker).',
    componentCaused: 'naraRouterPool.ts',
    isTemporary: false,
    recoveryAction: 'Smoothly rotating strictly to the next configured key (api 1 -> api 2 -> api 3 -> api 4). Halts rotation when all keys are exhausted.',
    suggestedSolution: 'Top up exhausted keys or reset exhausted status in Settings -> NaraRouter API after renewal.',
  },
  {
    category: 'Model unavailable',
    errorName: 'Primary or fallback model unavailable',
    whatWentWrong: 'Configured NaraRouter model returned HTTP 404 or model-not-found.',
    componentCaused: 'naraRouterService.ts',
    isTemporary: true,
    recoveryAction: 'Attempting configured fallback model (NARAROUTER_FALLBACK_MODEL) automatically once.',
    suggestedSolution: 'Check catalog availability via Test Gateway in Settings -> NaraRouter API.',
  },
  {
    category: 'HTTP 503 · Provider unavailable',
    errorName: 'Upstream NaraRouter outage',
    whatWentWrong: 'NaraRouter or its upstream model provider returned HTTP 503 Service Unavailable.',
    componentCaused: 'NaraRouter upstream gateway',
    isTemporary: true,
    recoveryAction: 'Kept strictly separate from HTTP 429 rate limits; does not rotate API keys. Retries fallback model if configured.',
    suggestedSolution: 'Wait briefly and retry the scan once upstream service recovers.',
  },
  {
    category: 'Request timeout',
    errorName: 'Provider did not respond in time',
    whatWentWrong: 'Upstream NaraRouter request exceeded the configured timeout threshold (default 26s).',
    componentCaused: 'AbortController / naraRouterService.ts',
    isTemporary: true,
    recoveryAction: 'Aborting stalled request cleanly without rotating API keys.',
    suggestedSolution: 'Check network stability or retry with concise OCR text.',
  },
  {
    category: 'Network failure',
    errorName: 'Unable to connect to NaraRouter',
    whatWentWrong: 'DNS lookup failure or connection drop while attempting to reach https://router.bynara.id/v1.',
    componentCaused: 'Server fetch / /api/practice/analyze',
    isTemporary: true,
    recoveryAction: 'Preserving local state and allowing bounded manual retry.',
    suggestedSolution: 'Verify internet connection and run Test Gateway in Settings -> NaraRouter API.',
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
