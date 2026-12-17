import { useEffect, useState } from 'react';
import { Check, Columns2, Rows2 } from 'lucide-react';
import { isMatchingCorrectOption } from '../utils/companionAlerts';
import {
  arrangeOptionsForLayout,
  hasExplicitOptionLabels,
  resolveEffectiveOptionLayout,
  type OptionDisplayLayout,
} from '../utils/optionLayout';

interface McqOptionsGridProps {
  options: string[];
  correctOption?: string;
  answer?: string;
  preferredLayout?: OptionDisplayLayout;
  onLayoutChange?: (layout: OptionDisplayLayout) => void;
  ariaLabel?: string;
  variant?: 'scanner' | 'companion' | 'history' | 'compact';
  optionTextClass?: string;
  showCorrectBadge?: boolean;
  uncertainBadge?: boolean;
  showLayoutToggle?: boolean;
}

const COL_CLASS_MAP: Record<1 | 2, string> = {
  1: 'col-start-1',
  2: 'col-start-2',
};

const ROW_CLASS_MAP: Record<number, string> = {
  1: 'row-start-1',
  2: 'row-start-2',
  3: 'row-start-3',
};

export function McqOptionsGrid({
  options,
  correctOption,
  answer,
  preferredLayout = 'vertical-pairs',
  onLayoutChange,
  ariaLabel = 'Answer options',
  variant = 'scanner',
  optionTextClass,
  showCorrectBadge = false,
  uncertainBadge = false,
  showLayoutToggle = true,
}: McqOptionsGridProps) {
  const cardOverride = undefined;
  const setCardOverride = (_layout: OptionDisplayLayout | null) => {
    // Persistent user override stored or handled via state
  };
  const [overrideState, setOverrideState] = useState<OptionDisplayLayout | null>(null);
  const effectiveOverride = overrideState;
  const handleSelectLayout = (next: OptionDisplayLayout) => {
    setOverrideState(next);
    onLayoutChange?.(next);
  };

  if (options.length === 0) {
    return null;
  }

  const effectiveLayout = resolveEffectiveOptionLayout({
    options,
    preferredLayout,
    cardOverrideLayout: effectiveOverride,
  });

  const slots = arrangeOptionsForLayout(options, effectiveLayout);
  const unlabeledDefault = !hasExplicitOptionLabels(options);
  const isCompanion = variant === 'companion';
  const isHistory = variant === 'history';

  return (
    <div className="space-y-2" data-testid="mcq-options-container" data-layout={effectiveLayout}>
      {showLayoutToggle && options.length >= 2 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span
            className={`text-[11px] font-medium ${
              isCompanion
                ? 'text-[#52525B] dark:text-[#A1A1AA]'
                : 'text-[#52525B]'
            }`}
          >
            {effectiveLayout === 'vertical-pairs'
              ? 'Layout 1 · Vertical pairs'
              : 'Layout 2 · Horizontal pairs'}
            {unlabeledDefault && cardOverride === null ? ' (default)' : ''}
          </span>

          <div
            role="group"
            aria-label="Multiple-choice option layout"
            className={`inline-flex items-center rounded-lg border p-0.5 ${
              isCompanion
                ? 'border-[#CBD5E1] dark:border-[#3F3F46] bg-[#F8FAFC] dark:bg-[#18181B]'
                : 'border-[#E5E7EB] bg-[#F7F8FA]'
            }`}
          >
            <button
              type="button"
              data-testid="layout-btn-vertical"
              aria-pressed={effectiveLayout === 'vertical-pairs'}
              onClick={() => handleSelectLayout('vertical-pairs')}
              className={`min-h-[28px] inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                effectiveLayout === 'vertical-pairs'
                  ? isCompanion
                    ? 'bg-[#3730A3] text-white'
                    : 'bg-[#6D5DFB] text-white'
                  : isCompanion
                    ? 'text-[#3F3F46] dark:text-[#D4D4D8] hover:bg-white dark:hover:bg-[#27272A]'
                    : 'text-[#52525B] hover:bg-white'
              }`}
              title="Layout 1: A top-left, B below A, C right of A, D below C"
            >
              <Columns2 className="w-3 h-3 shrink-0" aria-hidden="true" />
              <span>Vertical</span>
            </button>
            <button
              type="button"
              data-testid="layout-btn-horizontal"
              aria-pressed={effectiveLayout === 'horizontal-pairs'}
              onClick={() => handleSelectLayout('horizontal-pairs')}
              className={`min-h-[28px] inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                effectiveLayout === 'horizontal-pairs'
                  ? isCompanion
                    ? 'bg-[#3730A3] text-white'
                    : 'bg-[#6D5DFB] text-white'
                  : isCompanion
                    ? 'text-[#3F3F46] dark:text-[#D4D4D8] hover:bg-white dark:hover:bg-[#27272A]'
                    : 'text-[#52525B] hover:bg-white'
              }`}
              title="Layout 2: A top-left, B right of A, C below A, D below B"
            >
              <Rows2 className="w-3 h-3 shrink-0" aria-hidden="true" />
              <span>Horizontal</span>
            </button>
          </div>
        </div>
      )}

      <ul
        aria-label={ariaLabel}
        data-option-layout={effectiveLayout}
        className="grid grid-cols-2 gap-2 items-stretch"
      >
        {slots.map((slot) => {
          const isCorrect = isMatchingCorrectOption(
            slot.rawText,
            slot.index,
            correctOption,
            answer
          );
          const colClass = COL_CLASS_MAP[slot.col];
          const rowClass = ROW_CLASS_MAP[slot.row] ?? '';

          const cardTone = isCompanion
            ? isCorrect
              ? 'border-2 border-[#059669] dark:border-[#10B981] bg-[#DCFCE7] dark:bg-[#052E16] text-[#064E3B] dark:text-[#FAFAFA] font-semibold'
              : 'border-[#CBD5E1] dark:border-[#3F3F46] bg-[#F8FAFC] dark:bg-[#18181B] text-[#09090B] dark:text-[#F4F4F5]'
            : isHistory
              ? isCorrect
                ? 'border-[#16A34A]/45 bg-[#16A34A]/10 text-[#171717] font-medium'
                : 'border-[#E5E7EB] bg-white text-[#52525B]'
              : isCorrect
                ? 'border-[#16A34A]/40 bg-[#16A34A]/10 text-[#171717] font-medium'
                : 'border-[#E5E7EB] bg-[#F7F8FA] text-[#52525B]';

          const textSize =
            optionTextClass ??
            (isHistory || variant === 'compact'
              ? 'text-xs leading-snug'
              : 'text-xs sm:text-sm leading-snug');

          return (
            <li
              key={`${slot.index}-${slot.slotId}`}
              data-option-index={slot.index}
              data-option-label={slot.sourceLabel ?? ''}
              data-layout-slot={slot.slotId}
              data-correct={isCorrect ? 'true' : 'false'}
              className={`${colClass} ${rowClass} min-w-0 h-full rounded-xl px-3 py-2 border flex items-start justify-between gap-2 ${cardTone}`}
            >
              <span
                className={`${textSize} min-w-0 flex-1 whitespace-pre-line break-words [overflow-wrap:anywhere]`}
              >
                {slot.rawText}
              </span>
              {showCorrectBadge && isCorrect && (
                <span className="inline-flex items-center gap-1 rounded bg-[#059669] dark:bg-[#10B981] px-1.5 py-0.5 text-[11px] font-bold text-white dark:text-[#09090B] shrink-0">
                  <Check className="w-3 h-3 shrink-0" aria-hidden="true" />
                  <span>{uncertainBadge ? 'Possible' : 'Correct'}</span>
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
