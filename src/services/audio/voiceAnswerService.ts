import type { PracticeResultRecord } from '../../types/study';
import {
  buildSpokenAnswerPlan,
  type SpokenAnswerPlan,
  type SpokenSegment,
} from '../../utils/speechTextFormatter';
import { recordAudioDiagnostic, type AudioErrorDetails } from './audioDiagnostics';

export const DEFAULT_VOICE_SPEED = 0.85;
export const DEFAULT_VOICE_VOLUME = 1.0;
export const DEFAULT_REPEAT_GAP_MS = 2200;

export const VOICE_SPEED_PRESETS = [
  { id: 'slow', label: 'Slow', rate: 0.75 },
  { id: 'normal', label: 'Normal', rate: 1.0 },
  { id: 'fast', label: 'Fast', rate: 1.25 },
  { id: 'faster', label: 'Faster', rate: 1.5 },
] as const;

export type VoicePlaybackStatus =
  | 'idle'
  | 'loading'
  | 'playing'
  | 'paused'
  | 'stopped'
  | 'completed'
  | 'blocked'
  | 'unavailable'
  | 'error'
  | 'skipped';

export interface VoicePlaybackState {
  status: VoicePlaybackStatus;
  supported: boolean;
  engine: 'browser';
  voiceAvailable: boolean;
  voiceName: string | null;
  speed: number;
  volume: number;
  muted: boolean;
  currentSegmentIndex: number;
  totalSegments: number;
  currentPart: SpokenSegment['part'] | null;
  questionNumber: string | null;
  optionLabel: string | null;
  answerStatement: string;
  submissionKey: string | null;
  errorMessage: string | null;
  hasResult: boolean;
  audioUnlocked: boolean;
  repeatEnabled: boolean;
  repeatCount: number;
}

export interface SpeakPracticeOptions {
  trigger?: 'auto' | 'manual';
  submissionKey?: string;
}

export interface SpeakPracticeResultOutcome {
  started: boolean;
  reason?: 'duplicate-submission' | 'ineligible' | 'unsupported' | 'empty';
}

export interface SpeechSynthesisVoiceLike {
  name: string;
  lang: string;
  default?: boolean;
  localService?: boolean;
}

export interface SpeechSynthesisUtteranceLike {
  text: string;
  lang: string;
  rate: number;
  pitch: number;
  volume: number;
  voice: SpeechSynthesisVoiceLike | null;
  onstart: ((ev: unknown) => void) | null;
  onend: ((ev: unknown) => void) | null;
  onerror: ((ev: { error?: string } | unknown) => void) | null;
  onpause?: ((ev: unknown) => void) | null;
  onresume?: ((ev: unknown) => void) | null;
}

export interface SpeechSynthesisLike {
  speaking?: boolean;
  paused?: boolean;
  pending?: boolean;
  speak: (utterance: SpeechSynthesisUtteranceLike) => void;
  cancel: () => void;
  pause: () => void;
  resume: () => void;
  getVoices: () => SpeechSynthesisVoiceLike[];
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

interface VoiceServiceDeps {
  synth?: SpeechSynthesisLike | null;
  createUtterance?: (text: string) => SpeechSynthesisUtteranceLike;
  storage?: StorageLike | null;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  cancelSettleMs?: number;
  autoUnlockListeners?: boolean;
  repeatUntilNextAnswer?: boolean;
  repeatGapMs?: number;
  utteranceWatchdogMs?: number;
}

const VOICE_PREFS_STORAGE_KEY = 'study_voice_answer_prefs_v1';

const NOVELTY_VOICE_RE =
  /\b(albert|bad news|bahh|bells|boing|bubbles|cellos|deranged|fred|good news|hysterical|jester|junior|kathy|organ|superstar|trinoids|whisper|zarvox|eddy|flo|grandma|grandpa|reed|rocko|sandy|shelley)\b/i;

const PREFERRED_VOICE_PATTERNS: Array<{ re: RegExp; bonus: number }> = [
  { re: /natural/i, bonus: 42 },
  { re: /neural/i, bonus: 36 },
  { re: /\b(samantha|daniel|karen|serena|alex|allison|ava|tom|rishi|veena|moira|tessa)\b/i, bonus: 32 },
  { re: /microsoft\s+(aria|jenny|guy|libby|sonia|ryan|zira|david|mark|heera|ravi)/i, bonus: 30 },
  { re: /google\s+us\s+english/i, bonus: 28 },
  { re: /google\s+uk\s+english/i, bonus: 26 },
  { re: /google\s+english/i, bonus: 24 },
];

export function selectPreferredEnglishVoice<T extends SpeechSynthesisVoiceLike>(
  voices: ReadonlyArray<T>,
  excludedNames?: ReadonlySet<string>
): T | null {
  if (!voices || voices.length === 0) return null;

  const filtered =
    excludedNames && excludedNames.size > 0
      ? voices.filter((v) => !excludedNames.has((v.name ?? '').trim()))
      : voices;
  if (filtered.length === 0) return null;

  const englishVoices = filtered.filter((v) => /^en(?:[-_]|$)/i.test((v.lang ?? '').trim()));
  const pool = englishVoices.length > 0 ? englishVoices : filtered;

  let best: T | null = null;
  let bestScore = -Infinity;

  for (const voice of pool) {
    const name = (voice.name ?? '').trim();
    const lang = (voice.lang ?? '').trim().toLowerCase();
    let score = 0;

    if (lang === 'en-us' || lang === 'en_us') score += 30;
    else if (lang === 'en-gb' || lang === 'en_gb') score += 28;
    else if (lang === 'en-in' || lang === 'en_in') score += 26;
    else if (lang === 'en-ca' || lang === 'en-au' || lang === 'en') score += 24;
    else if (lang.startsWith('en')) score += 18;

    // Strongly prefer local on-device voices for reliable offline/iframe playback.
    if (voice.localService) score += 35;
    if (voice.default) score += 10;
    if (NOVELTY_VOICE_RE.test(name)) score -= 80;

    for (const pat of PREFERRED_VOICE_PATTERNS) {
      if (pat.re.test(name)) {
        score += pat.bonus;
        break;
      }
    }

    if (score > bestScore) {
      bestScore = score;
      best = voice;
    }
  }

  return best;
}

function pickLocalFallbackVoice<T extends SpeechSynthesisVoiceLike>(
  voices: ReadonlyArray<T>,
  excludedNames: ReadonlySet<string>
): T | null {
  const localPool = voices.filter(
    (v) => v.localService && !excludedNames.has((v.name ?? '').trim())
  );
  return selectPreferredEnglishVoice(localPool);
}

function clampSpeed(rate: number): number {
  if (!Number.isFinite(rate)) return DEFAULT_VOICE_SPEED;
  return Number(Math.max(0.5, Math.min(2.0, rate)).toFixed(2));
}

function clampVolume(vol: number): number {
  if (!Number.isFinite(vol)) return DEFAULT_VOICE_VOLUME;
  return Number(Math.max(0, Math.min(1, vol)).toFixed(2));
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage;
    }
  } catch {
    // Storage unavailable
  }
  return null;
}

