import { useEffect, useState } from 'react';
import {
  AlertCircle,
  Loader2,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { PracticeResultRecord } from '../types/study';
import { buildSpokenAnswerPlan } from '../utils/speechTextFormatter';
import {
  DEFAULT_VOICE_SPEED,
  VOICE_SPEED_PRESETS,
  voiceAnswerService,
  type VoicePlaybackState,
  type VoicePlaybackStatus,
} from '../services/audio/voiceAnswerService';

interface VoiceAnswerPanelProps {
  result: PracticeResultRecord | null;
}

const STATUS_LABELS: Record<VoicePlaybackStatus, string> = {
  idle: 'Ready to speak',
  loading: 'Preparing voice',
  playing: 'Speaking answer',
  paused: 'Paused',
  stopped: 'Stopped',
  completed: 'Finished speaking',
  blocked: 'Tap to enable audio',
  unavailable: 'Voice unavailable',
  error: 'Playback error',
  skipped: 'Auto-audio skipped',
};

const PART_LABELS: Record<string, string> = {
  header: 'Question',
  option: 'Option',
  answer: 'Answer statement',
  time: 'Estimated time',
  explanation: 'Explanation',
};

export function VoiceAnswerPanel({ result }: VoiceAnswerPanelProps) {
  const [voiceState, setVoiceState] = useState<VoicePlaybackState>(() =>
    voiceAnswerService.getState()
  );
  const [draftVolume, setDraftVolume] = useState<number | null>(null);
  const [localReplayError, setLocalReplayError] = useState<string | null>(null);

  useEffect(() => {
    return voiceAnswerService.subscribe(setVoiceState);
  }, []);

  useEffect(() => {
    setLocalReplayError(null);
  }, [result?.id, result?.fingerprint]);

  if (!result) {
    return null;
  }

  const plan = buildSpokenAnswerPlan(result);
  const manualPlan = buildSpokenAnswerPlan(result, { allowIncomplete: true });
  const questionLabel = manualPlan.questionNumber
    ? `Question ${manualPlan.questionNumber}`
    : plan.questionNumber
      ? `Question ${plan.questionNumber}`
      : 'Practice Question';
  const optionLabel = manualPlan.optionLabel
    ? `Option ${manualPlan.optionLabel}`
    : plan.optionLabel
      ? `Option ${plan.optionLabel}`
      : null;
  const answerSummary = manualPlan.answerStatement || plan.answerStatement || result.answer;

  const status = voiceState.status;
  const isLoading = status === 'loading';
  const isPlaying = status === 'playing';
  const isPaused = status === 'paused';
  const isIssue =
    status === 'blocked' || status === 'unavailable' || status === 'error' || status === 'skipped';
  const hasSpeakableText = manualPlan.eligible && manualPlan.segments.length > 0;
  const canReplay = voiceState.supported && hasSpeakableText;

  const handleReplay = () => {
    setLocalReplayError(null);
    const outcome = voiceAnswerService.replay(result);
    if (!outcome.started && outcome.reason) {
      if (outcome.reason === 'unsupported') {
        setLocalReplayError('Speech playback is not supported in this browser.');
      } else if (outcome.reason === 'empty' || outcome.reason === 'ineligible') {
        setLocalReplayError('No speakable answer text is available for this question.');
      }
    }
  };

  const effectiveVolume =
    draftVolume !== null ? draftVolume : voiceState.muted ? 0 : voiceState.volume;
  const volumePct = Math.round(effectiveVolume * 100);
  const speedText = `${voiceState.speed.toFixed(2).replace(/\.00$/, '.0').replace(/(\.\d)0$/, '$1')}×`;
  const isDefaultSpeed = Math.abs(voiceState.speed - DEFAULT_VOICE_SPEED) < 0.01;
  const activePartLabel =
    isPlaying && voiceState.currentPart ? PART_LABELS[voiceState.currentPart] ?? null : null;
  const displayError = localReplayError || voiceState.errorMessage;

  return (
    <section
      aria-label="Automatic voice answer playback"
      data-testid="voice-answer-panel"
      data-voice-status={status}
      className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-3.5 sm:p-4 space-y-3"
    >
      {/* Top Status & Primary Playback Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className={`w-8 h-8 rounded-lg border flex items-center justify-center shrink-0 ${
              isPlaying || isLoading
                ? 'border-[#6D5DFB]/40 bg-[#6D5DFB] text-white'
                : isIssue
                  ? 'border-amber-300 bg-amber-50 text-amber-700'
                  : 'border-[#E5E7EB] bg-white text-[#171717]'
            }`}
          >
            {isLoading ? (
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
            ) : isIssue ? (
              <AlertCircle className="w-4 h-4" aria-hidden="true" />
            ) : voiceState.muted || effectiveVolume === 0 ? (
              <VolumeX className="w-4 h-4" aria-hidden="true" />
            ) : (
              <Volume2 className="w-4 h-4" aria-hidden="true" />
            )}
          </div>

          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {isPlaying && (
                <span
                  aria-hidden="true"
                  className="inline-block w-2 h-2 rounded-full bg-[#6D5DFB] animate-pulse shrink-0"
                />
              )}
              <span
                data-testid="voice-status-text"
                role="status"
                aria-live="polite"
                className={`font-semibold ${
                  isPlaying || isLoading
                    ? 'text-[#6D5DFB]'
                    : isIssue
                      ? 'text-amber-800'
                      : 'text-[#171717]'
                }`}
              >
                {STATUS_LABELS[status]}
              </span>
              {activePartLabel && (
                <>
                  <span aria-hidden="true" className="text-[#D4D4D8]">·</span>
                  <span className="text-[#52525B]">{activePartLabel}</span>
                </>
              )}
              <span aria-hidden="true" className="text-[#D4D4D8]">·</span>
              <span className="font-mono-tabular text-[#52525B]">
                {speedText}
                {isDefaultSpeed ? ' default' : ''}
              </span>
              {voiceState.repeatEnabled && isPlaying && (
                <>
                  <span aria-hidden="true" className="text-[#D4D4D8]">·</span>
                  <span data-testid="voice-repeat-status" className="text-[#6D5DFB] font-medium">
                    Repeating{voiceState.repeatCount > 0 ? ` (${voiceState.repeatCount + 1})` : ''}
                  </span>
                </>
              )}
            </div>

            <p className="text-[11px] text-[#52525B] truncate">
              {questionLabel}
              {optionLabel ? ` · ${optionLabel}` : ''}
              {voiceState.voiceName ? ` · ${voiceState.voiceName}` : ''}
            </p>
          </div>
        </div>

        {/* Transport Actions */}
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {isPlaying ? (
            <button
              type="button"
              data-audio-control="true"
              data-testid="voice-pause-btn"
              onClick={() => voiceAnswerService.pause()}
              disabled={!canReplay}
              className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E5E7EB] bg-white hover:bg-[#EFEFF2] disabled:opacity-45 text-xs font-medium text-[#171717] transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6D5DFB]"
            >
              <Pause className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Pause</span>
            </button>
          ) : isPaused ? (
            <button
              type="button"
              data-audio-control="true"
              data-testid="voice-resume-btn"
              onClick={() => voiceAnswerService.resume()}
              disabled={!canReplay}
              className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#6D5DFB] hover:bg-[#5B4CE6] disabled:opacity-45 text-xs font-semibold text-white transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6D5DFB]"
            >
              <Play className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Resume</span>
            </button>
          ) : (
            <button
              type="button"
              data-audio-control="true"
              data-testid="voice-play-main-btn"
              onClick={handleReplay}
              disabled={!canReplay || isLoading}
              className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#6D5DFB] hover:bg-[#5B4CE6] disabled:opacity-45 text-xs font-semibold text-white transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6D5DFB]"
            >
              {isLoading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" aria-hidden="true" />
              ) : status === 'completed' || status === 'stopped' || status === 'error' ? (
                <RotateCcw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <Play className="w-3.5 h-3.5 fill-current shrink-0" aria-hidden="true" />
              )}
              <span>
                {isLoading
                  ? 'Loading...'
                  : status === 'completed' || status === 'stopped' || status === 'error'
                    ? 'Replay'
                    : 'Play Audio'}
              </span>
            </button>
          )}

          {(isPlaying || isPaused) && (
            <button
              type="button"
              data-audio-control="true"
              data-testid="voice-replay-btn"
              onClick={handleReplay}
              disabled={!canReplay}
              aria-label="Replay answer"
              className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#E5E7EB] bg-white hover:bg-[#EFEFF2] disabled:opacity-45 text-xs font-medium text-[#171717] transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6D5DFB]"
            >
              <RotateCcw className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Replay</span>
            </button>
          )}

          <button
            type="button"
            data-audio-control="true"
            data-testid="voice-repeat-btn"
            onClick={() => voiceAnswerService.toggleRepeat()}
            aria-pressed={voiceState.repeatEnabled}
            aria-label={voiceState.repeatEnabled ? 'Turn off repeat until next answer' : 'Turn on repeat until next answer'}
            className={`min-h-[40px] inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6D5DFB] ${
              voiceState.repeatEnabled
                ? 'border-[#6D5DFB]/40 bg-[#6D5DFB]/10 text-[#6D5DFB] hover:bg-[#6D5DFB]/15'
                : 'border-[#E5E7EB] bg-white hover:bg-[#EFEFF2] text-[#52525B]'
            }`}
          >
            <Repeat className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{voiceState.repeatEnabled ? 'Repeat ON' : 'Repeat'}</span>
          </button>

          <button
            type="button"
            data-audio-control="true"
            data-testid="voice-stop-btn"
            onClick={() => voiceAnswerService.stop()}
            disabled={!isPlaying && !isPaused && !isLoading}
            className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#E5E7EB] bg-white hover:bg-[#EFEFF2] disabled:opacity-40 text-xs font-medium text-[#171717] transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6D5DFB]"
          >
            <Square className="w-3 h-3 fill-current shrink-0" aria-hidden="true" />
            <span>Stop</span>
          </button>
        </div>
      </div>

      {/* Spoken Question / Option / Answer Summary */}
      <div className="pt-2 border-t border-[#E5E7EB] flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs leading-snug">
        <span className="font-semibold text-[#171717] whitespace-nowrap">{questionLabel}</span>
        {optionLabel && (
          <>
            <span aria-hidden="true" className="text-[#D4D4D8]">·</span>
            <span className="font-semibold text-[#16A34A] whitespace-nowrap">{optionLabel}</span>
          </>
        )}
        <span aria-hidden="true" className="text-[#D4D4D8]">·</span>
        <span
          data-testid="voice-answer-summary"
          className="text-[#171717] break-words [overflow-wrap:anywhere]"
        >
          {answerSummary}
        </span>
      </div>

      {/* Speed Presets + Volume Control */}
      <div className="pt-2 border-t border-[#E5E7EB] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
        {/* Playback Speed Selector */}
        <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-1.5 min-w-0">
          <span className="text-[11px] font-medium text-[#52525B] mr-0.5 whitespace-nowrap">
            Speed
          </span>
          <div
            role="group"
            aria-label="Voice playback speed"
            className="grid grid-cols-2 sm:inline-flex items-center gap-0.5 rounded-lg border border-[#E5E7EB] bg-white p-0.5 w-full sm:w-auto"
          >
            {VOICE_SPEED_PRESETS.map((preset) => {
              const active = Math.abs(voiceState.speed - preset.rate) < 0.02;
              return (
                <button
                  key={preset.id}
                  type="button"
                  data-audio-control="true"
                  data-testid={`voice-speed-${preset.id}`}
                  aria-pressed={active}
                  onClick={() => voiceAnswerService.setSpeed(preset.rate)}
                  className={`min-h-[36px] sm:min-h-[34px] px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6D5DFB] ${
                    active
                      ? 'bg-[#6D5DFB] text-white font-semibold'
                      : 'text-[#52525B] hover:text-[#171717] hover:bg-[#F7F8FA]'
                  }`}
                >
                  {preset.label}{' '}
                  {Number.isInteger(preset.rate) ? preset.rate.toFixed(1) : preset.rate}×
                </button>
              );
            })}
          </div>
          {!isDefaultSpeed && (
            <button
              type="button"
              data-audio-control="true"
              data-testid="voice-speed-default"
              onClick={() => voiceAnswerService.setSpeed(DEFAULT_VOICE_SPEED)}
              className="min-h-[34px] px-2 py-1 rounded-md text-[11px] font-medium text-[#52525B] hover:text-[#171717] hover:bg-white transition-colors whitespace-nowrap shrink-0"
            >
              0.85× default
            </button>
          )}
        </div>

        {/* Volume Slider */}
        <div className="flex items-center gap-2 min-w-[160px] sm:max-w-[220px]">
          <button
            type="button"
            data-audio-control="true"
            data-testid="voice-mute-btn"
            onClick={() => voiceAnswerService.toggleMute()}
            aria-label={voiceState.muted || effectiveVolume === 0 ? 'Unmute audio' : 'Mute audio'}
            aria-pressed={voiceState.muted || effectiveVolume === 0}
            className="min-w-[36px] min-h-[36px] flex items-center justify-center rounded-lg border border-[#E5E7EB] bg-white hover:bg-[#EFEFF2] text-[#171717] transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6D5DFB]"
          >
            {voiceState.muted || effectiveVolume === 0 ? (
              <VolumeX className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </button>

          <input
            type="range"
            data-audio-control="true"
            data-testid="voice-volume-slider"
            min={0}
            max={1}
            step={0.05}
            value={effectiveVolume}
            onChange={(e) => {
              const nextVol = Number(e.target.value);
              if (isPlaying) {
                setDraftVolume(nextVol);
              } else {
                setDraftVolume(null);
                voiceAnswerService.setVolume(nextVol);
              }
            }}
            onPointerUp={() => {
              if (draftVolume !== null) {
                voiceAnswerService.setVolume(draftVolume);
                setDraftVolume(null);
              }
            }}
            onTouchEnd={() => {
              if (draftVolume !== null) {
                voiceAnswerService.setVolume(draftVolume);
                setDraftVolume(null);
              }
            }}
            onKeyUp={(e) => {
              voiceAnswerService.setVolume(Number((e.target as HTMLInputElement).value));
              setDraftVolume(null);
            }}
            onBlur={() => {
              if (draftVolume !== null) {
                voiceAnswerService.setVolume(draftVolume);
                setDraftVolume(null);
              }
            }}
            aria-label="Voice playback volume"
            aria-valuetext={`${volumePct} percent`}
            className="w-full h-6 accent-[#6D5DFB] cursor-pointer"
          />

          <span className="text-[11px] font-mono-tabular text-[#52525B] w-9 text-right shrink-0">
            {volumePct}%
          </span>
        </div>
      </div>

      {/* Blocked / Error / Skipped / Unsupported Message */}
      {displayError && (
        <div
          role={status === 'error' || localReplayError ? 'alert' : 'status'}
          data-testid="voice-error-banner"
          className={`rounded-lg border px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs ${
            status === 'unavailable' || status === 'skipped'
              ? 'border-[#E5E7EB] bg-white text-[#52525B]'
              : 'border-amber-200 bg-amber-50 text-amber-900'
          }`}
        >
          <span className="leading-snug">{displayError}</span>
          {canReplay && status === 'blocked' && (
            <button
              type="button"
              data-audio-control="true"
              onClick={handleReplay}
              className="min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-[#6D5DFB] hover:bg-[#5B4CE6] text-[11px] font-semibold text-white whitespace-nowrap shrink-0"
            >
              <Play className="w-3 h-3 fill-current" aria-hidden="true" />
              <span>Play Audio</span>
            </button>
          )}
          {canReplay && (status === 'error' || status === 'skipped' || localReplayError) && (
            <button
              type="button"
              data-audio-control="true"
              onClick={handleReplay}
              className="min-h-[34px] inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-amber-300 bg-white hover:bg-amber-100 text-[11px] font-semibold text-amber-900 whitespace-nowrap shrink-0"
            >
              <RotateCcw className="w-3 h-3" aria-hidden="true" />
              <span>Try Replay</span>
            </button>
          )}
        </div>
      )}
    </section>
  );
}
