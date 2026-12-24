import test from 'node:test';
import assert from 'node:assert/strict';
import type { PracticeResultRecord } from '../../types/study';
import {
  createVoiceAnswerController,
  DEFAULT_VOICE_SPEED,
  selectPreferredEnglishVoice,
  type SpeechSynthesisLike,
  type SpeechSynthesisUtteranceLike,
  type SpeechSynthesisVoiceLike,
} from './voiceAnswerService';
import {
  clearAudioDiagnosticLogs,
  getAudioDiagnosticLogs,
} from './audioDiagnostics';

function makeFakeSynth() {
  const spoken: SpeechSynthesisUtteranceLike[] = [];
  let cancelCount = 0;
  let pauseCount = 0;
  let resumeCount = 0;

  const synth: SpeechSynthesisLike = {
    speak(utterance) {
      spoken.push(utterance);
      utterance.onstart?.({});
    },
    cancel() {
      cancelCount += 1;
    },
    pause() {
      pauseCount += 1;
    },
    resume() {
      resumeCount += 1;
    },
    getVoices() {
      return [
        { name: 'Albert', lang: 'en-US', localService: true },
        { name: 'Google US English', lang: 'en-US', default: false },
        { name: 'French Voice', lang: 'fr-FR', default: false },
      ];
    },
  };

  const createUtterance = (text: string): SpeechSynthesisUtteranceLike => ({
    text,
    lang: 'en-US',
    rate: 1,
    pitch: 1,
    volume: 1,
    voice: null,
    onstart: null,
    onend: null,
    onerror: null,
    onpause: null,
    onresume: null,
  });

  return {
    synth,
    createUtterance,
    spoken,
    getCounts: () => ({ cancelCount, pauseCount, resumeCount }),
  };
}

function makeSampleResult(overrides: Partial<PracticeResultRecord> = {}): PracticeResultRecord {
  return {
    id: 'r-1',
    fingerprint: 'fp-1',
    question: '5. Which organelle produces ATP in eukaryotic cells?',
    options: ['A. Golgi apparatus', 'B. Mitochondria', 'C. Ribosome', 'D. Lysosome'],
    correctOption: 'B',
    answer: 'Mitochondria',
    explanation: 'Mitochondria generate most of the cell supply of ATP through aerobic respiration.',
    confidence: 0.98,
    processingDurationMs: 110,
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

test('selectPreferredEnglishVoice chooses natural neutral English voice and avoids novelty voices', () => {
  const picked = selectPreferredEnglishVoice([
    { name: 'Zarvox', lang: 'en-US', localService: true },
    { name: 'Français', lang: 'fr-FR', default: true },
    { name: 'Google US English', lang: 'en-US', default: false },
    { name: 'Fred', lang: 'en-US', localService: true },
  ]);
  assert.equal(picked?.name, 'Google US English');
});

test('controller defaults to 0.85x speed and speaks segments sequentially without overlap', async () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
    setTimeoutFn: ((fn: () => void) => {
      fn();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: (() => undefined) as typeof clearTimeout,
    repeatUntilNextAnswer: false,
  });

  assert.equal(ctrl.getState().engine, 'browser');
  assert.equal(ctrl.getState().speed, DEFAULT_VOICE_SPEED);
  assert.equal(ctrl.getState().speed, 0.85);
  assert.equal(ctrl.getState().voiceName, 'Google US English');

  const outcome = ctrl.speakPracticeAnswer(makeSampleResult(), {
    trigger: 'auto',
    submissionKey: 'sub-1',
  });
  assert.equal(outcome.started, true);
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(fake.spoken.length, 1);
  assert.equal(fake.spoken[0].text, 'Question number 5.');
  assert.equal(fake.spoken[0].rate, 0.85);

  fake.spoken[0].onend?.({});
  assert.equal(fake.spoken.length, 2);
  assert.equal(fake.spoken[1].text, 'The answer is Option B.');

  fake.spoken[1].onend?.({});
  assert.equal(fake.spoken.length, 3);
  assert.equal(fake.spoken[2].text, 'Mitochondria.');

  fake.spoken[2].onend?.({});
  assert.equal(ctrl.getState().status, 'completed');
  assert.equal(fake.spoken.length, 3);
});

test('duplicate submissionKey with auto trigger does not re-trigger audio, while manual replay does', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  const sample = makeSampleResult();
  assert.equal(
    ctrl.speakPracticeAnswer(sample, { trigger: 'auto', submissionKey: 'sub-42' }).started,
    true
  );
  assert.equal(
    ctrl.speakPracticeAnswer(sample, { trigger: 'auto', submissionKey: 'sub-42' }).reason,
    'duplicate-submission'
  );
  assert.equal(fake.spoken.length, 1);

  assert.equal(ctrl.replay().started, true);
  assert.equal(fake.spoken.length, 2);
});

