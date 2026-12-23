import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildScannerLiveStatusState,
  hasScannerLiveStatusChanged,
  normalizeScannerLivePhase,
  shouldApplyIncomingLiveStatus,
  type ScannerLiveStatusState,
} from './scannerLiveStatus';
import type { PracticeResultRecord } from '../types/study';

const SAMPLE_RESULT: PracticeResultRecord = {
  id: 'res_1',
  fingerprint: 'fp_1',
  question: 'He is ____ honorable person.',
  options: ['A. a', 'B. an', 'C. the', 'D. No article needed'],
  correctOption: 'B',
  answer: 'an',
  explanation: 'Silent h uses an.',
  confidence: 0.96,
  processingDurationMs: 420,
  timestamp: '2026-12-23T03:00:00.000Z',
};

test('buildScannerLiveStatusState produces exact phase & label across scanning, reading, solving, and answered transitions', () => {
  const scanning = buildScannerLiveStatusState({
    pipelineStatus: 'watching-scene',
    latestResult: null,
    visible: true,
    updatedAt: '2026-12-23T03:00:00.000Z',
  });
  assert.equal(scanning.phase, 'scanning');
  assert.equal(scanning.detail, 'Ready · Scanning');
  assert.equal(scanning.visible, true);

  const capturing = buildScannerLiveStatusState({
    pipelineStatus: 'capturing-frame',
    latestResult: SAMPLE_RESULT,
    visible: true,
  });
  assert.equal(capturing.phase, 'scanning');
  assert.equal(capturing.detail, 'Scanning question...');

  const reading = buildScannerLiveStatusState({
    pipelineStatus: 'ocr-scanning',
    latestResult: SAMPLE_RESULT,
    visible: true,
  });
  assert.equal(reading.phase, 'reading');
  assert.equal(reading.detail, 'Reading...');

  const solving = buildScannerLiveStatusState({
    pipelineStatus: 'processing-question',
    latestResult: SAMPLE_RESULT,
    visible: true,
  });
  assert.equal(solving.phase, 'solving');
  assert.equal(solving.detail, 'Solving...');

  const answered = buildScannerLiveStatusState({
    pipelineStatus: 'completed',
    latestResult: SAMPLE_RESULT,
    visible: false,
  });
  assert.equal(answered.phase, 'answered');
  assert.equal(answered.detail, 'Ans: B: an');
  assert.equal(answered.visible, false);
});

test('hasScannerLiveStatusChanged and shouldApplyIncomingLiveStatus prevent stale overwrites and duplicate updates', () => {
  const t1: ScannerLiveStatusState = {
    phase: 'solving',
    detail: 'Solving...',
    visible: true,
    updatedAt: '2026-12-23T03:00:05.000Z',
  };
  const same: ScannerLiveStatusState = {
    ...t1,
    updatedAt: '2026-12-23T03:00:06.000Z',
  };
  const olderAnswered: ScannerLiveStatusState = {
    phase: 'answered',
    detail: 'Ans: A: a',
    visible: true,
    updatedAt: '2026-12-23T03:00:02.000Z',
  };
  const newerAnswered: ScannerLiveStatusState = {
    phase: 'answered',
    detail: 'Ans: B: an',
    visible: true,
    updatedAt: '2026-12-23T03:00:08.000Z',
  };
  const toggleOff: ScannerLiveStatusState = {
    phase: 'answered',
    detail: 'Ans: B: an',
    visible: false,
    updatedAt: '2026-12-23T03:00:09.000Z',
  };

  assert.equal(hasScannerLiveStatusChanged(t1, same), false);
  assert.equal(shouldApplyIncomingLiveStatus(t1, same), false);
  assert.equal(shouldApplyIncomingLiveStatus(t1, olderAnswered), false);
  assert.equal(shouldApplyIncomingLiveStatus(t1, newerAnswered), true);
  assert.equal(shouldApplyIncomingLiveStatus(newerAnswered, toggleOff), true);
  assert.equal(normalizeScannerLivePhase('unknown-value'), 'idle');
  assert.equal(normalizeScannerLivePhase('solving'), 'solving');
});

test('LiveScannerStatusBanner renders live phases and large ON/OFF toggle cleanly in HTML', async () => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { LiveScannerStatusBanner } = await import('../components/companion/LiveScannerStatusBanner');
  const { getLiveStatusChannelName } = await import('../services/supabase/realtimeCompanionService');

  assert.equal(getLiveStatusChannelName('sess-abc'), 'study_live_status_sess-abc');

  const solvingHtml = renderToStaticMarkup(
    React.createElement(LiveScannerStatusBanner, {
      connectionState: 'connected',
      liveStatus: {
        phase: 'solving',
        detail: 'Solving...',
        visible: true,
        updatedAt: '2026-12-23T03:00:00.000Z',
      },
      onToggleVisible: () => undefined,
    })
  );
  assert.equal(solvingHtml.includes('data-testid="companion-live-status-panel"'), true);
  assert.equal(solvingHtml.includes('Solving Question'), true);
  assert.equal(solvingHtml.includes('Solving in progress...'), true);
  assert.equal(solvingHtml.includes('data-testid="companion-live-status-toggle"'), true);
  assert.equal(solvingHtml.includes('role="switch"'), true);
  assert.equal(solvingHtml.includes('aria-checked="true"'), true);
  assert.equal(solvingHtml.includes('min-h-[54px]'), true);
  assert.equal(solvingHtml.includes('>ON<'), true);

  const offHtml = renderToStaticMarkup(
    React.createElement(LiveScannerStatusBanner, {
      connectionState: 'connected',
      liveStatus: {
        phase: 'answered',
        detail: 'Ans: B: an',
        conciseAnswer: 'B: an',
        visible: false,
        updatedAt: '2026-12-23T03:00:05.000Z',
      },
      onToggleVisible: () => undefined,
    })
  );
  assert.equal(offHtml.includes('aria-checked="false"'), true);
  assert.equal(offHtml.includes('Status Off'), true);
  assert.equal(offHtml.includes('>OFF<'), true);
});

