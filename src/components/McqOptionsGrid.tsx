import { useState } from 'react';
import { Check } from 'lucide-react';
import { isMatchingCorrectOption } from '../utils/companionAlerts';
import {
  arrangeOptionsForLayout,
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
  preferredLayout = 'horizontal-pairs',
  onLayoutChange,
  ariaLabel = 'Answer options',
  variant = 'scanner',
  optionTextClass,
  showCorrectBadge = false,
  uncertainBadge = false,
  showLayoutToggle = true,
}: McqOptionsGridProps) {
  const [overrideState, setOverrideState] = useState<OptionDisplayLayout | null>(null);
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
    cardOverrideLayout: overrideState,
  });

  const slots = arrangeOptionsForLayout(options, effectiveLayout);
  const isCompanion = variant === 'companion';
  const isHistory = variant === 'history';
  const isStacked = effectiveLayout === 'stacked';

  return (
    <div className="space-y-2" data-testid="mcq-options-container" data-layout={effectiveLayout}>
      {showLayoutToggle && options.length >= 2 && (
        <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px] text-[#71717A] px-0.5">
          <span className="font-medium text-[#71717A]">Options placement</span>
          <div className="inline-flex items-center gap-1 bg-[#F1F3F5] rounded-lg p-0.5">
            <button
              type="button"
              onClick={() => handleSelectLayout('horizontal-pairs')}
              aria-label="2 by 2 horizontal reading order layout"
              className={`px-2 py-0.5 rounded-md text-[11px] transition-colors whitespace-nowrap ${
                effectiveLayout === 'horizontal-pairs'
                  ? 'bg-white text-[#171717] font-semibold shadow-xs'
                  : 'text-[#71717A] hover:text-[#171717]'
              }`}
              title="A, B on row 1; C, D on row 2 (standard reading order)"
            >
              2×2 (A B / C D)
            </button>
            <button
              type="button"
              onClick={() => handleSelectLayout('stacked')}
              aria-label="Stacked single-column list layout"
              className={`px-2 py-0.5 rounded-md text-[11px] transition-colors whitespace-nowrap ${
                effectiveLayout === 'stacked'
                  ? 'bg-white text-[#171717] font-semibold shadow-xs'
                  : 'text-[#71717A] hover:text-[#171717]'
              }`}
              title="Single-column vertical stack (A, B, C, D)"
            >
              List
            </button>
            <button
              type="button"
              onClick={() => handleSelectLayout('vertical-pairs')}
              aria-label="2-column vertical pairs layout"
              className={`px-2 py-0.5 rounded-md text-[11px] transition-colors whitespace-nowrap ${
                effectiveLayout === 'vertical-pairs'
                  ? 'bg-white text-[#171717] font-semibold shadow-xs'
                  : 'text-[#71717A] hover:text-[#171717]'
              }`}
              title="A, B left column; C, D right column"
            >
              Columns
            </button>
          </div>
        </div>
      )}

      <ul
        aria-label={ariaLabel}
        data-option-layout={effectiveLayout}
        className={
          isStacked
            ? 'grid grid-cols-1 gap-2 items-stretch'
            : 'grid grid-cols-2 gap-2 items-stretch'
        }
      >
        {slots.map((slot) => {
          const isCorrect = isMatchingCorrectOption(
            slot.rawText,
            slot.index,
            correctOption,
            answer
          );
          const colClass = isStacked ? 'col-start-1' : COL_CLASS_MAP[slot.col];
          const rowClass = isStacked ? '' : (ROW_CLASS_MAP[slot.row] ?? '');

          const cardTone = isCorrect
            ? uncertainBadge
              ? 'border-2 border-[#D97706] dark:border-[#F59E0B] bg-[#FEF3C7] dark:bg-[#451A03] text-[#78350F] dark:text-[#FEF3C7] font-semibold'
              : isCompanion
                ? 'border-2 border-[#059669] dark:border-[#10B981] bg-[#DCFCE7] dark:bg-[#052E16] text-[#064E3B] dark:text-[#FAFAFA] font-semibold'
                : isHistory
                  ? 'border-[#16A34A]/45 bg-[#16A34A]/10 text-[#171717] font-medium'
                  : 'border-[#16A34A]/40 bg-[#16A34A]/10 text-[#171717] font-medium'
            : isCompanion
              ? 'border-[#CBD5E1] dark:border-[#3F3F46] bg-[#F8FAFC] dark:bg-[#18181B] text-[#09090B] dark:text-[#F4F4F5]'
              : isHistory
                ? 'border-[#E5E7EB] bg-white text-[#52525B]'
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
              data-uncertain={isCorrect && uncertainBadge ? 'true' : 'false'}
              className={`${colClass} ${rowClass} min-w-0 h-full rounded-xl px-3 py-2 border flex items-start justify-between gap-2 ${cardTone}`}
            >
              <span
                className={`${textSize} min-w-0 flex-1 whitespace-pre-line break-words [overflow-wrap:anywhere]`}
              >
                {slot.rawText}
              </span>
              {showCorrectBadge && isCorrect && (
                <span
                  className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-bold shrink-0 ${
                    uncertainBadge
                      ? 'bg-[#D97706] dark:bg-[#F59E0B] text-white dark:text-[#09090B]'
                      : 'bg-[#059669] dark:bg-[#10B981] text-white dark:text-[#09090B]'
                  }`}
                >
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