test('submitting a new answer cancels previous playback before starting the new session', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  ctrl.speakPracticeAnswer(makeSampleResult({ id: 'q1', fingerprint: 'fp1' }), {
    trigger: 'auto',
    submissionKey: 'sub-q1',
  });
  const firstUtterance = fake.spoken[0];

  ctrl.speakPracticeAnswer(
    makeSampleResult({
      id: 'q2',
      fingerprint: 'fp2',
      question: '6. What is 2 + 2?',
      options: ['A. 3', 'B. 4', 'C. 5', 'D. 6'],
      correctOption: 'B',
      answer: '4',
    }),
    { trigger: 'auto', submissionKey: 'sub-q2' }
  );

  // Stale handler from old utterance is detached; cancel() called only when replacing active speech
  assert.equal(firstUtterance.onend, null);
  assert.equal(fake.getCounts().cancelCount, 1);
  assert.equal(fake.spoken[1].text, 'Question number 6.');
});

test('pause, resume, stop, speed, and volume controls update playback state cleanly', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'sub-ctrl' });
  ctrl.pause();
  assert.equal(ctrl.getState().status, 'paused');
  assert.equal(fake.getCounts().pauseCount, 1);

  ctrl.resume();
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(fake.getCounts().resumeCount, 1);

  ctrl.setSpeed(1.25);
  assert.equal(ctrl.getState().speed, 1.25);
  assert.equal(fake.spoken[fake.spoken.length - 1].rate, 1.25);

  ctrl.setVolume(0.5);
  assert.equal(ctrl.getState().volume, 0.5);
  assert.equal(fake.spoken[fake.spoken.length - 1].volume, 0.5);

  ctrl.stop();
  assert.equal(ctrl.getState().status, 'stopped');
});

test('blocked autoplay permission and empty results surface clear statuses without skipping low-confidence answers', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'sub-block' });
  fake.spoken[0].onerror?.({ error: 'not-allowed' });
  assert.equal(ctrl.getState().status, 'blocked');
  assert.match(ctrl.getState().errorMessage ?? '', /play audio/i);

  // Low-confidence / incomplete answer MUST speak automatically instead of skipping
  const incompleteSpoken = ctrl.speakPracticeAnswer(
    makeSampleResult({ id: 'r-inc', fingerprint: 'fp-inc', isIncomplete: true, confidence: 0.4 }),
    {
      trigger: 'auto',
      submissionKey: 'sub-inc',
    }
  );
  assert.equal(incompleteSpoken.started, true);
  assert.equal(ctrl.getState().status, 'playing');

  // Completely empty result with no answer, option, or explanation is skipped safely
  const emptyResult = ctrl.speakPracticeAnswer(
    makeSampleResult({
      id: 'r-empty',
      fingerprint: 'fp-empty',
      correctOption: 'N/A',
      answer: '',
      explanation: '',
    }),
    {
      trigger: 'auto',
      submissionKey: 'sub-empty',
    }
  );
  assert.equal(emptyResult.started, false);
  assert.equal(emptyResult.reason, 'ineligible');
  assert.equal(ctrl.getState().status, 'skipped');
});

test('unsupported SpeechSynthesis degrades gracefully to unavailable status', () => {
  const ctrl = createVoiceAnswerController({
    synth: null,
    storage: null,
  });

  assert.equal(ctrl.getState().supported, false);
  assert.equal(ctrl.getState().status, 'unavailable');
  const outcome = ctrl.speakPracticeAnswer(makeSampleResult(), {
    trigger: 'auto',
    submissionKey: 'sub-unsup',
  });
  assert.equal(outcome.started, false);
  assert.equal(outcome.reason, 'unsupported');
  assert.equal(ctrl.getState().hasResult, true);
});

test('selectPreferredEnglishVoice strongly prefers local on-device voices over remote cloud voices', () => {
  const picked = selectPreferredEnglishVoice([
    { name: 'Google US English', lang: 'en-US', localService: false },
    { name: 'Samantha', lang: 'en-US', localService: true },
  ]);
  assert.equal(picked?.name, 'Samantha');
});

