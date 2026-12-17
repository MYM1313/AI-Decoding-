import test from 'node:test';
import assert from 'node:assert/strict';
import { pairingService } from './pairingService';
import { companionStorage, generateCryptographicDeviceCredential } from './companionStorage';
import {
  getSupabaseConfigStatus,
  initializeSupabaseClient,
  isForbiddenSecretKey,
  resetSupabaseClientForTesting,
  validateSupabaseCredentials,
} from '../supabase/supabaseClient';
import {
  generateSecurePairingCode,
  normalizePairingCode,
} from '../supabase/studySyncRepository';
import {
  getChannelNameForPairingCode,
  getChannelNameForSession,
} from '../supabase/realtimeCompanionService';

test('validateSupabaseCredentials rejects service_role and secret keys', () => {
  assert.equal(isForbiddenSecretKey('sb_secret_abcdef12345'), true);

  const serviceRolePayload = Buffer.from(
    JSON.stringify({ role: 'service_role', iss: 'supabase' })
  ).toString('base64url');
  const fakeServiceJwt = `eyJhbGciOiJIUzI1NiJ9.${serviceRolePayload}.signature`;
  assert.equal(isForbiddenSecretKey(fakeServiceJwt), true);

  const res = validateSupabaseCredentials('https://example.supabase.co', fakeServiceJwt);
  assert.equal(res.valid, false);
  assert.match(res.error ?? '', /forbidden/i);
});

test('validateSupabaseCredentials validates HTTPS URLs and publishable keys', () => {
  const httpRes = validateSupabaseCredentials('http://example.supabase.co', 'sb_publishable_123');
  assert.equal(httpRes.valid, false);

  const okRes = validateSupabaseCredentials('https://example.supabase.co', 'sb_publishable_123');
  assert.equal(okRes.valid, true);
  assert.equal(okRes.urlHost, 'example.supabase.co');
});

test('Supabase client initializes cleanly with configured URL and publishable key', () => {
  resetSupabaseClientForTesting();
  const status = getSupabaseConfigStatus();
  assert.equal(status.configured, true);
  assert.equal(status.hasPublishableKey, true);
  assert.ok(status.urlHost);

  const client = initializeSupabaseClient();
  assert.ok(client);
  assert.ok(client.auth);
  assert.ok(client.realtime);
});

test('pairingService rejects short pairing codes without creating fake sessions', async () => {
  await assert.rejects(async () => {
    await pairingService.pairDevice('ab');
  }, /Invalid pairing code/);
});

test('pairingService invalidates null, incomplete, or credential-less sessions', async () => {
  const nullOutcome = await pairingService.validateSession(null);
  assert.equal(nullOutcome.valid, false);

  const emptyOutcome = await pairingService.validateSession({
    sessionId: '',
    deviceId: '',
    deviceName: '',
    pairedAt: '',
    pairingCode: '',
    deviceCredential: '',
  });
  assert.equal(emptyOutcome.valid, false);

  const shortCredOutcome = await pairingService.validateSession({
    sessionId: 'sess-1',
    deviceId: 'dev-1',
    deviceName: 'Phone B',
    pairedAt: new Date().toISOString(),
    pairingCode: 'K9M2P4',
    deviceCredential: 'short',
  });
  assert.equal(shortCredOutcome.valid, false);
});

test('generateCryptographicDeviceCredential creates unique 64-char hex tokens and companionStorage persists in localStorage', () => {
  const c1 = generateCryptographicDeviceCredential();
  const c2 = generateCryptographicDeviceCredential();
  assert.match(c1, /^[a-f0-9]{64}$/);
  assert.match(c2, /^[a-f0-9]{64}$/);
  assert.notEqual(c1, c2);

  const store = new Map<string, string>();
  const prevStorage = (globalThis as Record<string, unknown>).localStorage;
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };

  try {
    const sample = {
      sessionId: 'sess-123',
      deviceId: 'dev-456',
      deviceName: 'Companion Phone',
      pairingCode: 'K9M2P4',
      deviceCredential: c1,
      pairedAt: '2026-12-12T10:00:00.000Z',
    };
    companionStorage.saveSession(sample);
    const loaded = companionStorage.loadSession();
    assert.deepEqual(loaded, {
      ...sample,
      expiresAt: undefined,
      authUserId: undefined,
    });

    companionStorage.clearSession();
    assert.equal(companionStorage.loadSession(), null);
  } finally {
    if (prevStorage === undefined) {
      delete (globalThis as Record<string, unknown>).localStorage;
    } else {
      (globalThis as Record<string, unknown>).localStorage = prevStorage;
    }
  }
});