function loadPrefs(
  storage: StorageLike | null,
  defaultRepeatEnabled: boolean
): {
  speed: number;
  volume: number;
  muted: boolean;
  repeatEnabled: boolean;
} {
  if (!storage) {
    return {
      speed: DEFAULT_VOICE_SPEED,
      volume: DEFAULT_VOICE_VOLUME,
      muted: false,
      repeatEnabled: defaultRepeatEnabled,
    };
  }
  try {
    const raw = storage.getItem(VOICE_PREFS_STORAGE_KEY);
    if (!raw) {
      return {
        speed: DEFAULT_VOICE_SPEED,
        volume: DEFAULT_VOICE_VOLUME,
        muted: false,
        repeatEnabled: defaultRepeatEnabled,
      };
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      speed:
        typeof parsed.speed === 'number' ? clampSpeed(parsed.speed) : DEFAULT_VOICE_SPEED,
      volume:
        typeof parsed.volume === 'number' ? clampVolume(parsed.volume) : DEFAULT_VOICE_VOLUME,
      muted: typeof parsed.muted === 'boolean' ? parsed.muted : false,
      repeatEnabled:
        typeof parsed.repeatEnabled === 'boolean' ? parsed.repeatEnabled : defaultRepeatEnabled,
    };
  } catch {
    return {
      speed: DEFAULT_VOICE_SPEED,
      volume: DEFAULT_VOICE_VOLUME,
      muted: false,
      repeatEnabled: defaultRepeatEnabled,
    };
  }
}