test('voice fallback cascade recovers from failing voices to another local voice then system default without showing an error', () => {
  const spoken: SpeechSynthesisUtteranceLike[] = [];
  const voices = [
    { name: 'Google US English', lang: 'en-US', localService: false },
    { name: 'Samantha', lang: 'en-US', localService: true },
    { name: 'Local English', lang: 'en-GB', localService: true },
  ];
  const synth: SpeechSynthesisLike = {
    speak(u) {
      spoken.push(u);
      // Fail the first two voice-pinned utterances; succeed on system default (no voice forced)
      if (u.voice !== null) {
        u.onerror?.({ error: 'synthesis-failed' });
      } else {
        u.onstart?.({});
      }
    },
    cancel() {},
    pause() {},
    resume() {},
    getVoices: () => voices,
  };

  const ctrl = createVoiceAnswerController({
    synth,
    createUtterance: (text) => ({
      text,
      lang: 'en-US',
      rate: 1,
      pitch: 1,
      volume: 1,
      voice: null,
      onstart: null,
      onend: null,
      onerror: null,
    }),
    storage: null,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'sub-fb' });
  assert.equal(spoken.length, 3);
  assert.equal(spoken[0].voice?.name, 'Samantha');
  assert.equal(spoken[1].voice?.name, 'Local English');
  assert.equal(spoken[2].voice, null);
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(ctrl.getState().errorMessage, null);
});

test('same-tick cancel+speak is deferred by cancelSettleMs when replacing active speech', () => {
  const fake = makeFakeSynth();
  const scheduled: Array<{ fn: () => void; ms: number }> = [];
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
    cancelSettleMs: 60,
    setTimeoutFn: ((fn: () => void, ms?: number) => {
      scheduled.push({ fn, ms: ms ?? 0 });
      return scheduled.length as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: (() => undefined) as typeof clearTimeout,
  });

  ctrl.speakPracticeAnswer(makeSampleResult({ id: 'a1', fingerprint: 'fp-a1' }), {
    trigger: 'auto',
    submissionKey: 'sub-a1',
  });
  assert.equal(fake.spoken.length, 1);

  ctrl.speakPracticeAnswer(makeSampleResult({ id: 'a2', fingerprint: 'fp-a2', question: '9. What is 3+3?' }), {
    trigger: 'auto',
    submissionKey: 'sub-a2',
  });
  // Not called synchronously in the same tick as cancel()
  assert.equal(fake.spoken.length, 1);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 60);

  scheduled[0].fn();
  assert.equal(fake.spoken.length, 2);
  assert.equal(fake.spoken[1].text, 'Question number 9.');
});

test('unlock() automatically plays a blocked answer on next user gesture', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'sub-unlock' });
  fake.spoken[0].onerror?.({ error: 'not-allowed' });
  assert.equal(ctrl.getState().status, 'blocked');

  ctrl.unlock();
  assert.equal(fake.spoken.length, 2);
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(ctrl.getState().errorMessage, null);
});

test('zero-voice synthesis-failed degrades to unavailable and auto-retries when voiceschanged delivers voices', () => {
  let voices: Array<{ name: string; lang: string; localService: boolean }> = [];
  const listeners = new Map<string, () => void>();
  const spoken: SpeechSynthesisUtteranceLike[] = [];

  const synth: SpeechSynthesisLike = {
    speak(u) {
      spoken.push(u);
      if (voices.length === 0) {
        u.onerror?.({ error: 'synthesis-failed' });
      } else {
        u.onstart?.({});
      }
    },
    cancel() {},
    pause() {},
    resume() {},
    getVoices: () => voices,
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
  };

  const ctrl = createVoiceAnswerController({
    synth,
    createUtterance: (text) => ({
      text,
      lang: 'en-US',
      rate: 1,
      pitch: 1,
      volume: 1,
      voice: null,
      onstart: null,
      onend: null,
      onerror: null,
    }),
    storage: null,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'sub-late' });
  assert.equal(ctrl.getState().status, 'unavailable');

  // Voices finish loading asynchronously
  voices = [{ name: 'Samantha', lang: 'en-US', localService: true }];
  listeners.get('voiceschanged')?.();

  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(ctrl.getState().voiceName, 'Samantha');
  assert.equal(ctrl.getState().errorMessage, null);
});

