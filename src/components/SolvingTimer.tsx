import { useState, useEffect, useMemo, useCallback } from 'react';
import { Clock, CheckCircle2 } from 'lucide-react';
import { estimateHumanSolvingTime } from '../utils/solvingTimeEstimator';

export function formatCountdownMMSS(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

interface SolvingTimerProps {
  questionText: string;
  optionsCount?: number;
  questionFingerprint?: string;
  compact?: boolean;
  initialDurationSeconds?: number;
  countdownStartedAt?: string;
  onTimeExpired?: () => void;
}

/**
 * Human solving-time countdown timer associated with the active question fingerprint.
 * Displays estimated time, live MM:SS countdown (e.g. 00:20 -> 00:19), difficulty badge,
 * and expiration state.
 */
export function SolvingTimer({
  questionText,
  optionsCount = 4,
  questionFingerprint,
  compact = false,
  initialDurationSeconds,
  countdownStartedAt,
  onTimeExpired,
}: SolvingTimerProps) {
  const hasQuestion = Boolean(questionText && questionText.trim().length > 0);
  const effectiveQuestionText = hasQuestion ? questionText : 'General Practice Question Solving Timer';
  const sessionKey = useMemo(
    () => (hasQuestion ? questionFingerprint || `${effectiveQuestionText}::${optionsCount}` : '__idle__'),
    [hasQuestion, questionFingerprint, effectiveQuestionText, optionsCount]
  );

  const baseEstimate = useMemo(
    () => estimateHumanSolvingTime(effectiveQuestionText, optionsCount),
    // Keep estimate tied to the active question key so countdown does not reset on minor rerenders
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionKey]
  );

  const durationSeconds =
    typeof initialDurationSeconds === 'number' && Number.isFinite(initialDurationSeconds) && initialDurationSeconds > 0
      ? initialDurationSeconds
      : baseEstimate.seconds;

  const estimate = useMemo(
    () => ({
      ...baseEstimate,
      seconds: durationSeconds,
      formattedTime: `${Math.floor(durationSeconds / 60) > 0 ? `${Math.floor(durationSeconds / 60)}m ` : ''}${durationSeconds % 60}s`,
    }),
    [baseEstimate, durationSeconds]
  );

  const calculateRemaining = useCallback(() => {
    if (!hasQuestion) return 0;
    if (!countdownStartedAt) return estimate.seconds;
    const startMs = Date.parse(countdownStartedAt);
    if (!Number.isFinite(startMs)) return estimate.seconds;
    const elapsedSec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
    return Math.max(0, Math.min(estimate.seconds, estimate.seconds - elapsedSec));
  }, [hasQuestion, countdownStartedAt, estimate.seconds]);

  const [timeLeft, setTimeLeft] = useState(() => calculateRemaining());
  const [expired, setExpired] = useState(() => hasQuestion && calculateRemaining() <= 0);

  // Sync timer only when question fingerprint/sessionKey or persisted start timestamp changes
  useEffect(() => {
    if (!hasQuestion) {
      setTimeLeft(0);
      setExpired(false);
      return;
    }
    const initial = calculateRemaining();
    setTimeLeft(initial);
    setExpired(initial <= 0);
  }, [hasQuestion, sessionKey, estimate.seconds, countdownStartedAt, calculateRemaining]);

  useEffect(() => {
    if (!hasQuestion || expired) return;

    const interval = setInterval(() => {
      if (countdownStartedAt && Number.isFinite(Date.parse(countdownStartedAt))) {
        const nextRemaining = calculateRemaining();
        setTimeLeft(nextRemaining);
        if (nextRemaining <= 0) {
          setExpired(true);
          if (onTimeExpired) onTimeExpired();
        }
        return;
      }

      setTimeLeft((prev: number) => {
        if (prev <= 1) {
          setExpired(true);
          if (onTimeExpired) onTimeExpired();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [hasQuestion, expired, sessionKey, countdownStartedAt, calculateRemaining, onTimeExpired]);

  const progressPercent = !hasQuestion
    ? 0
    : Math.max(0, Math.min(100, Math.round((timeLeft / Math.max(1, estimate.seconds)) * 100)));

  const estimatedFormatted = hasQuestion ? formatCountdownMMSS(estimate.seconds) : '--:--';
  const remainingFormatted = hasQuestion ? formatCountdownMMSS(timeLeft) : '--:--';

  const difficultyColor =
    estimate.difficulty === 'Advanced'
      ? 'bg-purple-50 dark:bg-purple-950/60 text-purple-800 dark:text-purple-200 border-purple-200 dark:border-purple-800'
      : estimate.difficulty === 'Hard'
        ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-800 dark:text-rose-200 border-rose-200 dark:border-rose-800'
        : estimate.difficulty === 'Medium'
          ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-300 dark:border-amber-700'
          : 'bg-[#ECFDF5] dark:bg-[#052E16] text-[#065F46] dark:text-[#6EE7B7] border-[#059669]/40 dark:border-[#10B981]/40';

  return (
    <section
      aria-label="Estimated solving time"
      data-testid="estimated-solving-time-panel"
      className={
        compact
          ? 'rounded-xl border border-[#CBD5E1] dark:border-[#3F3F46] bg-[#F8FAFC] dark:bg-[#141417] px-3 py-2 space-y-1.5'
          : 'rounded-xl border border-[#E5E7EB] dark:border-[#3F3F46] bg-[#F7F8FA] dark:bg-[#18181B] p-3 space-y-2'
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div className="flex items-center gap-1.5 min-w-0">
          <Clock
            className={`${compact ? 'w-3.5 h-3.5' : 'w-4 h-4'} shrink-0 ${
              expired
                ? 'text-[#059669] dark:text-[#10B981]'
                : 'text-[#3730A3] dark:text-[#A5B4FC]'
            }`}
            aria-hidden="true"
          />
          <span className="text-xs font-semibold text-[#09090B] dark:text-[#FAFAFA] truncate">
            Estimated Solving Time: {estimatedFormatted}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded border ${difficultyColor}`}>
            {estimate.difficulty} · {estimate.questionType}
          </span>
          <span
            data-testid="solving-countdown-value"
            aria-live="off"
            className={`text-xs font-mono font-bold px-2 py-0.5 rounded border tabular-nums ${
              expired
                ? 'bg-[#DCFCE7] dark:bg-[#052E16] border-[#059669] dark:border-[#10B981] text-[#065F46] dark:text-[#6EE7B7]'
                : 'bg-[#EEF2FF] dark:bg-[#1E1B4B] border-[#3730A3]/30 dark:border-[#818CF8]/40 text-[#3730A3] dark:text-[#C7D2FE]'
            }`}
          >
            {!hasQuestion ? '--:--' : expired ? '00:00 · Done' : remainingFormatted}
          </span>
        </div>
      </div>

      {/* Progress Bar */}
      <div
        className={`w-full bg-[#E5E7EB] dark:bg-[#27272A] ${compact ? 'h-1' : 'h-1.5'} rounded-full overflow-hidden`}
      >
        <div
          className={`h-full transition-all duration-1000 rounded-full ${
            expired
              ? 'bg-[#059669] dark:bg-[#10B981]'
              : 'bg-[#3730A3] dark:bg-[#818CF8]'
          }`}
          style={{ width: `${progressPercent}%` }}
        />
      </div>

      {!compact && expired && (
        <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#16A34A] dark:text-[#6EE7B7]">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>Average student solving time reached. Ready for verification and review.</span>
        </div>
      )}
    </section>
  );
}