function savePrefs(
  storage: StorageLike | null,
  prefs: { speed: number; volume: number; muted: boolean; repeatEnabled: boolean }
): void {
  if (!storage) return;
  try {
    storage.setItem(VOICE_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

type VoiceFallbackStage = 'preferred' | 'local' | 'default';

export function createVoiceAnswerController(deps: VoiceServiceDeps = {}) {
  const synth: SpeechSynthesisLike | null =
    deps.synth !== undefined
      ? deps.synth
      : typeof window !== 'undefined' && 'speechSynthesis' in window
        ? (window.speechSynthesis as unknown as SpeechSynthesisLike)
        : null;

  const createUtterance: ((text: string) => SpeechSynthesisUtteranceLike) | null =
    deps.createUtterance ??
    (typeof window !== 'undefined' && typeof window.SpeechSynthesisUtterance === 'function'
      ? (text: string) =>
          new window.SpeechSynthesisUtterance(text) as unknown as SpeechSynthesisUtteranceLike
      : null);

  const storage = deps.storage !== undefined ? deps.storage : getDefaultStorage();
  const defaultRepeatEnabled = deps.repeatUntilNextAnswer ?? true;
  const initialPrefs = loadPrefs(storage, defaultRepeatEnabled);
  const repeatGapMs = Math.max(0, deps.repeatGapMs ?? DEFAULT_REPEAT_GAP_MS);
  const watchdogEnabled = deps.utteranceWatchdogMs !== undefined || deps.synth === undefined;

  const setTimer = deps.setTimeoutFn ?? setTimeout;
  const clearTimer = deps.clearTimeoutFn ?? clearTimeout;
  const cancelSettleMs = deps.cancelSettleMs ?? (deps.synth !== undefined ? 0 : 60);

  const failedVoiceNames = new Set<string>();
  let currentVoice: SpeechSynthesisVoiceLike | null = null;

  const safeGetVoices = (): SpeechSynthesisVoiceLike[] => {
    if (!synth) return [];
    try {
      const list = synth.getVoices();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  };

  const refreshVoiceList = (): SpeechSynthesisVoiceLike | null => {
    if (!synth) return null;
    const voices = safeGetVoices();
    currentVoice = selectPreferredEnglishVoice(voices, failedVoiceNames);
    return currentVoice;
  };

  const initialVoice = refreshVoiceList();
  const attachUnlock =
    deps.autoUnlockListeners ?? (deps.synth === undefined && typeof window !== 'undefined');

  const supported = Boolean(synth && createUtterance);

  let activePlan: SpokenAnswerPlan | null = null;
  let activeResult: PracticeResultRecord | null = null;
  let sessionToken = 0;
  let pauseTimerId: ReturnType<typeof setTimeout> | null = null;
  let watchdogTimerId: ReturnType<typeof setTimeout> | null = null;
  let awaitingRepeatGap = false;
  let activeUtterance: SpeechSynthesisUtteranceLike | null = null;
  let pausedBetweenSegments = false;
  let lastAutoSpokenKey: string | null = null;
  let lastAutoSpokenFingerprint: string | null = null;
  let tokensOverAnnounced = false;
  let audioUnlocked = false;
  let activeUtteranceStarted = false;
  let awaitingFirstPlayback: {
    plan: SpokenAnswerPlan;
    submissionKey: string | null;
  } | null = null;
  let pendingBlockedPlayback: {
    plan: SpokenAnswerPlan;
    submissionKey: string | null;
  } | null = null;
  let pendingVoicesRetry: {
    plan: SpokenAnswerPlan;
    submissionKey: string | null;
  } | null = null;

  let state: VoicePlaybackState = {
    status: supported ? 'idle' : 'unavailable',
    supported,
    engine: 'browser',
    voiceAvailable: Boolean(initialVoice),
    voiceName: initialVoice?.name ?? null,
    speed: initialPrefs.speed,
    volume: initialPrefs.volume,
    muted: initialPrefs.muted,
    currentSegmentIndex: 0,
    totalSegments: 0,
    currentPart: null,
    questionNumber: null,
    optionLabel: null,
    answerStatement: '',
    submissionKey: null,
    errorMessage: supported
      ? null
      : 'Speech playback is unavailable in this browser. Written answers remain visible below.',
    hasResult: false,
    audioUnlocked: false,
    repeatEnabled: initialPrefs.repeatEnabled,
    repeatCount: 0,
  };

  const listeners = new Set<(next: VoicePlaybackState) => void>();

  const logAudioError = (
    errorName: string,
    errorMessage: string,
    extra: {
      isTextEmpty?: boolean;
      voiceAvailable?: boolean;
      playbackState?: string;
      stage?: string;
    } = {}
  ) => {
    const payload: AudioErrorDetails & Record<string, unknown> = {
      errorName,
      errorMessage,
      playbackState: extra.playbackState ?? state.status,
      voiceAvailable: extra.voiceAvailable ?? state.voiceAvailable,
      isTextEmpty: extra.isTextEmpty ?? !activePlan?.segments.length,
      browserSupported: supported,
      ...(extra.stage ? { stage: extra.stage } : {}),
    };
    recordAudioDiagnostic('audio-playback-error', payload, 'voice-service');
  };

  const emit = (patch: Partial<VoicePlaybackState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) {
      listener(state);
    }
  };

  const clearScheduledPause = () => {
    if (pauseTimerId !== null) {
      clearTimer(pauseTimerId);
      pauseTimerId = null;
    }
    awaitingRepeatGap = false;
  };

  const clearUtteranceWatchdog = () => {
    if (watchdogTimerId !== null) {
      clearTimer(watchdogTimerId);
      watchdogTimerId = null;
    }
  };

  const computeUtteranceWatchdogMs = (text: string): number => {
    if (deps.utteranceWatchdogMs !== undefined) {
      return Math.max(20, deps.utteranceWatchdogMs);
    }
    return Math.max(
      10_000,
      Math.min(35_000, Math.round((text.length * 160) / Math.max(0.5, state.speed)) + 6_000)
    );
  };

  const detachActiveUtterance = () => {
    clearUtteranceWatchdog();
    if (activeUtterance) {
      activeUtterance.onstart = null;
      activeUtterance.onend = null;
      activeUtterance.onerror = null;
      activeUtterance.onpause = null;
      activeUtterance.onresume = null;
      activeUtterance = null;
    }
  };

  let primerUtterance: SpeechSynthesisUtteranceLike | null = null;
  let lastPrimerAtMs = 0;
  let lastPrimerEventType: string | null = null;

  const cancelHardwareSpeech = (reason = 'reset'): boolean => {
    sessionToken += 1;
    clearScheduledPause();
    clearUtteranceWatchdog();
    pausedBetweenSegments = false;
    activeUtteranceStarted = false;
    const hadActiveUtterance = activeUtterance !== null;
    const hadOnlyPrimer = !hadActiveUtterance && primerUtterance !== null;
    primerUtterance = null;
    detachActiveUtterance();
    if (!synth) return false;
    const needsCancel =
      hadActiveUtterance ||
      hadOnlyPrimer ||
      Boolean(synth.speaking) ||
      Boolean(synth.pending) ||
      Boolean(synth.paused);
    if (!needsCancel) {
      return false;
    }
    recordAudioDiagnostic(
      'audio-playback-cancelled',
      {
        reason,
        mode: 'synth',
        hadActiveUtterance,
        hadOnlyPrimer,
        speaking: Boolean(synth.speaking),
        pending: Boolean(synth.pending),
        paused: Boolean(synth.paused),
      },
      'voice-service'
    );
    try {
      synth.cancel();
    } catch {
      // Ignore cancel errors
    }
    return !hadOnlyPrimer;
  };

  const ensureSynthResumed = (force = false) => {
    if (!synth || (!force && !synth.paused)) return;
    try {
      synth.resume();
    } catch {
      // Ignore resume quirk
    }
  };

  const scheduleNextSpeak = (
    index: number,
    token: number,
    delayMs: number,
    stage: VoiceFallbackStage
  ) => {
    if (delayMs <= 0) {
      speakSegmentAt(index, token, stage);
      return;
    }
    pauseTimerId = setTimer(() => {
      pauseTimerId = null;
      if (token !== sessionToken) return;
      if (state.status === 'paused') {
        pausedBetweenSegments = true;
        return;
      }
      speakSegmentAt(index, token, stage);
    }, delayMs);
  };

  const resolveVoiceForStage = (
    stage: VoiceFallbackStage
  ): { voice: SpeechSynthesisVoiceLike | null; lang: string | null } => {
    if (stage === 'default') {
      return { voice: null, lang: null };
    }
    const voices = safeGetVoices();
    if (stage === 'local') {
      const local = pickLocalFallbackVoice(voices, failedVoiceNames);
      if (local) {
        return { voice: local, lang: local.lang || 'en-US' };
      }
      return { voice: null, lang: null };
    }
    const preferred =
      (currentVoice && !failedVoiceNames.has((currentVoice.name ?? '').trim())
        ? currentVoice
        : null) ?? refreshVoiceList();
    if (preferred) {
      return { voice: preferred, lang: preferred.lang || 'en-US' };
    }
    return { voice: null, lang: 'en-US' };
  };

  const speakSegmentAt = (
    index: number,
    token: number,
    stage: VoiceFallbackStage = 'preferred'
  ) => {
    if (token !== sessionToken) return;
    if (!synth || !createUtterance || !activePlan) return;

    const segments = activePlan.segments;
    if (index >= segments.length) {
      detachActiveUtterance();
      emit({
        status: 'completed',
        currentSegmentIndex: segments.length,
        currentPart: null,
        errorMessage: null,
      });
      return;
    }

    const segment = segments[index];
    const utterance = createUtterance(segment.text);
    const { voice: chosenVoice, lang: chosenLang } = resolveVoiceForStage(stage);
    if (chosenVoice) {
      try {
        utterance.voice = chosenVoice;
      } catch {
        // Ignore stale or incompatible voice objects; browser default voice will be used
      }
    }
    if (chosenLang) {
      try {
        utterance.lang = chosenLang;
      } catch {
        // Ignore unsupported lang overrides
      }
    }

    utterance.rate = state.speed;
    utterance.pitch = 1.0;
    utterance.volume = state.muted ? 0 : state.volume;

    let handledTerminalEvent = false;

    const finishOrRepeatPlan = (segmentsLength: number) => {
      const canRepeat =
        state.repeatEnabled &&
        !tokensOverAnnounced &&
        !state.muted &&
        state.volume > 0 &&
        Boolean(activePlan?.eligible) &&
        state.status !== 'paused' &&
        state.status !== 'stopped' &&
        segmentsLength > 0;

      if (state.repeatCount === 0 || !canRepeat) {
        recordAudioDiagnostic(
          'audio-playback-end',
          { mode: 'synth', totalSegments: segmentsLength, repeatCount: state.repeatCount },
          'voice-service'
        );
      }

      if (canRepeat) {
        const nextRepeatCount = state.repeatCount + 1;
        awaitingRepeatGap = true;
        emit({
          status: 'playing',
          currentSegmentIndex: 0,
          currentPart: segments[0].part,
          repeatCount: nextRepeatCount,
          errorMessage: null,
        });
        scheduleNextSpeak(0, token, repeatGapMs, stage);
        return;
      }

      emit({
        status: 'completed',
        currentSegmentIndex: segmentsLength,
        currentPart: null,
        errorMessage: null,
      });
    };

    const advanceToNextSegment = () => {
      const nextIndex = index + 1;
      if (nextIndex >= segments.length) {
        finishOrRepeatPlan(segments.length);
        return;
      }

      if (state.repeatCount === 0) {
        recordAudioDiagnostic(
          'audio-playback-progress',
          {
            mode: 'synth',
            completedSegment: index,
            nextSegment: nextIndex,
            totalSegments: segments.length,
            stage,
          },
          'voice-service'
        );
      }

      if (state.status === 'paused') {
        pausedBetweenSegments = true;
        emit({
          currentSegmentIndex: nextIndex,
          currentPart: segments[nextIndex].part,
        });
        return;
      }

      if (segment.pauseAfterMs > 0) {
        const scaledPause = Math.max(
          80,
          Math.round(segment.pauseAfterMs / Math.max(0.75, state.speed))
        );
        emit({
          currentSegmentIndex: nextIndex,
          currentPart: segments[nextIndex].part,
        });
        scheduleNextSpeak(nextIndex, token, scaledPause, stage);
      } else {
        speakSegmentAt(nextIndex, token, stage);
      }
    };

    const armUtteranceWatchdog = () => {
      if (!watchdogEnabled) return;
      clearUtteranceWatchdog();
      const timeoutMs = computeUtteranceWatchdogMs(segment.text);
      watchdogTimerId = setTimer(() => {
        watchdogTimerId = null;
        if (handledTerminalEvent || token !== sessionToken || activeUtterance !== utterance) {
          return;
        }
        if (state.status === 'paused') {
          return;
        }
        handledTerminalEvent = true;
        detachActiveUtterance();
        try {
          synth.cancel();
        } catch {
          // Ignore cancel error during watchdog recovery
        }
        logAudioError(
          'UtteranceWatchdogTimeout',
          `Speech utterance stalled past ${timeoutMs}ms; recovering automatically.`,
          {
            voiceAvailable: Boolean(chosenVoice ?? state.voiceAvailable),
            isTextEmpty: !segment.text.trim(),
            stage,
          }
        );
        advanceToNextSegment();
      }, timeoutMs);
    };

    utterance.onstart = () => {
      if (token !== sessionToken || activeUtterance !== utterance) return;
      audioUnlocked = true;
      activeUtteranceStarted = true;
      awaitingFirstPlayback = null;
      pendingBlockedPlayback = null;
      pendingVoicesRetry = null;
      if (state.repeatCount === 0) {
        recordAudioDiagnostic(
          index === 0 ? 'audio-playback-start' : 'audio-playback-progress',
          {
            mode: 'synth',
            segmentIndex: index,
            totalSegments: segments.length,
            part: segment.part,
            voiceName: chosenVoice?.name ?? state.voiceName,
            stage,
            rate: utterance.rate,
          },
          'voice-service'
        );
      }
      emit({
        status: 'playing',
        currentSegmentIndex: index,
        totalSegments: segments.length,
        currentPart: segment.part,
        voiceAvailable: Boolean(chosenVoice ?? state.voiceAvailable),
        voiceName: chosenVoice?.name ?? state.voiceName,
        errorMessage: null,
        audioUnlocked: true,
      });
    };

    utterance.onend = () => {
      if (handledTerminalEvent || token !== sessionToken) return;
      handledTerminalEvent = true;
      audioUnlocked = true;
      activeUtteranceStarted = true;
      awaitingFirstPlayback = null;
      pendingBlockedPlayback = null;
      pendingVoicesRetry = null;
      detachActiveUtterance();
      advanceToNextSegment();
    };

    utterance.onerror = (ev: unknown) => {
      if (handledTerminalEvent || token !== sessionToken) return;
      handledTerminalEvent = true;
      detachActiveUtterance();
      clearScheduledPause();

      const errCode =
        ev && typeof ev === 'object' && 'error' in ev && typeof (ev as { error?: unknown }).error === 'string'
          ? (ev as { error: string }).error
          : 'unknown';

      if (errCode === 'canceled' || errCode === 'interrupted') {
        recordAudioDiagnostic(
          'audio-playback-cancelled',
          { mode: 'synth', reason: errCode, segmentIndex: index },
          'voice-service'
        );
        return;
      }

      logAudioError('SpeechSynthesisError', `SpeechSynthesis failed with error: ${errCode}`, {
        voiceAvailable: Boolean(chosenVoice ?? state.voiceAvailable),
        isTextEmpty: !segment.text.trim(),
        stage,
      });

      if (errCode === 'not-allowed') {
        audioUnlocked = false;
        if (activePlan) {
          pendingBlockedPlayback = { plan: activePlan, submissionKey: state.submissionKey };
          awaitingFirstPlayback = { plan: activePlan, submissionKey: state.submissionKey };
        }
        emit({
          status: 'blocked',
          audioUnlocked: false,
          errorMessage:
            'Audio playback was blocked by browser or device permissions. Tap anywhere on the page or press Play Audio to listen.',
        });
        return;
      }

      const isRecoverableVoiceError =
        errCode === 'synthesis-failed' ||
        errCode === 'voice-unavailable' ||
        errCode === 'language-unavailable' ||
        errCode === 'network' ||
        errCode === 'unknown';

      if (isRecoverableVoiceError) {
        if (chosenVoice?.name) {
          failedVoiceNames.add(chosenVoice.name.trim());
          currentVoice = null;
        }
        const voicesNow = safeGetVoices();
        if (stage === 'preferred') {
          const hasLocalAlt = Boolean(pickLocalFallbackVoice(voicesNow, failedVoiceNames));
          const nextStage: VoiceFallbackStage = hasLocalAlt ? 'local' : 'default';
          if (chosenVoice || hasLocalAlt || chosenLang) {
            scheduleNextSpeak(index, token, cancelSettleMs > 0 ? 45 : 0, nextStage);
            return;
          }
        } else if (stage === 'local') {
          scheduleNextSpeak(index, token, cancelSettleMs > 0 ? 45 : 0, 'default');
          return;
        }
      }

      const remainingVoices = safeGetVoices();
      if (
        remainingVoices.length === 0 ||
        errCode === 'synthesis-unavailable' ||
        errCode === 'voice-unavailable' ||
        errCode === 'language-unavailable'
      ) {
        if (remainingVoices.length === 0 && activePlan) {
          pendingVoicesRetry = { plan: activePlan, submissionKey: state.submissionKey };
        }
        emit({
          status: 'unavailable',
          voiceAvailable: false,
          voiceName: null,
          errorMessage:
            remainingVoices.length === 0
              ? 'No speech synthesis voice is available in this browser or device. The written answer remains visible above.'
              : 'No compatible speech synthesis voice is available on this device. The written answer remains visible above.',
        });
        return;
      }

      emit({
        status: 'error',
        errorMessage:
          errCode === 'audio-busy'
            ? 'Audio output device is currently busy. Tap Replay to listen.'
            : 'Audio playback could not start. Check device volume or tap Replay.',
      });
    };

    activeUtterance = utterance;
    emit({
      status: 'playing',
      currentSegmentIndex: index,
      totalSegments: segments.length,
      currentPart: segment.part,
      errorMessage: null,
    });

    try {
      ensureSynthResumed();
      armUtteranceWatchdog();
      synth.speak(utterance);
    } catch {
      detachActiveUtterance();
      if (stage !== 'default') {
        scheduleNextSpeak(index, token, cancelSettleMs > 0 ? 45 : 0, 'default');
        return;
      }
      emit({
        status: 'error',
        errorMessage: 'Unable to start speech playback. Tap Replay to try again.',
      });
    }
  };

  const startPlanPlayback = (
    plan: SpokenAnswerPlan,
    submissionKey: string | null,
    options?: { skipSettleDelay?: boolean }
  ): SpeakPracticeResultOutcome => {
    const didCancel = cancelHardwareSpeech('new-playback');
    pendingBlockedPlayback = null;
    pendingVoicesRetry = null;
    activePlan = plan;

    if (!plan.eligible || plan.segments.length === 0) {
      emit({
        status: 'skipped',
        currentSegmentIndex: 0,
        totalSegments: 0,
        currentPart: null,
        questionNumber: plan.questionNumber,
        optionLabel: plan.optionLabel,
        answerStatement: plan.answerStatement,
        submissionKey,
        errorMessage: plan.skipReason ?? 'Answer is incomplete and was not spoken.',
        hasResult: Boolean(activeResult),
      });
      return { started: false, reason: 'ineligible' };
    }

    if (!supported) {
      emit({
        status: 'unavailable',
        currentSegmentIndex: 0,
        totalSegments: plan.segments.length,
        currentPart: null,
        questionNumber: plan.questionNumber,
        optionLabel: plan.optionLabel,
        answerStatement: plan.answerStatement,
        submissionKey,
        errorMessage:
          'Speech playback is not supported in this browser. The answer text remains visible.',
        hasResult: true,
      });
      return { started: false, reason: 'unsupported' };
    }

    tokensOverAnnounced = false;
    activeUtteranceStarted = false;
    if (!audioUnlocked) {
      awaitingFirstPlayback = { plan, submissionKey };
    }
    const token = sessionToken;
    emit({
      status: 'playing',
      currentSegmentIndex: 0,
      totalSegments: plan.segments.length,
      currentPart: plan.segments[0]?.part ?? null,
      questionNumber: plan.questionNumber,
      optionLabel: plan.optionLabel,
      answerStatement: plan.answerStatement,
      submissionKey,
      errorMessage: null,
      hasResult: true,
      repeatCount: 0,
    });
    const delayMs = didCancel && !options?.skipSettleDelay ? cancelSettleMs : 0;
    scheduleNextSpeak(0, token, delayMs, 'preferred');
    return { started: true };
  };

  const handleVoicesChanged = () => {
    const picked = refreshVoiceList();
    emit({
      voiceAvailable: Boolean(picked),
      voiceName: picked?.name ?? null,
    });
    if (
      picked &&
      pendingVoicesRetry &&
      state.status === 'unavailable' &&
      pendingVoicesRetry.plan === activePlan
    ) {
      const retry = pendingVoicesRetry;
      pendingVoicesRetry = null;
      startPlanPlayback(retry.plan, retry.submissionKey);
    }
  };

  if (synth && typeof synth.addEventListener === 'function') {
    try {
      synth.addEventListener('voiceschanged', handleVoicesChanged);
    } catch {
      // Ignore listener registration errors in restricted environments
    }
  }

  const isInteractiveAudioControlEvent = (ev?: Event): boolean => {
    const target = ev?.target;
    if (!target || typeof (target as Element).closest !== 'function') return false;
    return Boolean(
      (target as Element).closest('[data-audio-control="true"], [data-testid^="voice-"]')
    );
  };

  const handleUserGestureUnlock = (ev?: Event) => {
    if (!supported || !synth || !createUtterance) return;

    refreshVoiceList();
    ensureSynthResumed(true);

    // 1. Resume any explicitly blocked answer immediately inside the user's tap
    if (pendingBlockedPlayback && state.status === 'blocked') {
      const blocked = pendingBlockedPlayback;
      pendingBlockedPlayback = null;
      awaitingFirstPlayback = null;
      audioUnlocked = true;
      emit({ audioUnlocked: true });
      startPlanPlayback(blocked.plan, blocked.submissionKey, { skipSettleDelay: true });
      return;
    }

    if (isInteractiveAudioControlEvent(ev)) {
      return;
    }

    // 2. Retry silently stalled first-question playback (browser swallowed autoplay without firing onstart/not-allowed)
    if (
      !audioUnlocked &&
      awaitingFirstPlayback &&
      !activeUtteranceStarted &&
      !synth.speaking &&
      (state.status === 'playing' || state.status === 'error')
    ) {
      const stalled = awaitingFirstPlayback;
      awaitingFirstPlayback = null;
      audioUnlocked = true;
      emit({ audioUnlocked: true });
      startPlanPlayback(stalled.plan, stalled.submissionKey, { skipSettleDelay: true });
      return;
    }

    if (audioUnlocked) return;
    if (synth.speaking || synth.pending || activeUtterance) {
      return;
    }

    // Avoid duplicate primers for the exact same event type within a burst,
    // while still letting touchend/pointerup/click fire if pointerdown/touchstart was ignored by mobile Safari.
    const now = Date.now();
    const evType = ev?.type ?? 'manual';
    if (primerUtterance && lastPrimerEventType === evType && now - lastPrimerAtMs < 300) {
      return;
    }
    const isStrongActivation =
      !ev ||
      evType === 'click' ||
      evType === 'touchend' ||
      evType === 'pointerup' ||
      evType === 'keydown';

    try {
      const primer = createUtterance(' ');
      primer.volume = 0;
      primer.rate = 1;
      primer.lang = 'en-US';
      primerUtterance = primer;
      lastPrimerAtMs = now;
      lastPrimerEventType = evType;
      primer.onstart = () => {
        audioUnlocked = true;
        emit({ audioUnlocked: true });
      };
      primer.onend = () => {
        audioUnlocked = true;
        if (primerUtterance === primer) {
          primerUtterance = null;
        }
        emit({ audioUnlocked: true });
      };
      primer.onerror = () => {
        if (primerUtterance === primer) {
          primerUtterance = null;
        }
      };
      synth.speak(primer);
      if (isStrongActivation) {
        audioUnlocked = true;
        emit({ audioUnlocked: true });
      }
    } catch {
      primerUtterance = null;
    }
  };

  /**
   * Explicitly initiates session audio inside a user button click by speaking a crisp
   * 2-3 word confirmation phrase (e.g. "Answer is A") and unlocking browser TTS cleanly.
   */
  const unlockWithShortPhrase = (phrase = 'Answer is A'): { spoken: boolean } => {
    const cleanPhrase = phrase.trim() || 'Answer is A';
    awaitingFirstPlayback = null;
    pendingBlockedPlayback = null;
    pendingVoicesRetry = null;
    tokensOverAnnounced = false;
    cancelHardwareSpeech('initial-play-unlock');

    audioUnlocked = true;
    emit({ audioUnlocked: true, errorMessage: null });

    if (!supported || !synth || !createUtterance) {
      return { spoken: false };
    }

    try {
      ensureSynthResumed(true);
      const token = sessionToken;
      const utterance = createUtterance(cleanPhrase);
      utterance.lang = 'en-US';
      utterance.rate = state.speed;
      utterance.pitch = 1.0;
      utterance.volume = state.muted ? 0 : Math.max(0.5, state.volume);
      const picked = refreshVoiceList();
      if (picked) {
        try {
          utterance.voice = picked;
        } catch {
          // Ignore browser voice assignment quirks
        }
      }
      utterance.onstart = () => {
        if (token !== sessionToken) return;
        audioUnlocked = true;
        activeUtteranceStarted = true;
        emit({ audioUnlocked: true });
      };
      utterance.onend = () => {
        if (token !== sessionToken) return;
        detachActiveUtterance();
      };
      utterance.onerror = () => {
        if (token !== sessionToken) return;
        detachActiveUtterance();
      };
      activeUtterance = utterance;
      synth.speak(utterance);
      return { spoken: true };
    } catch {
      detachActiveUtterance();
      return { spoken: false };
    }
  };

  if (attachUnlock && typeof window !== 'undefined') {
    try {
      window.addEventListener('pointerdown', handleUserGestureUnlock, { passive: true, capture: true });
      window.addEventListener('pointerup', handleUserGestureUnlock, { passive: true, capture: true });
      window.addEventListener('click', handleUserGestureUnlock, { passive: true, capture: true });
      window.addEventListener('touchstart', handleUserGestureUnlock, { passive: true, capture: true });
      window.addEventListener('touchend', handleUserGestureUnlock, { passive: true, capture: true });
      window.addEventListener('keydown', handleUserGestureUnlock, { passive: true, capture: true });
    } catch {
      // Ignore listener registration errors
    }
  }

  const syncPreviewOnly = (result: PracticeResultRecord | null, submissionKey?: string) => {
    cancelHardwareSpeech('sync-preview');
    activeResult = result;
    const plan = buildSpokenAnswerPlan(result);
    activePlan = plan;
    awaitingFirstPlayback = null;
    pendingBlockedPlayback = null;
    pendingVoicesRetry = null;
    const key = submissionKey ?? (result ? `${result.id}::${result.fingerprint}` : null);
    emit({
      status: !supported
        ? 'unavailable'
        : !plan.eligible && result
          ? 'skipped'
          : 'idle',
      currentSegmentIndex: 0,
      totalSegments: plan.segments.length,
      currentPart: null,
      questionNumber: plan.questionNumber,
      optionLabel: plan.optionLabel,
      answerStatement: plan.answerStatement,
      submissionKey: key,
      errorMessage: !supported
        ? 'Speech playback is not supported in this browser. The answer text remains visible.'
        : !plan.eligible && result
          ? plan.skipReason ?? null
          : null,
      hasResult: Boolean(result),
      repeatCount: 0,
    });
  };

  const speakPracticeAnswer = (
    result: PracticeResultRecord | null,
    options: SpeakPracticeOptions = {}
  ): SpeakPracticeResultOutcome => {
    const trigger = options.trigger ?? 'auto';
    const submissionKey =
      options.submissionKey ??
      (result ? `${result.id}::${result.fingerprint}` : '');
    const fingerprint = result?.fingerprint?.trim() || null;

    recordAudioDiagnostic(
      'audio-request-created',
      {
        trigger,
        submissionKey: submissionKey || null,
        fingerprint,
        hasResult: Boolean(result),
        mode: 'local-synth',
        synthSupported: supported,
      },
      'voice-service'
    );

    if (
      trigger === 'auto' &&
      ((submissionKey && lastAutoSpokenKey === submissionKey && activeResult?.fingerprint === result?.fingerprint) ||
        (fingerprint && lastAutoSpokenFingerprint === fingerprint))
    ) {
      recordAudioDiagnostic(
        'audio-playback-cancelled',
        { reason: 'duplicate-submission', submissionKey, fingerprint },
        'voice-service'
      );
      return { started: false, reason: 'duplicate-submission' };
    }

    if (trigger === 'manual') {
      failedVoiceNames.clear();
      refreshVoiceList();
    }

    activeResult = result;
    const plan = buildSpokenAnswerPlan(result, {
      allowIncomplete: trigger === 'manual',
    });

    recordAudioDiagnostic(
      'audio-text-received',
      {
        trigger,
        eligible: plan.eligible,
        skipReason: plan.skipReason ?? null,
        segmentCount: plan.segments.length,
        charCount: plan.fullPreviewText.length,
        questionNumber: plan.questionNumber,
        optionLabel: plan.optionLabel,
      },
      'voice-service'
    );

    const voices = safeGetVoices();
    if (voices.length === 0) {
      recordAudioDiagnostic(
        'audio-voice-loading',
        { mode: 'synth', voiceCount: 0 },
        'voice-service'
      );
    } else {
      recordAudioDiagnostic(
        'audio-voice-ready',
        {
          mode: 'synth',
          voiceCount: voices.length,
          selectedVoice: currentVoice?.name ?? null,
        },
        'voice-service'
      );
    }

    const outcome = startPlanPlayback(plan, submissionKey || null);
    if (trigger === 'auto' && outcome.started) {
      if (submissionKey) {
        lastAutoSpokenKey = submissionKey;
      }
      if (fingerprint) {
        lastAutoSpokenFingerprint = fingerprint;
      }
    }
    return outcome;
  };

  const pause = () => {
    if (!supported || state.status !== 'playing') return;
    clearUtteranceWatchdog();
    if (pauseTimerId !== null) {
      clearScheduledPause();
      pausedBetweenSegments = true;
      emit({ status: 'paused' });
      return;
    }
    try {
      synth?.pause();
    } catch {
      // Ignore browser pause quirk
    }
    emit({ status: 'paused' });
  };

  const resume = () => {
    if (!supported || state.status !== 'paused') return;
    if (pausedBetweenSegments) {
      pausedBetweenSegments = false;
      const nextIdx = Math.min(state.currentSegmentIndex, (activePlan?.segments.length ?? 1) - 1);
      emit({ status: 'playing', errorMessage: null });
      speakSegmentAt(nextIdx, sessionToken, 'preferred');
      return;
    }
    try {
      synth?.resume();
    } catch {
      const idx = Math.max(0, state.currentSegmentIndex);
      speakSegmentAt(idx, sessionToken, 'preferred');
      return;
    }
    emit({ status: 'playing', errorMessage: null });
  };

  const stop = () => {
    awaitingFirstPlayback = null;
    pendingBlockedPlayback = null;
    pendingVoicesRetry = null;
    cancelHardwareSpeech('user-stop');
    if (state.hasResult) {
      emit({
        status: supported ? 'stopped' : 'unavailable',
        currentSegmentIndex: 0,
        currentPart: null,
      });
    } else {
      emit({
        status: supported ? 'idle' : 'unavailable',
        currentSegmentIndex: 0,
        currentPart: null,
      });
    }
  };

  const announceTokensOver = () => {
    awaitingFirstPlayback = null;
    pendingBlockedPlayback = null;
    pendingVoicesRetry = null;
    cancelHardwareSpeech('tokens-over');

    if (tokensOverAnnounced) {
      emit({
        status: 'stopped',
        currentSegmentIndex: 0,
        currentPart: null,
        errorMessage: null,
      });
      return;
    }

    tokensOverAnnounced = true;
    recordAudioDiagnostic(
      'audio-playback-start',
      { mode: 'notice', message: 'AI tokens over.' },
      'voice-service'
    );

    if (supported && synth && createUtterance) {
      const token = sessionToken;
      try {
        const notice = createUtterance('AI tokens over.');
        notice.lang = 'en-US';
        notice.rate = state.speed;
        notice.pitch = 1.0;
        notice.volume = state.muted ? 0 : state.volume;
        const picked = refreshVoiceList();
        if (picked) {
          notice.voice = picked;
        }
        notice.onstart = () => {
          if (token !== sessionToken) return;
          emit({
            status: 'playing',
            currentPart: null,
            errorMessage: null,
          });
        };
        notice.onend = () => {
          if (token !== sessionToken) return;
          detachActiveUtterance();
          recordAudioDiagnostic('audio-playback-end', { mode: 'notice' }, 'voice-service');
          emit({
            status: 'stopped',
            currentSegmentIndex: 0,
            currentPart: null,
            errorMessage: null,
          });
        };
        notice.onerror = () => {
          if (token !== sessionToken) return;
          detachActiveUtterance();
          emit({
            status: 'stopped',
            currentSegmentIndex: 0,
            currentPart: null,
            errorMessage: null,
          });
        };
        activeUtterance = notice;
        ensureSynthResumed();
        synth.speak(notice);
        emit({
          status: 'playing',
          currentPart: null,
          errorMessage: null,
        });
        return;
      } catch {
        detachActiveUtterance();
      }
    }

    emit({
      status: 'stopped',
      currentSegmentIndex: 0,
      currentPart: null,
      errorMessage: null,
    });
  };

  const replay = (fallbackResult?: PracticeResultRecord | null): SpeakPracticeResultOutcome => {
    tokensOverAnnounced = false;
    const target = fallbackResult ?? activeResult;
    recordAudioDiagnostic(
      'audio-replay-clicked',
      {
        hasActiveResult: Boolean(activeResult),
        hasFallbackResult: Boolean(fallbackResult),
        previousStatus: state.status,
        submissionKey: target ? `${target.id}::${target.fingerprint}` : null,
      },
      'voice-service'
    );
    if (!target) {
      const msg = 'No answer text is available to replay.';
      logAudioError('EmptyReplayTarget', msg, { isTextEmpty: true });
      emit({
        status: 'error',
        errorMessage: msg,
      });
      return { started: false, reason: 'empty' };
    }
    return speakPracticeAnswer(target, {
      trigger: 'manual',
      submissionKey: `${target.id}::${target.fingerprint}`,
    });
  };

  const restartCurrentSegment = () => {
    if (!activePlan || !supported) return;
    const currentIdx = state.currentSegmentIndex;
    const didCancel = cancelHardwareSpeech();
    const restartIdx = Math.min(currentIdx, Math.max(0, activePlan.segments.length - 1));
    scheduleNextSpeak(restartIdx, sessionToken, didCancel ? cancelSettleMs : 0, 'preferred');
  };

  const setSpeed = (rate: number) => {
    const nextSpeed = clampSpeed(rate);
    savePrefs(storage, {
      speed: nextSpeed,
      volume: state.volume,
      muted: state.muted,
      repeatEnabled: state.repeatEnabled,
    });
    const wasPlaying = state.status === 'playing';
    emit({ speed: nextSpeed });
    if (wasPlaying) {
      restartCurrentSegment();
    }
  };

  const setVolume = (vol: number) => {
    const nextVol = clampVolume(vol);
    const nextMuted = nextVol === 0 ? true : false;
    savePrefs(storage, {
      speed: state.speed,
      volume: nextVol,
      muted: nextMuted,
      repeatEnabled: state.repeatEnabled,
    });
    const wasPlaying = state.status === 'playing';
    emit({ volume: nextVol, muted: nextMuted });
    if (wasPlaying) {
      if (nextMuted) {
        cancelHardwareSpeech('muted');
        emit({ status: 'completed', currentPart: null });
      } else {
        restartCurrentSegment();
      }
    }
  };

  const toggleMute = () => {
    const nextMuted = !state.muted;
    const nextVolume = !nextMuted && state.volume === 0 ? 0.8 : state.volume;
    savePrefs(storage, {
      speed: state.speed,
      volume: nextVolume,
      muted: nextMuted,
      repeatEnabled: state.repeatEnabled,
    });
    const wasPlaying = state.status === 'playing';
    emit({ muted: nextMuted, volume: nextVolume });
    if (wasPlaying) {
      if (nextMuted) {
        cancelHardwareSpeech('muted');
        emit({ status: 'completed', currentPart: null });
      } else {
        restartCurrentSegment();
      }
    }
  };

  const setRepeatEnabled = (enabled: boolean) => {
    const nextEnabled = Boolean(enabled);
    savePrefs(storage, {
      speed: state.speed,
      volume: state.volume,
      muted: state.muted,
      repeatEnabled: nextEnabled,
    });
    emit({ repeatEnabled: nextEnabled });
    if (!nextEnabled && awaitingRepeatGap) {
      clearScheduledPause();
      emit({
        status: 'completed',
        currentSegmentIndex: activePlan?.segments.length ?? 0,
        currentPart: null,
        errorMessage: null,
      });
      return;
    }
    if (
      nextEnabled &&
      state.status === 'completed' &&
      activePlan?.eligible &&
      activePlan.segments.length > 0 &&
      !tokensOverAnnounced &&
      !state.muted &&
      state.volume > 0 &&
      supported
    ) {
      const token = sessionToken;
      emit({
        status: 'playing',
        currentSegmentIndex: 0,
        currentPart: activePlan.segments[0].part,
        repeatCount: state.repeatCount + 1,
        errorMessage: null,
      });
      speakSegmentAt(0, token, 'preferred');
    }
  };

  const toggleRepeat = () => {
    setRepeatEnabled(!state.repeatEnabled);
  };

  const dispose = () => {
    awaitingFirstPlayback = null;
    pendingBlockedPlayback = null;
    pendingVoicesRetry = null;
    cancelHardwareSpeech('dispose');
    if (synth && typeof synth.removeEventListener === 'function') {
      try {
        synth.removeEventListener('voiceschanged', handleVoicesChanged);
      } catch {
        // Ignore
      }
    }
    if (attachUnlock && typeof window !== 'undefined') {
      try {
        window.removeEventListener('pointerdown', handleUserGestureUnlock, { capture: true });
        window.removeEventListener('pointerup', handleUserGestureUnlock, { capture: true });
        window.removeEventListener('click', handleUserGestureUnlock, { capture: true });
        window.removeEventListener('touchstart', handleUserGestureUnlock, { capture: true });
        window.removeEventListener('touchend', handleUserGestureUnlock, { capture: true });
        window.removeEventListener('keydown', handleUserGestureUnlock, { capture: true });
      } catch {
        // Ignore
      }
    }
    listeners.clear();
  };

  return {
    getState: (): VoicePlaybackState => state,
    subscribe: (listener: (next: VoicePlaybackState) => void) => {
      listeners.add(listener);
      listener(state);
      return () => {
        listeners.delete(listener);
      };
    },
    syncPreviewOnly,
    speakPracticeAnswer,
    unlock: handleUserGestureUnlock,
    unlockWithShortPhrase,
    pause,
    resume,
    stop,
    replay,
    announceTokensOver,
    setSpeed,
    setVolume,
    toggleMute,
    setRepeatEnabled,
    toggleRepeat,
    dispose,
  };
}

export const voiceAnswerService = createVoiceAnswerController();

export function speakPracticeAnswer(
  result: PracticeResultRecord | null,
  options?: SpeakPracticeOptions
): SpeakPracticeResultOutcome {
  return voiceAnswerService.speakPracticeAnswer(result, options);
}