test('incomplete and low-confidence results auto-speak cleanly and replay works with fallbackResult when activeResult is null', () => {
  clearAudioDiagnosticLogs();
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  // Calling replay with no active or fallback result reports a visible error instead of silent no-op
  const emptyOutcome = ctrl.replay();
  assert.equal(emptyOutcome.started, false);
  assert.equal(emptyOutcome.reason, 'empty');
  assert.equal(ctrl.getState().status, 'error');

  // Auto-audio NEVER skips incomplete or low-confidence results
  const incompleteResult = makeSampleResult({ isIncomplete: true, confidence: 0.42 });
  const autoOutcome = ctrl.speakPracticeAnswer(incompleteResult, {
    trigger: 'auto',
    submissionKey: 'inc-auto',
  });
  assert.equal(autoOutcome.started, true);
  assert.equal(ctrl.getState().status, 'playing');
  assert.ok(fake.spoken.length >= 1);

  const manualOutcome = ctrl.replay(incompleteResult);
  assert.equal(manualOutcome.started, true);
  assert.equal(ctrl.getState().status, 'playing');
  assert.ok(fake.spoken.length >= 2);

  const events = new Set(getAudioDiagnosticLogs().map((e) => e.event));
  assert.ok(events.has('audio-replay-clicked'));
  assert.ok(events.has('audio-request-created'));
  assert.ok(events.has('audio-text-received'));
  assert.ok(events.has('audio-voice-ready'));
  assert.ok(events.has('audio-playback-error'));
});

test('synth preserves fallback stage across subsequent segments after preferred voice fails', () => {
  const voices: SpeechSynthesisVoiceLike[] = [
    { name: 'Google US English', lang: 'en-US', localService: false },
    { name: 'Samantha', lang: 'en-US', localService: true },
  ];
  const spoken: SpeechSynthesisUtteranceLike[] = [];
  const synth: SpeechSynthesisLike = {
    speak(u) {
      spoken.push(u);
    },
    cancel() {},
    pause() {},
    resume() {},
    getVoices: () => voices,
  };
  const createUtterance = (text: string): SpeechSynthesisUtteranceLike => ({
    text,
    lang: 'en-US',
    rate: 1,
    pitch: 1,
    volume: 1,
    voice: null,
    onstart: null,
    onend: null,
    onerror: null,
  });
  const ctrl = createVoiceAnswerController({
    synth,
    createUtterance,
    storage: null,
    cancelSettleMs: 0,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'stage-keep' });
  const firstAttempt = spoken[0];
  assert.equal(firstAttempt.voice?.name, 'Samantha'); // preferred local first

  // Simulate preferred voice failing -> falls back to default stage
  firstAttempt.onerror?.({ error: 'synthesis-failed' });
  const secondAttempt = spoken[1];
  assert.equal(secondAttempt.voice, null); // default stage

  // Finishing segment 0 should keep default stage (not bounce back to preferred)
  secondAttempt.onend?.({});
  assert.equal(ctrl.getState().errorMessage, null);
});

test('auto trigger speaks strictly once per question fingerprint, then speaks automatically for new questions', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
    setTimeoutFn: ((fn: () => void) => {
      fn();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: (() => undefined) as typeof clearTimeout,
    repeatUntilNextAnswer: false,
  });

  const q1First = makeSampleResult({ id: 'scan-1', fingerprint: 'fp-same' });
  const q1Rescan = makeSampleResult({ id: 'scan-2', fingerprint: 'fp-same' });
  const q2New = makeSampleResult({
    id: 'scan-3',
    fingerprint: 'fp-new',
    question: '6. Which planet is known as the Red Planet?',
    options: ['A. Venus', 'B. Jupiter', 'C. Mars', 'D. Saturn'],
    correctOption: 'C',
    answer: 'Mars',
  });

  assert.equal(
    ctrl.speakPracticeAnswer(q1First, { trigger: 'auto', submissionKey: 'scan-1::fp-same' }).started,
    true
  );
  assert.equal(fake.spoken.length, 1);
  assert.equal(fake.spoken[0].text, 'Question number 5.');
  fake.spoken[0].onend?.({});
  assert.equal(fake.spoken.length, 2);
  assert.equal(fake.spoken[1].text, 'The answer is Option B.');
  fake.spoken[1].onend?.({});
  assert.equal(fake.spoken.length, 3);
  assert.equal(fake.spoken[2].text, 'Mitochondria.');
  fake.spoken[2].onend?.({});
  assert.equal(ctrl.getState().status, 'completed');

  // Same question arriving later with a different id / submissionKey must not auto-speak again
  const duplicate = ctrl.speakPracticeAnswer(q1Rescan, {
    trigger: 'auto',
    submissionKey: 'scan-2::fp-same',
  });
  assert.equal(duplicate.started, false);
  assert.equal(duplicate.reason, 'duplicate-submission');
  assert.equal(fake.spoken.length, 3);

  // Manual Replay must still speak cleanly when requested by the user
  assert.equal(ctrl.replay(q1Rescan).started, true);
  assert.equal(fake.spoken.length, 4);
  assert.equal(fake.spoken[3].text, 'Question number 5.');

  // New question automatically speaks its question number, option, and answer once
  assert.equal(
    ctrl.speakPracticeAnswer(q2New, { trigger: 'auto', submissionKey: 'scan-3::fp-new' }).started,
    true
  );
  assert.equal(fake.spoken.length, 5);
  assert.equal(fake.spoken[4].text, 'Question number 6.');
});

