import { useCallback, useEffect, useRef, useState } from 'react';
import { Play, RotateCcw, Square, Trash2, Volume2 } from 'lucide-react';
import {
  clearAudioDiagnosticLogs,
  recordAudioDiagnostic,
  subscribeAudioDiagnosticLogs,
  type AudioDiagnosticEntry,
} from '../services/audio/audioDiagnostics';
import { selectPreferredEnglishVoice } from '../services/audio/voiceAnswerService';

const TEST_PHRASE =
  'Audio playback test. One, two, three. This is a complete speech test.';
const SPEED_OPTIONS = [0.75, 0.85, 1.0, 1.25, 1.5] as const;

type TestStatus = 'idle' | 'playing' | 'stopped' | 'completed' | 'error';

interface BrowserVoiceInfo {
  name: string;
  lang: string;
  localService: boolean;
  default: boolean;
}

function readBrowserVoices(): BrowserVoiceInfo[] {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    return [];
  }
  try {
    return window.speechSynthesis.getVoices().map((v) => ({
      name: v.name,
      lang: v.lang,
      localService: Boolean(v.localService),
      default: Boolean(v.default),
    }));
  } catch {
    return [];
  }
}

export function AudioDiagnosticTestPanel() {
  const [voices, setVoices] = useState<BrowserVoiceInfo[]>(() => readBrowserVoices());
  const [selectedVoice, setSelectedVoice] = useState<string>(
    () => selectPreferredEnglishVoice(readBrowserVoices())?.name ?? ''
  );
  const [speed, setSpeed] = useState<number>(1.0);
  const [status, setStatus] = useState<TestStatus>('idle');
  const [lastError, setLastError] = useState<string | null>(null);
  const [logs, setLogs] = useState<AudioDiagnosticEntry[]>([]);
  const [showLogs, setShowLogs] = useState(false);

  const activeUtteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const runTokenRef = useRef(0);

  const speechSynthSupported =
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof window.SpeechSynthesisUtterance === 'function';

  useEffect(() => {
    const unsubscribe = subscribeAudioDiagnosticLogs(setLogs);
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (!speechSynthSupported) return;
    const syncVoices = () => {
      const list = readBrowserVoices();
      setVoices(list);
      setSelectedVoice((prev) => {
        if (prev && list.some((v) => v.name === prev)) return prev;
        return selectPreferredEnglishVoice(list)?.name ?? '';
      });
      if (list.length > 0) {
        recordAudioDiagnostic(
          'audio-voice-ready',
          { mode: 'synth', voiceCount: list.length },
          'standalone-test'
        );
      }
    };
    syncVoices();
    try {
      window.speechSynthesis.addEventListener('voiceschanged', syncVoices);
      return () => {
        window.speechSynthesis.removeEventListener('voiceschanged', syncVoices);
      };
    } catch {
      return undefined;
    }
  }, [speechSynthSupported]);

  const stopPlayback = useCallback((reason = 'user-stop') => {
    runTokenRef.current += 1;
    let cancelled = false;

    if (activeUtteranceRef.current) {
      cancelled = true;
      activeUtteranceRef.current.onstart = null;
      activeUtteranceRef.current.onend = null;
      activeUtteranceRef.current.onerror = null;
      activeUtteranceRef.current = null;
    }

    if (speechSynthSupported && (window.speechSynthesis.speaking || window.speechSynthesis.pending)) {
      cancelled = true;
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore cancel errors
      }
    }

    if (cancelled) {
      recordAudioDiagnostic('audio-playback-cancelled', { reason }, 'standalone-test');
    }
  }, [speechSynthSupported]);

  useEffect(() => {
    return () => {
      stopPlayback('unmount');
    };
  }, [stopPlayback]);

  const runBrowserSynthTest = (token: number) => {
    if (!speechSynthSupported) {
      const msg = 'Browser SpeechSynthesis API is not supported in this browser.';
      setLastError(msg);
      setStatus('error');
      recordAudioDiagnostic(
        'audio-playback-error',
        {
          errorName: 'UnsupportedAPI',
          errorMessage: msg,
          playbackState: 'error',
          voiceAvailable: false,
          isTextEmpty: false,
          browserSupported: false,
        },
        'standalone-test'
      );
      return;
    }

    const utterance = new window.SpeechSynthesisUtterance(TEST_PHRASE);
    const availableVoices = window.speechSynthesis.getVoices();
    const matched = availableVoices.find((v) => v.name === selectedVoice) ?? null;
    if (matched) {
      utterance.voice = matched;
      utterance.lang = matched.lang;
    } else {
      utterance.lang = 'en-US';
    }
    utterance.rate = speed;
    utterance.pitch = 1.0;
    utterance.volume = 1.0;

    recordAudioDiagnostic(
      availableVoices.length > 0 ? 'audio-voice-ready' : 'audio-voice-loading',
      {
        mode: 'synth',
        voiceCount: availableVoices.length,
        selectedVoice: matched?.name ?? 'system-default',
      },
      'standalone-test'
    );

    utterance.onstart = () => {
      if (token !== runTokenRef.current) return;
      setStatus('playing');
      setLastError(null);
      recordAudioDiagnostic(
        'audio-playback-start',
        { mode: 'synth', voice: matched?.name ?? 'system-default', rate: speed },
        'standalone-test'
      );
    };

    utterance.onend = () => {
      if (token !== runTokenRef.current) return;
      activeUtteranceRef.current = null;
      setStatus('completed');
      recordAudioDiagnostic('audio-playback-end', { mode: 'synth' }, 'standalone-test');
    };

    utterance.onerror = (ev) => {
      if (token !== runTokenRef.current) return;
      activeUtteranceRef.current = null;
      const errCode = ev.error || 'unknown';
      if (errCode === 'canceled' || errCode === 'interrupted') {
        recordAudioDiagnostic('audio-playback-cancelled', { mode: 'synth', reason: errCode }, 'standalone-test');
        return;
      }
      const msg = `Browser speech error: ${errCode}`;
      setLastError(msg);
      setStatus('error');
      recordAudioDiagnostic(
        'audio-playback-error',
        {
          errorName: 'SpeechSynthesisErrorEvent',
          errorMessage: msg,
          playbackState: 'error',
          voiceAvailable: availableVoices.length > 0,
          isTextEmpty: false,
          browserSupported: speechSynthSupported,
        },
        'standalone-test'
      );
    };

    activeUtteranceRef.current = utterance;
    setStatus('playing');
    try {
      if (window.speechSynthesis.paused) {
        window.speechSynthesis.resume();
      }
      window.speechSynthesis.speak(utterance);
    } catch (err) {
      activeUtteranceRef.current = null;
      const msg = err instanceof Error ? err.message : 'Unable to start speech synthesis.';
      setLastError(msg);
      setStatus('error');
      recordAudioDiagnostic(
        'audio-playback-error',
        {
          errorName: err instanceof Error ? err.name : 'SpeechError',
          errorMessage: msg,
          playbackState: 'error',
          voiceAvailable: availableVoices.length > 0,
          isTextEmpty: false,
          browserSupported: speechSynthSupported,
        },
        'standalone-test'
      );
    }
  };

  const startTest = (isReplay: boolean) => {
    stopPlayback(isReplay ? 'replay' : 'restart');
    setLastError(null);
    const token = runTokenRef.current;

    if (isReplay) {
      recordAudioDiagnostic('audio-replay-clicked', { selectedVoice, speed }, 'standalone-test');
    }
    recordAudioDiagnostic(
      'audio-request-created',
      { trigger: isReplay ? 'replay' : 'start', selectedVoice: selectedVoice || 'system-default', speed },
      'standalone-test'
    );
    recordAudioDiagnostic(
      'audio-text-received',
      { textLength: TEST_PHRASE.length, eligible: true },
      'standalone-test'
    );

    runBrowserSynthTest(token);
  };

  const handleStop = () => {
    stopPlayback('user-stop');
    setStatus('stopped');
  };

  return (
    <section
      aria-label="Standalone audio playback test"
      data-testid="standalone-audio-test-panel"
      className="rounded-2xl border border-[#E5E7EB] bg-white p-5 space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Volume2 className="w-4 h-4 text-[#6D5DFB]" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-[#171717]">Standalone Audio Test</h2>
        </div>
        <span className="text-[11px] font-mono-tabular text-[#52525B]">
          Status: <strong className="text-[#171717] capitalize">{status}</strong>
        </span>
      </div>

      <p className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-2 text-xs text-[#171717] leading-relaxed">
        “{TEST_PHRASE}”
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-audio-control="true"
          data-testid="audio-test-start-btn"
          onClick={() => startTest(false)}
          className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] text-xs font-semibold text-white transition-colors"
        >
          <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
          <span>Start Test</span>
        </button>

        <button
          type="button"
          data-audio-control="true"
          data-testid="audio-test-stop-btn"
          onClick={handleStop}
          disabled={status !== 'playing'}
          className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] hover:bg-[#EFEFF2] disabled:opacity-45 text-xs font-medium text-[#171717] transition-colors"
        >
          <Square className="w-3 h-3 fill-current" aria-hidden="true" />
          <span>Stop</span>
        </button>

        <button
          type="button"
          data-audio-control="true"
          data-testid="audio-test-replay-btn"
          onClick={() => startTest(true)}
          className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-xs font-medium text-[#171717] transition-colors"
        >
          <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Replay</span>
        </button>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
        <div className="space-y-1">
          <label
            htmlFor="audio-test-voice-select"
            className="text-[11px] font-medium text-[#52525B]"
          >
            Local Browser Voice ({voices.length} available)
          </label>
          <select
            id="audio-test-voice-select"
            data-testid="audio-test-voice-select"
            value={selectedVoice}
            onChange={(e) => setSelectedVoice(e.target.value)}
            className="w-full min-h-[40px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-1.5 text-xs text-[#171717]"
          >
            <option value="">System Default Browser Voice</option>
            {voices.map((v) => (
              <option key={`${v.name}-${v.lang}`} value={v.name}>
                {v.name} ({v.lang}){v.localService ? ' · Local' : ''}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1">
          <label
            htmlFor="audio-test-speed-select"
            className="text-[11px] font-medium text-[#52525B]"
          >
            Playback Speed
          </label>
          <select
            id="audio-test-speed-select"
            data-testid="audio-test-speed-select"
            value={speed}
            onChange={(e) => setSpeed(Number(e.target.value))}
            className="w-full min-h-[40px] rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-3 py-1.5 text-xs text-[#171717]"
          >
            {SPEED_OPTIONS.map((rate) => (
              <option key={rate} value={rate}>
                {rate}×
              </option>
            ))}
          </select>
        </div>
      </div>

      <dl className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-2 border-t border-[#E5E7EB] text-[11px]">
        <div>
          <dt className="text-[#52525B]">Available Browser Voices</dt>
          <dd data-testid="audio-test-voice-count" className="font-semibold text-[#171717]">
            {voices.length}
          </dd>
        </div>
        <div>
          <dt className="text-[#52525B]">Browser Speech API</dt>
          <dd className="font-semibold text-[#171717]">
            {speechSynthSupported ? 'Supported (Local)' : 'Unavailable'}
          </dd>
        </div>
        <div>
          <dt className="text-[#52525B]">Last Error</dt>
          <dd
            data-testid="audio-test-last-error"
            className={`font-medium break-words ${lastError ? 'text-rose-700' : 'text-[#171717]'}`}
          >
            {lastError ?? 'None'}
          </dd>
        </div>
      </dl>

      <p className="text-[11px] text-[#52525B] leading-relaxed">
        Chrome, Edge, and Android Chrome may block automatic playback until you click or tap on the page first. Use Start Test or Play Audio to enable voice output in restricted sessions.
      </p>

      <div className="pt-2 border-t border-[#E5E7EB] space-y-2">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            data-audio-control="true"
            onClick={() => setShowLogs((prev) => !prev)}
            className="text-xs font-medium text-[#6D5DFB] hover:underline"
          >
            {showLogs ? 'Hide' : 'Show'} audio event log ({logs.length})
          </button>
          {showLogs && logs.length > 0 && (
            <button
              type="button"
              data-audio-control="true"
              onClick={clearAudioDiagnosticLogs}
              className="inline-flex items-center gap-1 text-[11px] text-[#52525B] hover:text-[#171717]"
            >
              <Trash2 className="w-3 h-3" aria-hidden="true" />
              <span>Clear log</span>
            </button>
          )}
        </div>

        {showLogs && (
          <div className="max-h-52 overflow-y-auto rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] p-2.5 space-y-1 font-mono text-[10px] leading-snug text-[#171717]">
            {logs.length === 0 ? (
              <p className="text-[#52525B]">No audio events recorded yet.</p>
            ) : (
              logs
                .slice()
                .reverse()
                .map((entry, idx) => (
                  <div key={`${entry.timestamp}-${idx}`} className="border-b border-[#E5E7EB] pb-1 last:border-b-0">
                    <span className="text-[#52525B]">{entry.timestamp.slice(11, 23)}</span>{' '}
                    <span
                      className={
                        entry.event === 'audio-playback-error'
                          ? 'font-semibold text-rose-700'
                          : entry.event === 'audio-playback-cancelled'
                            ? 'font-semibold text-amber-700'
                            : 'font-semibold text-[#6D5DFB]'
                      }
                    >
                      {entry.event}
                    </span>{' '}
                    <span className="text-[#52525B]">{JSON.stringify(entry.details)}</span>
                  </div>
                ))
            )}
          </div>
        )}
      </div>
    </section>
  );
}