test('normalizePairingCode and generateSecurePairingCode produce short 6-char codes', () => {
  assert.equal(normalizePairingCode('  k9m2p4  '), 'K9M2P4');
  assert.equal(normalizePairingCode('abc!@#123'), 'ABC123');
  assert.equal(getChannelNameForPairingCode('k9m2p4'), 'study_companion_k9m2p4');
  assert.equal(getChannelNameForSession('sess-123'), 'study_session_sess-123');

  const generated = generateSecurePairingCode();
  assert.match(generated, /^[A-Z2-9]{6}$/);
});

test('companionStorage keeps clientDeviceKey stable across disconnects and repeated loads', () => {
  const store = new Map<string, string>();
  const prevStorage = (globalThis as Record<string, unknown>).localStorage;
  (globalThis as Record<string, unknown>).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };

  try {
    const deviceKeyA1 = companionStorage.getOrCreateClientDeviceKey();
    const deviceKeyA2 = companionStorage.getOrCreateClientDeviceKey();
    assert.equal(deviceKeyA1, deviceKeyA2);

    // Clearing active paired session on disconnect preserves clientDeviceKey for clean reconnects
    companionStorage.clearSession();
    assert.equal(companionStorage.getOrCreateClientDeviceKey(), deviceKeyA1);
  } finally {
    if (prevStorage === undefined) {
      delete (globalThis as Record<string, unknown>).localStorage;
    } else {
      (globalThis as Record<string, unknown>).localStorage = prevStorage;
    }
  }
});

test('DEFAULT_SCANNER_SETTINGS uses 1280px resolution, 320ms scene cadence, and 3s cooldown', async () => {
  const { DEFAULT_SCANNER_SETTINGS } = await import('../storage/indexedDbAdapter');
  assert.equal(DEFAULT_SCANNER_SETTINGS.imageMaxDimension, 1280);
  assert.equal(DEFAULT_SCANNER_SETTINGS.samplingIntervalMs, 320);
  assert.equal(DEFAULT_SCANNER_SETTINGS.cooldownMs, 3000);
});