test('abstained and low-confidence auto-triggers still play automatically and never skip', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  const lowConfidence = makeSampleResult({
    id: 'q-low',
    fingerprint: 'fp-low',
    confidence: 0.35,
    isIncomplete: true,
    verification: {
      complexity: 'simple',
      checksPerformed: [],
      verified: false,
      abstained: true,
      inputClassification: 'partially-recognized',
    },
  });
  const first = ctrl.speakPracticeAnswer(lowConfidence, {
    trigger: 'auto',
    submissionKey: 'sub-low-1',
  });
  assert.equal(first.started, true);
  assert.equal(ctrl.getState().status, 'playing');
  assert.ok(fake.spoken.length >= 1);
});

test('announceTokensOver speaks "AI tokens over." once cleanly via local synth without blocking replay', () => {
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
  });

  ctrl.announceTokensOver();
  assert.equal(fake.spoken.length, 1);
  assert.equal(fake.spoken[0].text, 'AI tokens over.');
  assert.equal(ctrl.getState().status, 'playing');
  fake.spoken[0].onend?.({});
  assert.equal(ctrl.getState().status, 'stopped');

  // Repeating announceTokensOver does not spam speech
  ctrl.announceTokensOver();
  assert.equal(fake.spoken.length, 1);

  // Local speech for solved answers continues working cleanly
  const nextOutcome = ctrl.speakPracticeAnswer(makeSampleResult({ id: 'q-ok', fingerprint: 'fp-ok' }), {
    trigger: 'auto',
    submissionKey: 'sub-ok',
  });
  assert.equal(nextOutcome.started, true);
  assert.equal(fake.spoken.length, 2);
  assert.equal(fake.spoken[1].text, 'Question number 5.');
});

test('records structured local audio diagnostic events across playback lifecycle and replay', () => {
  clearAudioDiagnosticLogs();
  const fake = makeFakeSynth();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
    setTimeoutFn: ((fn: () => void) => {
      fn();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: (() => undefined) as typeof clearTimeout,
    repeatUntilNextAnswer: false,
  });

  ctrl.speakPracticeAnswer(makeSampleResult(), { trigger: 'auto', submissionKey: 'diag-1' });
  fake.spoken[0].onend?.({});
  fake.spoken[1].onend?.({});
  fake.spoken[2].onend?.({});
  ctrl.replay();

  const events = getAudioDiagnosticLogs().map((e) => e.event);
  assert.ok(events.includes('audio-request-created'));
  assert.ok(events.includes('audio-text-received'));
  assert.ok(events.includes('audio-voice-ready'));
  assert.ok(events.includes('audio-playback-start'));
  assert.ok(events.includes('audio-playback-progress'));
  assert.ok(events.includes('audio-playback-end'));
  assert.ok(events.includes('audio-replay-clicked'));
});

