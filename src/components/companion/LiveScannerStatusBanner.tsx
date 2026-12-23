import { CheckCircle2, Eye, EyeOff, Loader2, Radio, WifiOff, PauseCircle, AlertTriangle } from 'lucide-react';
import type { CompanionConnectionState } from '../../types/companion';
import type { ScannerLiveStatusState } from '../../utils/scannerLiveStatus';

interface LiveScannerStatusBannerProps {
  liveStatus: ScannerLiveStatusState | null;
  connectionState: CompanionConnectionState;
  onToggleVisible: (nextVisible: boolean) => void;
}

export function LiveScannerStatusBanner({
  liveStatus,
  connectionState,
  onToggleVisible,
}: LiveScannerStatusBannerProps) {
  const isConnected = connectionState === 'connected';
  const visible = liveStatus ? liveStatus.visible : true;
  const phase = liveStatus?.phase ?? (isConnected ? 'scanning' : 'idle');
  const detail =
    liveStatus?.detail?.trim() ||
    (isConnected ? 'Ready · Scanning' : 'Connecting to scanner...');

  const handleToggle = () => {
    onToggleVisible(!visible);
  };

  let containerTone =
    'border-[#4F46E5] dark:border-[#818CF8] bg-[#EEF2FF] dark:bg-[#1E1B4B]/70';
  let badgeLabel = 'Scanning';
  let subLabel = detail;
  let badgeTone =
    'bg-[#4F46E5] dark:bg-[#818CF8] text-white dark:text-[#09090B]';
  let titleColor = 'text-[#1E1B4B] dark:text-[#E0E7FF]';
  let subColor = 'text-[#312E81] dark:text-[#C7D2FE]';

  if (!visible) {
    containerTone =
      'border-[#94A3B8] dark:border-[#52525B] bg-[#F8FAFC] dark:bg-[#141417]';
    badgeLabel = 'Status Off';
    subLabel = 'Tap toggle to show live scanner status';
    badgeTone = 'bg-[#475569] dark:bg-[#3F3F46] text-white dark:text-[#FAFAFA]';
    titleColor = 'text-[#0F172A] dark:text-[#FAFAFA]';
    subColor = 'text-[#475569] dark:text-[#A1A1AA]';
  } else if (phase === 'solving' || phase === 'reading') {
    containerTone =
      'border-[#D97706] dark:border-[#F59E0B] bg-[#FFFBEB] dark:bg-[#291A03]';
    badgeLabel = phase === 'reading' ? 'Reading Question' : 'Solving Question';
    subLabel = phase === 'reading' ? 'Reading text on screen...' : 'Solving in progress...';
    badgeTone = 'bg-[#D97706] dark:bg-[#F59E0B] text-white dark:text-[#09090B]';
    titleColor = 'text-[#78350F] dark:text-[#FDE68A]';
    subColor = 'text-[#92400E] dark:text-[#FCD34D]';
  } else if (phase === 'answered') {
    if (liveStatus?.isUncertain) {
      containerTone =
        'border-[#D97706] dark:border-[#F59E0B] bg-[#FFFBEB] dark:bg-[#291A03]';
      badgeLabel = 'Possible Answer';
      subLabel = detail;
      badgeTone = 'bg-[#B45309] dark:bg-[#F59E0B] text-white dark:text-[#09090B]';
      titleColor = 'text-[#78350F] dark:text-[#FDE68A]';
      subColor = 'text-[#92400E] dark:text-[#FCD34D]';
    } else {
      containerTone =
        'border-[#059669] dark:border-[#10B981] bg-[#ECFDF5] dark:bg-[#052E16]';
      badgeLabel = 'Provided Answer';
      subLabel = detail;
      badgeTone = 'bg-[#059669] dark:bg-[#10B981] text-white dark:text-[#09090B]';
      titleColor = 'text-[#064E3B] dark:text-[#ECFDF5]';
      subColor = 'text-[#065F46] dark:text-[#A7F3D0]';
    }
  } else if (phase === 'offline') {
    containerTone =
      'border-[#E11D48] dark:border-[#FB7185] bg-[#FFF1F2] dark:bg-[#2C0B14]';
    badgeLabel = 'Offline';
    subLabel = 'Scanner offline · Not solving';
    badgeTone = 'bg-[#E11D48] dark:bg-[#FB7185] text-white dark:text-[#09090B]';
    titleColor = 'text-[#881337] dark:text-[#FFE4E6]';
    subColor = 'text-[#9F1239] dark:text-[#FECDD3]';
  } else if (phase === 'paused') {
    containerTone =
      'border-[#64748B] dark:border-[#71717A] bg-[#F1F5F9] dark:bg-[#18181B]';
    badgeLabel = 'Paused';
    subLabel = 'Scanner paused';
    badgeTone = 'bg-[#475569] dark:bg-[#71717A] text-white dark:text-[#09090B]';
    titleColor = 'text-[#0F172A] dark:text-[#FAFAFA]';
    subColor = 'text-[#334155] dark:text-[#D4D4D8]';
  } else if (phase === 'error') {
    containerTone =
      'border-[#E11D48] dark:border-[#FB7185] bg-[#FFF1F2] dark:bg-[#2C0B14]';
    badgeLabel = 'Scanner Issue';
    subLabel = detail;
    badgeTone = 'bg-[#E11D48] dark:bg-[#FB7185] text-white dark:text-[#09090B]';
    titleColor = 'text-[#881337] dark:text-[#FFE4E6]';
    subColor = 'text-[#9F1239] dark:text-[#FECDD3]';
  }

  const renderPhaseIcon = () => {
    if (!visible) {
      return <EyeOff className="w-6 h-6 shrink-0" aria-hidden="true" />;
    }
    if (phase === 'solving' || phase === 'reading') {
      return <Loader2 className="w-6 h-6 sm:w-7 sm:h-7 animate-spin shrink-0" aria-hidden="true" />;
    }
    if (phase === 'answered') {
      return <CheckCircle2 className="w-6 h-6 sm:w-7 sm:h-7 shrink-0" aria-hidden="true" />;
    }
    if (phase === 'offline') {
      return <WifiOff className="w-6 h-6 shrink-0" aria-hidden="true" />;
    }
    if (phase === 'paused') {
      return <PauseCircle className="w-6 h-6 shrink-0" aria-hidden="true" />;
    }
    if (phase === 'error') {
      return <AlertTriangle className="w-6 h-6 shrink-0" aria-hidden="true" />;
    }
    return <Radio className="w-6 h-6 sm:w-7 sm:h-7 animate-pulse shrink-0" aria-hidden="true" />;
  };

  return (
    <section
      aria-label="Live scanner status"
      data-testid="companion-live-status-panel"
      data-live-phase={phase}
      data-live-visible={visible ? 'true' : 'false'}
      className={`rounded-2xl border-2 p-3 sm:p-4 shadow-sm transition-colors duration-150 ${containerTone}`}
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3 sm:gap-3.5 min-w-0 flex-1">
          <div
            className={`w-12 h-12 sm:w-14 sm:h-14 rounded-xl flex items-center justify-center shrink-0 shadow-sm ${badgeTone}`}
          >
            {renderPhaseIcon()}
          </div>

          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-xs sm:text-sm font-extrabold uppercase tracking-wider ${badgeTone}`}
              >
                {badgeLabel}
              </span>
              {liveStatus?.updatedAt && visible && (
                <time
                  dateTime={liveStatus.updatedAt}
                  className={`text-xs font-semibold tabular-nums opacity-80 ${subColor}`}
                >
                  {new Date(liveStatus.updatedAt).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                  })}
                </time>
              )}
            </div>

            <p
              data-testid="companion-live-status-text"
              aria-live="polite"
              className={`font-display text-lg sm:text-2xl font-extrabold leading-tight truncate ${titleColor}`}
            >
              {subLabel}
            </p>
          </div>
        </div>

        {/* Large distance-readable ON/OFF toggle button synchronized in real time with the Scanner */}
        <button
          type="button"
          role="switch"
          aria-checked={visible}
          aria-label={
            visible
              ? 'Live scanner status toggle is ON. Press to turn OFF.'
              : 'Live scanner status toggle is OFF. Press to turn ON.'
          }
          data-testid="companion-live-status-toggle"
          onClick={handleToggle}
          className={`min-h-[54px] sm:min-h-[56px] min-w-[144px] sm:min-w-[158px] px-4 py-2.5 rounded-xl border-2 inline-flex items-center justify-between gap-3 font-display text-base sm:text-lg font-extrabold shadow-sm transition-all cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[#3730A3] dark:focus-visible:ring-[#A5B4FC] ${
            visible
              ? 'bg-[#09090B] dark:bg-[#FAFAFA] text-white dark:text-[#09090B] border-[#09090B] dark:border-[#FAFAFA] hover:opacity-90'
              : 'bg-white dark:bg-[#18181B] text-[#09090B] dark:text-[#FAFAFA] border-[#64748B] dark:border-[#71717A] hover:bg-[#F1F5F9] dark:hover:bg-[#27272A]'
          }`}
        >
          <span className="inline-flex items-center gap-2">
            {visible ? (
              <Eye className="w-5 h-5 text-[#4ADE80] dark:text-[#059669] shrink-0" aria-hidden="true" />
            ) : (
              <EyeOff className="w-5 h-5 text-[#64748B] dark:text-[#A1A1AA] shrink-0" aria-hidden="true" />
            )}
            <span>{visible ? 'ON' : 'OFF'}</span>
          </span>

          <span
            aria-hidden="true"
            className={`w-12 h-7 rounded-full p-1 transition-colors flex items-center shrink-0 ${
              visible
                ? 'bg-[#10B981] justify-end'
                : 'bg-[#94A3B8] dark:bg-[#52525B] justify-start'
            }`}
          >
            <span className="w-5 h-5 rounded-full bg-white shadow-sm block" />
          </span>
        </button>
      </div>
    </section>
  );
}
