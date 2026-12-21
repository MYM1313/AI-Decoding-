import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  ChevronDown,
  ChevronUp,
  Clock,
  CloudDownload,
  Download,
  Loader2,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import type { PracticeResultRecord } from '../types/study';
import type { SyncedStudyItemRecord } from '../types/companion';
import {
  fetchSupabaseHistory,
  type HistoryRetrievalLimit,
} from '../services/supabase/supabaseHistoryService';
import { compareHistoryRecordsDesc } from '../services/storage/indexedDbAdapter';
import { McqOptionsGrid } from './McqOptionsGrid';

interface HistoryViewProps {
  items: PracticeResultRecord[];
  initialExpandedId?: string | null;
  onDeleteItem: (id: string) => void;
  onClearAll: () => void;
  onStartScanning: () => void;
}

export function HistoryView({
  items,
  initialExpandedId = null,
  onDeleteItem,
  onClearAll,
  onStartScanning,
}: HistoryViewProps) {
  const [query, setQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(initialExpandedId);

  useEffect(() => {
    if (initialExpandedId) {
      setExpandedId(initialExpandedId);
    }
  }, [initialExpandedId]);

  // Manual Supabase Retrieval State
  const [limitOption, setLimitOption] = useState<HistoryRetrievalLimit>(20);
  const [supabaseItems, setSupabaseItems] = useState<SyncedStudyItemRecord[] | null>(null);
  const [retrieving, setRetrieving] = useState(false);
  const [retrievalError, setRetrievalError] = useState<string | null>(null);
  const [retrievedAt, setRetrievedAt] = useState<string | null>(null);
  const pullSeqRef = useRef(0);

  const handlePullFromSupabase = async () => {
    const seq = ++pullSeqRef.current;
    setRetrieving(true);
    setRetrievalError(null);

    try {
      const result = await fetchSupabaseHistory(limitOption);
      if (seq !== pullSeqRef.current) return;
      setSupabaseItems(result.items);
      setRetrievedAt(result.retrievedAt);
    } catch (err: unknown) {
      if (seq !== pullSeqRef.current) return;
      setRetrievalError(
        err instanceof Error ? err.message : 'Failed to retrieve history from Supabase.'
      );
    } finally {
      if (seq === pullSeqRef.current) {
        setRetrieving(false);
      }
    }
  };

  const handleDownloadPulledHistory = () => {
    if (!displayedItems.length) return;
    const exportPayload = {
      source: supabaseItems !== null ? 'Supabase Cloud Pull' : 'Local History',
      pulledAt: new Date().toISOString(),
      totalQuestions: displayedItems.length,
      questions: displayedItems.map((item, idx) => ({
        number: idx + 1,
        question: item.question,
        options: item.options,
        correctOption: item.correctOption,
        answer: item.answer,
      })),
    };
    const blob = new Blob([JSON.stringify(exportPayload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `study_questions_export_${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const displayedItems = useMemo(() => {
    let rawItems: PracticeResultRecord[] = [];
    if (supabaseItems !== null) {
      rawItems = supabaseItems.map((si): PracticeResultRecord => ({
        id: si.id,
        fingerprint: si.clientItemId || si.id,
        question: si.question,
        options: si.options,
        correctOption: si.correctOption || 'N/A',
        answer: si.answer || 'No recorded answer',
        explanation: si.explanation || 'No explanation recorded.',
        confidence: si.confidence ?? 1,
        processingDurationMs: 0,
        timestamp: si.occurredAt || si.createdAt,
        isIncomplete: false,
      }));
    } else {
      rawItems = [...items].sort(compareHistoryRecordsDesc);
    }

    // Avoid duplication of question if it is in a streak (consecutive identical questions)
    const deduped: PracticeResultRecord[] = [];
    let lastQKey = '';
    for (const item of rawItems) {
      const qKey = item.question.trim().toLowerCase().replace(/\s+/g, ' ');
      if (qKey !== lastQKey || deduped.length === 0) {
        deduped.push(item);
        lastQKey = qKey;
      }
    }
    return deduped;
  }, [supabaseItems, items]);

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return displayedItems;
    return displayedItems.filter(
      (item) =>
        item.question.toLowerCase().includes(q) ||
        item.answer.toLowerCase().includes(q) ||
        item.explanation.toLowerCase().includes(q) ||
        item.options.some((o) => o.toLowerCase().includes(q))
    );
  }, [displayedItems, query]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-semibold text-[#171717]">Practice History</h1>
          <p className="text-sm text-[#52525B] mt-0.5 tabular-nums">
            {supabaseItems !== null
              ? `${supabaseItems.length} records retrieved from Supabase`
              : `${items.length} completed ${items.length === 1 ? 'analysis' : 'analyses'} saved locally`}
          </p>
        </div>

        <div className="flex items-center gap-2">
          {supabaseItems !== null && (
            <button
              type="button"
              onClick={() => {
                pullSeqRef.current += 1;
                setRetrieving(false);
                setSupabaseItems(null);
                setRetrievalError(null);
                setRetrievedAt(null);
              }}
              className="min-h-[40px] px-3 py-2 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-xs font-medium text-[#52525B] transition-colors whitespace-nowrap"
            >
              Show Local History
            </button>
          )}

          {items.length > 0 && supabaseItems === null && (
            <button
              type="button"
              onClick={onClearAll}
              className="min-h-[40px] px-3.5 py-2 rounded-xl border border-[#E5E7EB] bg-white hover:bg-rose-50 text-xs font-medium text-rose-600 transition-colors whitespace-nowrap"
            >
              Clear Local
            </button>
          )}
        </div>
      </div>

      {/* Manual Supabase Retrieval Panel */}
      <section
        aria-labelledby="supabase-retrieval-heading"
        className="rounded-2xl border border-[#CBD5E1] bg-[#F8FAFC] p-4 sm:p-5 space-y-4 shadow-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1">
            <h2 id="supabase-retrieval-heading" className="text-sm font-semibold text-[#09090B]">
              Supabase Cloud Retrieval
            </h2>
            <p className="text-xs text-[#52525B]">
              Fetch historical practice sessions securely from Supabase on demand. No automatic background polling.
            </p>
          </div>

          {retrievedAt && (
            <div className="text-right text-[11px] text-[#737373] tabular-nums">
              Last retrieved: {new Date(retrievedAt).toLocaleTimeString()}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3 pt-1">
          <div className="flex items-center gap-2">
            <label htmlFor="history-limit-select" className="text-xs font-medium text-[#52525B]">
              Limit:
            </label>
            <select
              id="history-limit-select"
              value={limitOption}
              onChange={(e) => {
                const val = e.target.value;
                setLimitOption(val === 'all' ? 'all' : (Number(val) as HistoryRetrievalLimit));
              }}
              disabled={retrieving}
              className="min-h-[38px] rounded-xl border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs font-medium text-[#09090B] focus:outline-none focus:ring-2 focus:ring-[#3730A3]/40 disabled:opacity-50"
            >
              <option value={5}>Last 5 records</option>
              <option value={10}>Last 10 records</option>
              <option value={20}>Last 20 records (Default)</option>
              <option value={50}>Last 50 records</option>
              <option value={100}>Last 100 records</option>
              <option value="all">All records</option>
            </select>
          </div>

          <button
            type="button"
            disabled={retrieving}
            onClick={() => void handlePullFromSupabase()}
            className="min-h-[40px] inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-[#3730A3] hover:bg-[#312E81] disabled:opacity-50 text-white text-xs font-semibold transition-colors shadow-xs"
          >
            {retrieving ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                <span>Pulling from Supabase...</span>
              </>
            ) : (
              <>
                <CloudDownload className="w-4 h-4" aria-hidden="true" />
                <span>Pull from Supabase</span>
              </>
            )}
          </button>

          {displayedItems.length > 0 && (
            <button
              type="button"
              disabled={retrieving}
              onClick={handleDownloadPulledHistory}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-[#CBD5E1] bg-white hover:bg-[#F8FAFC] disabled:opacity-50 text-xs font-medium text-[#171717] transition-colors shadow-xs whitespace-nowrap"
            >
              <Download className="w-4 h-4 text-[#3730A3]" aria-hidden="true" />
              <span>Download All ({displayedItems.length})</span>
            </button>
          )}
        </div>

        {retrievalError && (
          <div
            role="alert"
            className="rounded-xl border border-rose-200 bg-rose-50 p-3.5 flex items-start justify-between gap-3 text-xs text-rose-700"
          >
            <div className="flex items-start gap-2 leading-relaxed">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{retrievalError}</span>
            </div>
            <button
              type="button"
              onClick={() => void handlePullFromSupabase()}
              className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-rose-200 bg-white hover:bg-rose-100 text-[11px] font-medium text-rose-700"
            >
              <RefreshCw className="w-3 h-3" aria-hidden="true" />
              Retry
            </button>
          </div>
        )}
      </section>

      {displayedItems.length > 0 && (
        <div className="relative">
          <Search
            className="w-4 h-4 text-[#737373] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="search"
            aria-label="Search practice history"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search questions, options, or answers..."
            className="w-full min-h-[44px] rounded-xl border border-[#E5E7EB] bg-white pl-10 pr-4 py-2 text-sm text-[#171717] placeholder:text-[#737373] focus:outline-none focus:ring-2 focus:ring-[#6D5DFB]/40"
          />
        </div>
      )}

      {displayedItems.length === 0 ? (
        <div className="rounded-2xl border border-[#E5E7EB] bg-[#F7F8FA] p-8 text-center space-y-3">
          <div className="mx-auto w-11 h-11 rounded-xl bg-white border border-[#E5E7EB] flex items-center justify-center text-[#737373]">
            <BookOpen className="w-5 h-5" aria-hidden="true" />
          </div>
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-[#171717]">
              {supabaseItems !== null ? 'No records returned from Supabase' : 'No practice history yet'}
            </h2>
            <p className="text-sm text-[#52525B] max-w-sm mx-auto">
              {supabaseItems !== null
                ? 'Your query returned no synced items for the selected limit.'
                : 'Completed question analyses are stored automatically in your browser or can be pulled from Supabase above.'}
            </p>
          </div>
          {supabaseItems === null && (
            <button
              type="button"
              onClick={onStartScanning}
              className="min-h-[44px] inline-flex items-center justify-center px-5 py-2.5 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] text-white text-sm font-medium transition-colors"
            >
              START SCANNING
            </button>
          )}
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="rounded-2xl border border-[#E5E7EB] bg-[#F7F8FA] p-6 text-center text-sm text-[#52525B]">
          No saved questions match &ldquo;{query}&rdquo;.
        </div>
      ) : (
        <div className="rounded-2xl border border-[#E5E7EB] bg-white divide-y divide-[#E5E7EB]">
          {filteredItems.map((item) => {
            const expanded = expandedId === item.id;
            const dateLabel = new Date(item.timestamp).toLocaleString(undefined, {
              month: 'short',
              day: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
            });
            const confidencePct = Math.round(item.confidence * 100);

            return (
              <div key={item.id} className="p-4 space-y-3">
                <div className="flex items-start gap-2">
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() => setExpandedId(expanded ? null : item.id)}
                    className="flex-1 min-w-0 text-left space-y-1.5"
                  >
                    <p className="text-sm font-medium text-[#171717] leading-snug whitespace-pre-wrap">
                      {item.question}
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-[#52525B] tabular-nums">
                      <span className="font-medium text-[#16A34A]">
                        {item.correctOption !== 'N/A'
                          ? `Option ${item.correctOption}: ${item.answer}`
                          : item.answer}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{confidencePct}% confidence</span>
                      <span aria-hidden="true">·</span>
                      <span className="inline-flex items-center gap-1">
                        <Clock className="w-3 h-3" aria-hidden="true" />
                        {item.processingDurationMs} ms
                      </span>
                      {item.apiKeyLabel && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span
                            className="px-1.5 py-0.5 rounded border border-[#E5E7EB] bg-[#F7F8FA] text-[10px] font-mono font-semibold uppercase tracking-wide text-[#52525B]"
                            title={item.modelUsed ? `Model: ${item.modelUsed}` : undefined}
                          >
                            {item.apiKeyLabel}
                          </span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span>{dateLabel}</span>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setExpandedId(expanded ? null : item.id)}
                    aria-label={expanded ? 'Collapse details' : 'Expand details'}
                    className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-[#737373] hover:text-[#171717] hover:bg-[#F7F8FA] transition-colors"
                  >
                    {expanded ? (
                      <ChevronUp className="w-4 h-4" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="w-4 h-4" aria-hidden="true" />
                    )}
                  </button>

                  {supabaseItems === null && (
                    <button
                      type="button"
                      onClick={() => onDeleteItem(item.id)}
                      aria-label={`Delete "${item.question.slice(0, 32)}"`}
                      className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-[#737373] hover:text-rose-600 hover:bg-rose-50 transition-colors"
                    >
                      <Trash2 className="w-4 h-4" aria-hidden="true" />
                    </button>
                  )}
                </div>

                {expanded && (
                  <div className="rounded-xl bg-[#F7F8FA] border border-[#E5E7EB] p-4 space-y-3">
                    {(item.isIncomplete || item.ambiguity) && (
                      <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                        {item.ambiguity || 'Marked as incomplete OCR during scanning.'}
                      </div>
                    )}
                    {item.options.length > 0 && (
                      <McqOptionsGrid
                        options={item.options}
                        correctOption={item.correctOption}
                        answer={item.answer}
                        ariaLabel="Recorded answer options"
                        variant="history"
                        showCorrectBadge
                        uncertainBadge={Boolean(
                          item.isIncomplete ||
                            item.ambiguity ||
                            item.confidence <= 0.55 ||
                            item.verification?.abstained
                        )}
                      />
                    )}
                    {item.explanation?.trim() ? (
                      <div className="space-y-1">
                        <p className="text-xs font-medium text-[#52525B]">Explanation</p>
                        <p className="text-sm text-[#171717] leading-relaxed whitespace-pre-wrap">{item.explanation}</p>
                      </div>
                    ) : null}
                    {item.recognizedText && item.recognizedText.trim() !== item.question.trim() && (
                      <div className="space-y-1">
                        <p className="text-[11px] font-medium text-[#737373]">Raw OCR Text</p>
                        <pre className="text-[11px] text-[#52525B] whitespace-pre-wrap font-sans bg-white border border-[#E5E7EB] rounded-lg p-2.5">
                          {item.recognizedText}
                        </pre>
                      </div>
                    )}
                    {item.savedImageDataUrl && (
                      <img
                        src={item.savedImageDataUrl}
                        alt="Saved practice question frame"
                        referrerPolicy="no-referrer"
                        className="max-h-48 rounded-lg border border-[#E5E7EB] object-contain"
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