test('silent primer does not delay first-question playback and does not permanently lock out failed unlock', () => {
  const spoken: SpeechSynthesisUtteranceLike[] = [];
  const scheduledDelays: number[] = [];
  const synth: SpeechSynthesisLike = {
    speak(u) {
      spoken.push(u);
      // Do NOT fire onstart/onend for the primer to simulate a browser swallowing whitespace primer
    },
    cancel() {},
    pause() {},
    resume() {},
    getVoices: () => [{ name: 'Google US English', lang: 'en-US', default: true }],
  };
  const createUtterance = (text: string): SpeechSynthesisUtteranceLike => ({
    text,
    lang: 'en-US',
    rate: 1,
    pitch: 1,
    volume: 1,
    voice: null,
    onstart: null,
    onend: null,
    onerror: null,
  });

  const ctrl = createVoiceAnswerController({
    synth,
    createUtterance,
    storage: null,
    cancelSettleMs: 60,
    setTimeoutFn: ((fn: () => void, ms?: number) => {
      scheduledDelays.push(ms ?? 0);
      fn();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: (() => undefined) as typeof clearTimeout,
  });

  ctrl.unlock();
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, ' ');

  // First solved answer must speak synchronously without a 60ms cancel settle delay
  const outcome = ctrl.speakPracticeAnswer(makeSampleResult({ id: 'first-q', fingerprint: 'fp-first-q' }), {
    trigger: 'auto',
    submissionKey: 'first-q::fp-first-q',
  });
  assert.equal(outcome.started, true);
  assert.equal(scheduledDelays.length, 0);
  assert.equal(spoken.length, 2);
  assert.equal(spoken[1].text, 'Question number 5.');
});

test('tap-anywhere unlock enables audioUnlocked on first tap, retries silently stalled first question, and auto-speaks subsequent questions', () => {
  const spoken: SpeechSynthesisUtteranceLike[] = [];
  let browserUnlocked = false;
  const synth: SpeechSynthesisLike = {
    speak(u) {
      spoken.push(u);
      // Simulate mobile browser silently ignoring autoplay before the user's first tap
      if (!browserUnlocked) return;
      u.onstart?.({});
    },
    cancel() {},
    pause() {},
    resume() {},
    getVoices: () => [{ name: 'Google US English', lang: 'en-US', default: true, localService: true }],
  };
  const createUtterance = (text: string): SpeechSynthesisUtteranceLike => ({
    text,
    lang: 'en-US',
    rate: 1,
    pitch: 1,
    volume: 1,
    voice: null,
    onstart: null,
    onend: null,
    onerror: null,
  });

  const ctrl = createVoiceAnswerController({
    synth,
    createUtterance,
    storage: null,
    setTimeoutFn: ((fn: () => void) => {
      fn();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: (() => undefined) as typeof clearTimeout,
    repeatUntilNextAnswer: false,
  });

  assert.equal(ctrl.getState().audioUnlocked, false);

  // First question arrives before any tap; browser silently swallows speak()
  ctrl.speakPracticeAnswer(
    makeSampleResult({ id: 'q1', fingerprint: 'fp-q1' }),
    { trigger: 'auto', submissionKey: 'q1::fp-q1' }
  );
  assert.equal(spoken.length, 1);
  assert.equal(ctrl.getState().audioUnlocked, false);

  // User taps anywhere on scanner screen (e.g., camera preview click) -> unlocks & immediately replays stalled first question
  browserUnlocked = true;
  const tapEvent = { type: 'click', target: null } as unknown as Event;
  ctrl.unlock(tapEvent);
  assert.equal(ctrl.getState().audioUnlocked, true);
  assert.equal(spoken.length, 2);
  assert.equal(spoken[1].text, 'Question number 5.');

  // Complete first question
  spoken[1].onend?.({});
  spoken[2].onend?.({});
  spoken[3].onend?.({});
  assert.equal(ctrl.getState().status, 'completed');

  // New question arrives -> speaks automatically with zero extra tap needed
  const next = ctrl.speakPracticeAnswer(
    makeSampleResult({
      id: 'q2',
      fingerprint: 'fp-q2',
      question: '6. Which planet is red?',
      options: ['A. Earth', 'B. Mars'],
      correctOption: 'B',
      answer: 'Mars',
    }),
    { trigger: 'auto', submissionKey: 'q2::fp-q2' }
  );
  assert.equal(next.started, true);
  assert.equal(spoken[4].text, 'Question number 6.');
});

test('unlockWithShortPhrase speaks only the short phrase ("Answer is A") and unlocks audio playback', () => {
  const spoken: SpeechSynthesisUtteranceLike[] = [];
  const synth: SpeechSynthesisLike = {
    speak(u) {
      spoken.push(u);
      u.onstart?.({});
    },
    cancel() {},
    pause() {},
    resume() {},
    getVoices: () => [{ name: 'Google US English', lang: 'en-US', default: true, localService: true }],
  };
  const createUtterance = (text: string): SpeechSynthesisUtteranceLike => ({
    text,
    lang: 'en-US',
    rate: 1,
    pitch: 1,
    volume: 1,
    voice: null,
    onstart: null,
    onend: null,
    onerror: null,
  });

  const ctrl = createVoiceAnswerController({
    synth,
    createUtterance,
    storage: null,
    setTimeoutFn: ((fn: () => void) => {
      fn();
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    clearTimeoutFn: (() => undefined) as typeof clearTimeout,
  });

  assert.equal(ctrl.getState().audioUnlocked, false);
  const res = ctrl.unlockWithShortPhrase('Answer is A');
  assert.equal(res.spoken, true);
  assert.equal(ctrl.getState().audioUnlocked, true);
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, 'Answer is A');
});

function makeManualTimer() {
  let nextId = 1;
  const tasks = new Map<number, { fn: () => void; ms: number }>();
  const setTimeoutFn = ((fn: () => void, ms?: number) => {
    const id = nextId++;
    tasks.set(id, { fn, ms: ms ?? 0 });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  const clearTimeoutFn = ((id: ReturnType<typeof setTimeout>) => {
    tasks.delete(id as unknown as number);
  }) as typeof clearTimeout;
  const flushNext = () => {
    const entry = tasks.entries().next();
    if (entry.done) return null;
    const [id, task] = entry.value;
    tasks.delete(id);
    task.fn();
    return task.ms;
  };
  const flushByDelay = (targetMs: number) => {
    for (const [id, task] of tasks.entries()) {
      if (task.ms === targetMs) {
        tasks.delete(id);
        task.fn();
        return true;
      }
    }
    return false;
  };
  return {
    setTimeoutFn,
    clearTimeoutFn,
    flushNext,
    flushByDelay,
    pendingCount: () => tasks.size,
  };
}

test('continuous repeat loops the current answer again and again until a new answer arrives', () => {
  const fake = makeFakeSynth();
  const timer = makeManualTimer();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
    repeatGapMs: 2200,
    setTimeoutFn: timer.setTimeoutFn,
    clearTimeoutFn: timer.clearTimeoutFn,
  });

  assert.equal(ctrl.getState().repeatEnabled, true);
  assert.equal(ctrl.getState().repeatCount, 0);

  // Start Q1
  ctrl.speakPracticeAnswer(makeSampleResult({ id: 'rep-1', fingerprint: 'fp-rep-1' }), {
    trigger: 'auto',
    submissionKey: 'rep-1::fp-rep-1',
  });
  assert.equal(fake.spoken.length, 1);
  assert.equal(fake.spoken[0].text, 'Question number 5.');

  // Finish pass 1
  fake.spoken[0].onend?.({});
  timer.flushNext();
  fake.spoken[1].onend?.({});
  timer.flushNext();
  fake.spoken[2].onend?.({});

  // Must stay playing and schedule repeat gap instead of completing
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(ctrl.getState().repeatCount, 1);
  assert.equal(timer.pendingCount(), 1);
  const gapDelay = timer.flushNext();
  assert.equal(gapDelay, 2200);

  // Pass 2 starts from segment 0
  assert.equal(fake.spoken.length, 4);
  assert.equal(fake.spoken[3].text, 'Question number 5.');
  fake.spoken[3].onend?.({});
  timer.flushNext();
  fake.spoken[4].onend?.({});
  timer.flushNext();
  fake.spoken[5].onend?.({});

  assert.equal(ctrl.getState().repeatCount, 2);
  assert.equal(timer.pendingCount(), 1);

  // New answer arrives during the repeat gap -> immediately cancels Q1 repeat and resets repeatCount
  const q2 = makeSampleResult({
    id: 'rep-2',
    fingerprint: 'fp-rep-2',
    question: '7. Which planet is closest to the Sun?',
    options: ['A. Mercury', 'B. Venus', 'C. Mars', 'D. Earth'],
    correctOption: 'A',
    answer: 'Mercury',
  });
  ctrl.speakPracticeAnswer(q2, { trigger: 'auto', submissionKey: 'rep-2::fp-rep-2' });
  assert.equal(ctrl.getState().repeatCount, 0);
  assert.equal(fake.spoken.length, 7);
  assert.equal(fake.spoken[6].text, 'Question number 7.');
});

test('stop, pause during gap, mute, disabling repeat, and announceTokensOver halt repeating cleanly', () => {
  const fake = makeFakeSynth();
  const timer = makeManualTimer();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
    repeatGapMs: 1500,
    setTimeoutFn: timer.setTimeoutFn,
    clearTimeoutFn: timer.clearTimeoutFn,
  });

  const q1 = makeSampleResult({ id: 'stop-1', fingerprint: 'fp-stop-1' });
  ctrl.speakPracticeAnswer(q1, { trigger: 'auto', submissionKey: 'stop-1::fp-stop-1' });
  fake.spoken[0].onend?.({});
  timer.flushNext();
  fake.spoken[1].onend?.({});
  timer.flushNext();
  fake.spoken[2].onend?.({});

  // Pause during repeat gap cancels pending repeat and resume restarts at segment 0
  assert.equal(timer.pendingCount(), 1);
  ctrl.pause();
  assert.equal(ctrl.getState().status, 'paused');
  assert.equal(timer.pendingCount(), 0);
  ctrl.resume();
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(fake.spoken[3].text, 'Question number 5.');

  // Disabling repeat during gap finishes cleanly with status 'completed'
  fake.spoken[3].onend?.({});
  timer.flushNext();
  fake.spoken[4].onend?.({});
  timer.flushNext();
  fake.spoken[5].onend?.({});
  assert.equal(timer.pendingCount(), 1);
  ctrl.setRepeatEnabled(false);
  assert.equal(ctrl.getState().repeatEnabled, false);
  assert.equal(ctrl.getState().status, 'completed');
  assert.equal(timer.pendingCount(), 0);

  // Re-enabling repeat resumes speaking immediately
  ctrl.setRepeatEnabled(true);
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(fake.spoken[6].text, 'Question number 5.');

  // Stop cancels repeating immediately
  ctrl.stop();
  assert.equal(ctrl.getState().status, 'stopped');
  assert.equal(timer.pendingCount(), 0);

  // Mute halts active repeating loop
  ctrl.replay(q1);
  assert.equal(ctrl.getState().status, 'playing');
  ctrl.toggleMute();
  assert.equal(ctrl.getState().muted, true);
  assert.equal(ctrl.getState().status, 'completed');
  assert.equal(timer.pendingCount(), 0);

  // Unmute + tokensOver stops repeating after single notice
  ctrl.toggleMute();
  ctrl.replay(q1);
  ctrl.announceTokensOver();
  const lastNotice = fake.spoken[fake.spoken.length - 1];
  assert.equal(lastNotice.text, 'AI tokens over.');
  lastNotice.onend?.({});
  assert.equal(ctrl.getState().status, 'stopped');
  assert.equal(timer.pendingCount(), 0);
});

test('hung-utterance watchdog recovers when browser TTS silently drops onend/onerror', () => {
  const fake = makeFakeSynth();
  const timer = makeManualTimer();
  const ctrl = createVoiceAnswerController({
    synth: fake.synth,
    createUtterance: fake.createUtterance,
    storage: null,
    repeatGapMs: 2200,
    utteranceWatchdogMs: 5000,
    setTimeoutFn: timer.setTimeoutFn,
    clearTimeoutFn: timer.clearTimeoutFn,
  });

  ctrl.speakPracticeAnswer(makeSampleResult({ id: 'wd-1', fingerprint: 'fp-wd-1' }), {
    trigger: 'auto',
    submissionKey: 'wd-1::fp-wd-1',
  });
  assert.equal(fake.spoken.length, 1);

  // Do NOT fire onend or onerror; trigger the watchdog timeout instead
  assert.equal(timer.flushByDelay(5000), true);
  assert.ok(fake.getCounts().cancelCount >= 1);

  // Inter-segment pause fires -> advances to segment 1 automatically
  timer.flushNext();
  assert.equal(fake.spoken.length, 2);
  assert.equal(fake.spoken[1].text, 'The answer is Option B.');

  // Trigger watchdog for segment 1 and segment 2 -> loops back to repeat gap cleanly
  assert.equal(timer.flushByDelay(5000), true);
  timer.flushNext();
  assert.equal(fake.spoken.length, 3);
  assert.equal(fake.spoken[2].text, 'Mitochondria.');

  assert.equal(timer.flushByDelay(5000), true);
  assert.equal(ctrl.getState().status, 'playing');
  assert.equal(ctrl.getState().repeatCount, 1);
  assert.equal(timer.flushByDelay(2200), true);
  assert.equal(fake.spoken.length, 4);
  assert.equal(fake.spoken[3].text, 'Question number 5.');
});