test('ReceivedContentCard omits Explanation & Key Points and cutoff text while retaining accuracy and uncertainty indicators', async () => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { ReceivedContentCard } = await import('../../components/companion/ReceivedContentCard');
  const { CompactResultPanel } = await import('../../components/CompactResultPanel');

  const html = renderToStaticMarkup(
    React.createElement(ReceivedContentCard, {
      connectionState: 'connected',
      content: {
        id: 'item-clean-1',
        question: 'What is 6 * 7?',
        options: ['A. 36', 'B. 42', 'C. 48'],
        correctOption: 'B',
        answer: '42',
        explanation:
          'Important: [Incomplete / Blurry Scan] Low OCR confidence (24%). Check math symbols or wording before trusting. Question stem ends mid-clause or looks cut off.\n\nDetailed secret explanation text that should not render.',
        confidence: 0.62,
        timestamp: '2026-12-16T10:00:00.000Z',
        status: 'active',
        isIncomplete: true,
        ambiguity:
          'Low OCR confidence (24%). Check math symbols or wording before trusting. Question stem ends mid-clause or looks cut off.',
      },
    })
  );

  assert.equal(html.includes('Explanation &amp; Key Points'), false);
  assert.equal(html.includes('Detailed secret explanation text that should not render.'), false);
  assert.equal(html.includes('Check math symbols'), false);
  assert.equal(html.includes('looks cut off'), false);
  assert.equal(html.includes('62% Confidence'), true);
  assert.equal(html.includes('Estimated Solving Time:'), true);
  assert.equal(html.includes('Incomplete or Blurry Scan — Calculated Possibility'), true);
  assert.equal(html.includes('Low OCR confidence (24%) · Confidence 62%'), true);
  assert.equal(html.includes('Possible'), true);

  // Verify exact Companion vertical ordering:
  // Estimated Solving Time (separate box) -> <article> Answer Options -> Possible Answer panel -> Question panel
  const timerIdx = html.indexOf('data-testid="estimated-solving-time-panel"');
  const articleIdx = html.indexOf('<article');
  const optionsIdx = html.indexOf('Answer Options');
  const answerPanelIdx = html.indexOf('data-testid="companion-answer-panel"');
  const questionPanelIdx = html.indexOf('data-testid="companion-question-panel"');
  assert.ok(timerIdx !== -1 && articleIdx !== -1 && optionsIdx !== -1 && answerPanelIdx !== -1 && questionPanelIdx !== -1);
  assert.ok(timerIdx < articleIdx, 'Estimated Solving Time box should appear above Answer Options card');
  assert.ok(optionsIdx < answerPanelIdx, 'Answer Options should appear above Possible Answer panel');
  assert.ok(answerPanelIdx < questionPanelIdx, 'Possible Answer panel should appear above Question');

  // Verify compact Scanner Visibility Alert
  const alertHtml = renderToStaticMarkup(
    React.createElement(ReceivedContentCard, {
      connectionState: 'connected',
      content: {
        id: 'alert-1',
        question: 'No Question Visible',
        options: [],
        correctOption: 'ALERT',
        answer: 'Move camera onto the question.',
        explanation: '[Scanner Alert: unreadable-question]\n\nImportant: Hold steady.',
        confidence: 0,
        timestamp: '2026-12-16T10:00:00.000Z',
        status: 'idle',
        alertCategory: 'unreadable-question',
      },
    })
  );
  assert.equal(alertHtml.includes('data-testid="companion-visibility-alert"'), true);
  assert.equal(alertHtml.includes('Scanner Visibility Alert · Auto-Scanning Active'), false);
  assert.equal(alertHtml.includes('No Question Visible:'), true);

  const { SolvingTimer, formatCountdownMMSS } = await import('../../components/SolvingTimer');
  assert.equal(formatCountdownMMSS(20), '00:20');
  assert.equal(formatCountdownMMSS(19), '00:19');
  assert.equal(formatCountdownMMSS(75), '01:15');
  assert.equal(formatCountdownMMSS(0), '00:00');
  assert.match(html, /Estimated Solving Time:\s*\d{2}:\d{2}/);
  assert.match(html, /data-testid="solving-countdown-value"[^>]*>\d{2}:\d{2}<\/span>/);

  const idleTimerHtml = renderToStaticMarkup(
    React.createElement(SolvingTimer, {
      compact: true,
      questionText: '',
      optionsCount: 4,
      questionFingerprint: '',
    })
  );
  assert.equal(idleTimerHtml.includes('Estimated Solving Time'), true);
  assert.equal(idleTimerHtml.includes('--:--'), true);

  const panelHtml = renderToStaticMarkup(
    React.createElement(CompactResultPanel, {
      status: 'completed',
      statusDetail: 'AI answer ready',
      parsedQuestion: {
        rawText: 'Raw OCR text that should not preview',
        normalizedText: 'raw',
        question: 'What is 6 * 7?',
        options: ['A. 36', 'B. 42'],
        confidence: 0.24,
        isValidPracticeQuestion: true,
        isUncertain: true,
        isIncomplete: true,
        inputClassification: 'partially-recognized',
        uncertaintyReasons: ['Low OCR confidence (24%).'],
        fingerprint: 'fp',
      },
      result: {
        id: 'r1',
        fingerprint: 'fp',
        question: 'What is 6 * 7?',
        options: ['A. 36', 'B. 42'],
        correctOption: 'B',
        answer: '42',
        explanation: 'Should not render explanation',
        confidence: 0.62,
        processingDurationMs: 120,
        timestamp: '2026-12-16T10:00:00.000Z',
      },
      resultSource: 'live-ai',
      historySaveStatus: 'saved',
      error: null,
      onSubmitQuestion: () => undefined,
    })
  );

  assert.equal(panelHtml.includes('Recognized Text Preview'), false);
  assert.equal(panelHtml.includes('Raw OCR text that should not preview'), false);
  assert.equal(panelHtml.includes('Should not render explanation'), false);
});

