import { memo, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CameraOff,
  Check,
  Clock,
  HelpCircle,
  ShieldAlert,
  WifiOff,
} from 'lucide-react';
import type { ReceivedStudyContent } from '../../types/companion';
import {
  FONT_SCALE_SPECS,
  type CompanionFontScale,
} from '../../services/companion/companionPreferences';
import {
  extractMultiQuestionItems,
  formatIncompleteBannerSummary,
  parseCompanionContentMeta,
  resolveAlignedCorrectOption,
  sortOptionsChronologically,
} from '../../utils/companionAlerts';
import { computeContentFingerprint } from '../../utils/mcqParser';
import { McqOptionsGrid } from '../McqOptionsGrid';
import { SolvingTimer } from '../SolvingTimer';

interface ReceivedContentCardProps {
  content: ReceivedStudyContent | null;
  connectionState: string;
  fontScale?: CompanionFontScale;
  hideSolvingTimer?: boolean;
}

export const ReceivedContentCard = memo(function ReceivedContentCard({
  content,
  connectionState,
  fontScale = 'standard',
  hideSolvingTimer = false,
}: ReceivedContentCardProps) {
  const scale = FONT_SCALE_SPECS[fontScale];
  const [sparkState, setSparkState] = useState<'idle' | 'blackout' | 'flash'>('idle');

  const contentMeta = useMemo(
    () => (content ? parseCompanionContentMeta(content) : null),
    [content]
  );

  useEffect(() => {
    if (!content?.id || contentMeta?.kind === 'visibility-alert') {
      setSparkState('idle');
      return;
    }

    setSparkState('flash');
    const t = setTimeout(() => {
      setSparkState('idle');
    }, 750);
    return () => clearTimeout(t);
  }, [content?.id, content?.question, contentMeta?.kind]);

  const multiItems = useMemo(() => {
    if (!content || contentMeta?.kind === 'visibility-alert') return null;
    return extractMultiQuestionItems(content, contentMeta?.cleanedExplanation ?? '');
  }, [content, contentMeta?.cleanedExplanation, contentMeta?.kind]);

  const sortedSingleOptions = useMemo(
    () => (content ? sortOptionsChronologically(content.options) : []),
    [content]
  );

  const alignedSingleCorrectOption = useMemo(
    () =>
      content
        ? resolveAlignedCorrectOption(
            sortedSingleOptions,
            content.correctOption,
            content.answer
          )
        : 'N/A',
    [content, sortedSingleOptions]
  );

  const questionFingerprint = useMemo(() => {
    if (!content) return '';
    return computeContentFingerprint(
      content.question,
      sortedSingleOptions.length > 0 ? sortedSingleOptions : content.options
    );
  }, [content, sortedSingleOptions]);

  const isTerminalDisconnected =
    connectionState === 'disconnected' ||
    connectionState === 'revoked' ||
    connectionState === 'expired' ||
    connectionState === 'auth-required';

  if (isTerminalDisconnected || (!content && connectionState !== 'connected')) {
    return (
      <section
        aria-label="Waiting for paired connection"
        className="rounded-xl border border-[#CBD5E1] dark:border-[#3F3F46] bg-[#F8FAFC] dark:bg-[#141417] p-4 sm:p-6 text-center space-y-2.5"
      >
        <div className="w-9 h-9 rounded-lg bg-white dark:bg-[#09090B] border border-[#CBD5E1] dark:border-[#3F3F46] flex items-center justify-center mx-auto text-[#27272A] dark:text-[#E4E4E7]">
          <ShieldAlert className="w-4 h-4" aria-hidden="true" />
        </div>
        <div className="space-y-1 max-w-md mx-auto">
          <h2 className="font-display text-sm sm:text-base font-semibold text-[#09090B] dark:text-[#FAFAFA]">
            Waiting for Live Connection
          </h2>
          <p className={`${scale.bodyClass} text-[#27272A] dark:text-[#D4D4D8]`}>
            Once connected to your main device, synced study questions and answers will appear here automatically.
          </p>
        </div>
      </section>
    );
  }

  if (!content) {
    return (
      <section
        aria-label="Ready for practice content"
        className="rounded-xl border border-[#CBD5E1] dark:border-[#3F3F46] bg-[#F8FAFC] dark:bg-[#141417] p-4 sm:p-6 text-center space-y-2.5"
      >
        <div className="w-9 h-9 rounded-lg bg-white dark:bg-[#09090B] border border-[#CBD5E1] dark:border-[#3F3F46] flex items-center justify-center mx-auto text-[#3730A3] dark:text-[#A5B4FC]">
          <HelpCircle className="w-4 h-4" aria-hidden="true" />
        </div>
        <div className="space-y-1 max-w-md mx-auto">
          <h2 className="font-display text-sm sm:text-base font-semibold text-[#09090B] dark:text-[#FAFAFA]">
            Ready for Study Material
          </h2>
          <p className={`${scale.bodyClass} text-[#27272A] dark:text-[#D4D4D8]`}>
            Connected successfully. Any practice question shared from your primary device will appear here cleanly.
          </p>
        </div>
      </section>
    );
  }

  if (contentMeta?.kind === 'visibility-alert') {
    const AlertIcon =
      contentMeta.alertCategory === 'offline'
        ? WifiOff
        : contentMeta.alertCategory === 'camera-issue'
          ? CameraOff
          : AlertTriangle;

    return (
      <div
        role="alert"
        aria-labelledby="study-alert-heading"
        data-testid="companion-visibility-alert"
        className="rounded-lg border border-[#D97706] dark:border-[#F59E0B] bg-[#FFFBEB] dark:bg-[#1C1404] px-3 py-1.5 flex items-center justify-between gap-2 text-xs"
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <AlertIcon
            className="w-3.5 h-3.5 text-[#92400E] dark:text-[#FCD34D] shrink-0"
            aria-hidden="true"
          />
          <p
            id="study-alert-heading"
            className="text-[#92400E] dark:text-[#FDE68A] font-medium truncate"
          >
            <span className="font-bold">{contentMeta.warningTitle}:</span>{' '}
            {contentMeta.warningDetail}
          </p>
        </div>
        <time
          dateTime={content.timestamp}
          className="text-[11px] font-medium text-[#78350F] dark:text-[#FCD34D] tabular-nums shrink-0"
        >
          {new Date(content.timestamp).toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          })}
        </time>
      </div>
    );
  }

  const isIncompleteAnswer = contentMeta?.kind === 'incomplete-answer';
  const confidencePct =
    typeof content.confidence === 'number' && Number.isFinite(content.confidence) && content.confidence > 0
      ? Math.round(Math.max(0, Math.min(1, content.confidence)) * 100)
      : null;
  const isUncertainConfidence = confidencePct !== null && confidencePct < 75;
  const showUncertaintyState = isIncompleteAnswer || isUncertainConfidence;

  return (
    <div className="space-y-2.5 sm:space-y-3">
      {!hideSolvingTimer && (
        <SolvingTimer
          compact
          questionText={content.question}
          optionsCount={sortedSingleOptions.length || content.options.length || 4}
          questionFingerprint={questionFingerprint}
          initialDurationSeconds={content.estimatedDurationSeconds}
          countdownStartedAt={content.countdownStartedAt}
        />
      )}

      <article
        aria-labelledby="study-question-heading"
        className={`rounded-xl border p-3 sm:p-5 space-y-3 sm:space-y-4 transition-colors duration-150 ${
          sparkState === 'flash'
            ? 'animate-harsh-flash border-2 border-[#EAB308] dark:border-[#FACC15] shadow-xl'
            : showUncertaintyState
              ? 'bg-white dark:bg-[#141417] border-[#D97706] dark:border-[#F59E0B] shadow-sm'
              : 'bg-white dark:bg-[#141417] border-[#CBD5E1] dark:border-[#3F3F46] shadow-sm'
        }`}
      >

      {multiItems && multiItems.length >= 2 ? (
        <section aria-labelledby="study-question-heading" className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b border-[#E2E8F0] dark:border-[#27272A]">
            <div className="flex flex-wrap items-center gap-2">
              <h2
                id="study-question-heading"
                className="text-[11px] font-bold uppercase tracking-wider text-[#3730A3] dark:text-[#A5B4FC]"
              >
                {multiItems.length} Questions · Answer Options First
              </h2>
              {confidencePct !== null && (
                <span
                  data-testid="companion-accuracy-badge"
                  className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-bold tabular-nums ${
                    showUncertaintyState
                      ? 'bg-[#FEF3C7] dark:bg-[#451A03] text-[#92400E] dark:text-[#FCD34D] border border-[#D97706]/50'
                      : 'bg-[#ECFDF5] dark:bg-[#052E16] text-[#065F46] dark:text-[#6EE7B7] border border-[#059669]/40'
                  }`}
                >
                  {showUncertaintyState
                    ? `Low Confidence (${confidencePct}%) — Verify`
                    : `${confidencePct}% Confidence`}
                </span>
              )}
            </div>
            <time
              dateTime={content.timestamp}
              className={`${scale.metaClass} text-[#52525B] dark:text-[#A1A1AA] tabular-nums`}
            >
              {new Date(content.timestamp).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              })}
            </time>
          </div>

          <div className="space-y-3.5">
            {multiItems.map((item, qIdx) => (
              <div
                key={`${content.id}-q-${qIdx}`}
                className="rounded-lg border border-[#CBD5E1] dark:border-[#3F3F46] bg-[#F8FAFC] dark:bg-[#18181B] p-2.5 sm:p-4 space-y-2.5"
              >
                {/* Options */}
                {item.options.length > 0 && (
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-bold uppercase tracking-wider text-[#065F46] dark:text-[#6EE7B7]">
                      Q{qIdx + 1} Options
                    </p>
                    <McqOptionsGrid
                      options={item.options}
                      correctOption={item.correctOption}
                      answer={item.answer}
                      ariaLabel={`Question ${qIdx + 1} options`}
                      variant="companion"
                      optionTextClass={scale.optionClass}
                      showCorrectBadge
                      uncertainBadge={showUncertaintyState}
                    />
                  </div>
                )}

                {/* Answer / Possible Answer panel (below options, above question) */}
                {item.answer && (
                  <div
                    className={
                      item.options.length > 0
                        ? 'pt-2 border-t border-[#E2E8F0] dark:border-[#27272A]'
                        : ''
                    }
                  >
                    <div
                      className={`rounded-lg border px-2.5 py-2 flex items-center gap-2.5 ${
                        showUncertaintyState
                          ? 'border-[#D97706] dark:border-[#F59E0B] bg-[#FFFBEB] dark:bg-[#291A03]'
                          : 'border-[#059669] dark:border-[#10B981] bg-[#ECFDF5] dark:bg-[#052E16]'
                      }`}
                    >
                      {item.correctOption && item.correctOption !== 'N/A' && (
                        <div
                          aria-hidden="true"
                          className={`min-w-[30px] h-7 px-1.5 rounded font-display font-bold text-xs flex items-center justify-center shrink-0 ${
                            showUncertaintyState
                              ? 'bg-[#B45309] dark:bg-[#F59E0B] text-white dark:text-[#09090B]'
                              : 'bg-[#059669] dark:bg-[#10B981] text-white dark:text-[#09090B]'
                          }`}
                        >
                          {item.correctOption}
                        </div>
                      )}
                      <div className="min-w-0">
                        <p
                          className={`text-[11px] font-bold ${
                            showUncertaintyState
                              ? 'text-[#92400E] dark:text-[#FCD34D]'
                              : 'text-[#065F46] dark:text-[#6EE7B7]'
                          }`}
                        >
                          {showUncertaintyState
                            ? `Possible Answer ${qIdx + 1}`
                            : `Answer ${qIdx + 1}`}
                        </p>
                        <p
                          className={`${scale.answerClass} font-semibold text-[#09090B] dark:text-[#FAFAFA] whitespace-pre-line break-words [overflow-wrap:anywhere]`}
                        >
                          {item.answer}
                        </p>
                      </div>
                    </div>
                  </div>
                )}

                {/* Question stem (below answer panel) */}
                <div className="pt-2 border-t border-[#E2E8F0] dark:border-[#27272A]">
                  <p className="text-[11px] font-bold uppercase tracking-wider text-[#3F3F46] dark:text-[#D4D4D8] mb-0.5">
                    Question {qIdx + 1}
                  </p>
                  <h3
                    className={`font-display ${scale.questionClass} font-bold text-[#09090B] dark:text-[#FAFAFA] whitespace-pre-line break-words [overflow-wrap:anywhere]`}
                  >
                    {item.question}
                  </h3>
                </div>
              </div>
            ))}
          </div>
        </section>
      ) : (
        <>
          {/* 2. Options (below Estimated Solving Time) */}
          {sortedSingleOptions.length > 0 && (
            <section aria-label="Answer options" className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[11px] font-bold uppercase tracking-wider text-[#065F46] dark:text-[#6EE7B7]">
                  Answer Options
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  {confidencePct !== null && (
                    <span
                      data-testid="companion-accuracy-badge"
                      className={`inline-flex items-center rounded px-2 py-0.5 text-[11px] font-bold tabular-nums ${
                        showUncertaintyState
                          ? 'bg-[#FEF3C7] dark:bg-[#451A03] border border-[#D97706] dark:border-[#F59E0B] text-[#92400E] dark:text-[#FCD34D]'
                          : 'bg-[#F1F5F9] dark:bg-[#18181B] border border-[#CBD5E1] dark:border-[#3F3F46] text-[#27272A] dark:text-[#E4E4E7]'
                      }`}
                    >
                      {showUncertaintyState
                        ? `${confidencePct}% Confidence · Verify`
                        : `${confidencePct}% Confidence`}
                    </span>
                  )}
                  {alignedSingleCorrectOption && alignedSingleCorrectOption !== 'N/A' && (
                    <span className="inline-flex items-center gap-1 rounded bg-[#DCFCE7] dark:bg-[#052E16] border border-[#059669] dark:border-[#10B981] px-2 py-0.5 text-[11px] font-bold text-[#065F46] dark:text-[#6EE7B7]">
                      <Check className="w-3 h-3 shrink-0" aria-hidden="true" />
                      <span>Option {alignedSingleCorrectOption}</span>
                    </span>
                  )}
                </div>
              </div>
              <McqOptionsGrid
                options={sortedSingleOptions}
                correctOption={alignedSingleCorrectOption}
                answer={content.answer}
                ariaLabel="Answer options"
                variant="companion"
                optionTextClass={scale.optionClass}
                showCorrectBadge
                uncertainBadge={showUncertaintyState}
              />
            </section>
          )}

          {/* 3. Possible Answer / Correct Answer panel (below Options, above Question) */}
          {content.answer && (
            <section
              aria-labelledby="study-answer-heading"
              data-testid="companion-answer-panel"
              className={
                sortedSingleOptions.length > 0
                  ? 'pt-2.5 border-t border-[#CBD5E1] dark:border-[#3F3F46] space-y-1.5'
                  : 'space-y-1.5'
              }
            >
              {sortedSingleOptions.length === 0 && confidencePct !== null && (
                <div className="flex justify-end">
                  <span
                    data-testid="companion-accuracy-badge"
                    className={`inline-flex items-center rounded px-2 py-0.5 text-[11px] font-bold tabular-nums ${
                      showUncertaintyState
                        ? 'bg-[#FEF3C7] dark:bg-[#451A03] border border-[#D97706] dark:border-[#F59E0B] text-[#92400E] dark:text-[#FCD34D]'
                        : 'bg-[#F1F5F9] dark:bg-[#18181B] border border-[#CBD5E1] dark:border-[#3F3F46] text-[#27272A] dark:text-[#E4E4E7]'
                    }`}
                  >
                    {showUncertaintyState
                      ? `${confidencePct}% Confidence · Verify`
                      : `${confidencePct}% Confidence`}
                  </span>
                </div>
              )}
              <div
                className={`rounded-lg border p-2.5 sm:p-3 flex items-center gap-2.5 ${
                  showUncertaintyState
                    ? 'border-[#D97706] dark:border-[#F59E0B] bg-[#FFFBEB] dark:bg-[#291A03]'
                    : 'border-[#059669] dark:border-[#10B981] bg-[#ECFDF5] dark:bg-[#052E16]'
                }`}
              >
                {alignedSingleCorrectOption && alignedSingleCorrectOption !== 'N/A' && (
                  <div
                    aria-hidden="true"
                    className={`min-w-[32px] h-8 px-2 rounded-md font-display font-bold text-sm flex items-center justify-center shrink-0 ${
                      showUncertaintyState
                        ? 'bg-[#B45309] dark:bg-[#F59E0B] text-white dark:text-[#09090B]'
                        : 'bg-[#059669] dark:bg-[#10B981] text-white dark:text-[#09090B]'
                    }`}
                  >
                    {alignedSingleCorrectOption}
                  </div>
                )}
                <div className="min-w-0 space-y-0.5">
                  <h3
                    id="study-answer-heading"
                    className={`text-[11px] font-bold uppercase tracking-wider ${
                      showUncertaintyState
                        ? 'text-[#92400E] dark:text-[#FCD34D]'
                        : 'text-[#065F46] dark:text-[#6EE7B7]'
                    }`}
                  >
                    {showUncertaintyState
                      ? 'Possible Answer (Verify Visibility)'
                      : 'Correct Answer'}
                  </h3>
                  <p
                    className={`${scale.answerClass} font-semibold text-[#09090B] dark:text-[#FAFAFA] whitespace-pre-line break-words [overflow-wrap:anywhere]`}
                  >
                    {content.answer}
                  </p>
                </div>
              </div>
            </section>
          )}

          {/* 4. Question (below Possible Answer / Correct Answer panel; explanation & key points omitted) */}
          <section
            aria-labelledby="study-question-heading"
            data-testid="companion-question-panel"
            className="pt-2.5 border-t border-[#CBD5E1] dark:border-[#3F3F46] space-y-1"
          >
            <p className="text-[11px] font-bold uppercase tracking-wider text-[#3F3F46] dark:text-[#D4D4D8]">
              Question
            </p>
            <h2
              id="study-question-heading"
              className={`font-display ${scale.questionClass} font-bold text-[#09090B] dark:text-[#FAFAFA] max-w-prose whitespace-pre-line break-words [overflow-wrap:anywhere]`}
            >
              {content.question}
            </h2>
          </section>
        </>
      )}

      {/* Essential Accuracy & Uncertainty Warning Banner */}
      {(isIncompleteAnswer || isUncertainConfidence) && (
        <div
          role="status"
          data-testid="companion-uncertainty-banner"
          className="rounded-lg border border-[#D97706] dark:border-[#F59E0B] bg-[#FFFBEB] dark:bg-[#291A03] p-2.5 sm:p-3 space-y-1"
        >
          <div className="flex items-center gap-1.5 text-xs font-bold text-[#92400E] dark:text-[#FCD34D]">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>Incomplete or Blurry Scan — Calculated Possibility</span>
          </div>
          <p
            className={`${scale.bodyClass} text-[#78350F] dark:text-[#FDE68A] break-words [overflow-wrap:anywhere]`}
          >
            {formatIncompleteBannerSummary({
              confidence: content.confidence,
              ambiguity: contentMeta?.warningDetail || content.ambiguity,
            })}
          </p>
        </div>
      )}

      {/* Compact metadata footer */}
      {!(multiItems && multiItems.length >= 2) && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#E2E8F0] dark:border-[#27272A]">
          <div className={`flex items-center gap-1.5 ${scale.metaClass} font-medium text-[#52525B] dark:text-[#A1A1AA]`}>
            <BookOpen className="w-3.5 h-3.5 text-[#3730A3] dark:text-[#A5B4FC] shrink-0" aria-hidden="true" />
            <span>{showUncertaintyState ? 'Tentative Item · Verify' : 'Synced Item'}</span>
            {sparkState === 'flash' && (
              <span
                aria-live="polite"
                className="ml-1 inline-flex items-center rounded bg-[#059669] dark:bg-[#10B981] px-1.5 py-0.5 text-[10px] font-bold text-white dark:text-[#09090B]"
              >
                New
              </span>
            )}
          </div>
          <div
            className={`flex items-center gap-1 ${scale.metaClass} font-medium text-[#52525B] dark:text-[#A1A1AA] tabular-nums`}
          >
            <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <time dateTime={content.timestamp}>
              {new Date(content.timestamp).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              })}
            </time>
          </div>
        </div>
      )}
      </article>
    </div>
  );
});
