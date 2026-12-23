import type { PracticeResultRecord, ScannerPipelineStatus } from '../types/study';
import { resolveAlignedCorrectOption } from './companionAlerts';

export type ScannerLivePhase =
  | 'idle'
  | 'scanning'
  | 'reading'
  | 'solving'
  | 'answered'
  | 'offline'
  | 'paused'
  | 'error';

export interface ScannerLiveStatusState {
  phase: ScannerLivePhase;
  detail: string;
  visible: boolean;
  updatedAt: string;
  conciseAnswer?: string;
  isUncertain?: boolean;
}

export function formatConcisePreviewAnswer(
  latestResult: PracticeResultRecord | null | undefined
): { conciseAnswer: string; isUncertain: boolean } {
  if (!latestResult) {
    return { conciseAnswer: '', isUncertain: false };
  }

  const resolvedCode = resolveAlignedCorrectOption(
    latestResult.options,
    latestResult.correctOption,
    latestResult.answer
  );
  const rawAns = latestResult.answer?.trim() ?? '';
  const cleanCode = resolvedCode && resolvedCode !== 'N/A' ? resolvedCode : null;
  const escapedCode = cleanCode ? cleanCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '';
  const alreadyHasPrefix =
    Boolean(cleanCode) &&
    new RegExp(`^${escapedCode}(?:[.):\\s]|$)`, 'i').test(rawAns);

  const conciseAnswer = cleanCode
    ? alreadyHasPrefix || !rawAns
      ? rawAns || cleanCode
      : `${cleanCode}: ${rawAns}`
    : rawAns;

  const isUncertain = Boolean(latestResult.isIncomplete || latestResult.ambiguity);
  return { conciseAnswer, isUncertain };
}

/**
 * Single source of truth for both the Scanner camera preview HUD badge
 * and the real-time Companion live status card.
 */
export function buildScannerLiveStatusState(params: {
  pipelineStatus: ScannerPipelineStatus;
  latestResult?: PracticeResultRecord | null;
  isOffline?: boolean;
  visible: boolean;
  updatedAt?: string;
}): ScannerLiveStatusState {
  const updatedAt = params.updatedAt ?? new Date().toISOString();
  const { conciseAnswer, isUncertain } = formatConcisePreviewAnswer(params.latestResult);

  if (params.isOffline || params.pipelineStatus === 'offline') {
    return {
      phase: 'offline',
      detail: 'Not solving · Offline',
      visible: params.visible,
      updatedAt,
    };
  }

  if (params.pipelineStatus === 'ocr-scanning') {
    return {
      phase: 'reading',
      detail: 'Reading...',
      visible: params.visible,
      updatedAt,
    };
  }

  if (
    params.pipelineStatus === 'processing-question' ||
    params.pipelineStatus === 'preparing-explanation'
  ) {
    return {
      phase: 'solving',
      detail: 'Solving...',
      visible: params.visible,
      updatedAt,
    };
  }

  if (
    params.pipelineStatus === 'stabilizing' ||
    params.pipelineStatus === 'capturing-frame'
  ) {
    return {
      phase: 'scanning',
      detail: 'Scanning question...',
      visible: params.visible,
      updatedAt,
    };
  }

  if (params.pipelineStatus === 'paused') {
    return {
      phase: 'paused',
      detail: 'Scanner paused',
      visible: params.visible,
      updatedAt,
    };
  }

  if (
    params.pipelineStatus === 'network-error' ||
    params.pipelineStatus === 'quota-exceeded' ||
    params.pipelineStatus === 'limit-reached' ||
    params.pipelineStatus === 'throttled' ||
    params.pipelineStatus === 'error'
  ) {
    const labelMap: Record<string, string> = {
      'network-error': 'Network error · Retrying',
      'quota-exceeded': 'AI limit reached',
      'limit-reached': 'Session limit reached',
      throttled: 'Cooling down briefly',
      error: 'Check scanner',
    };
    return {
      phase: 'error',
      detail: labelMap[params.pipelineStatus] || 'Check scanner',
      visible: params.visible,
      updatedAt,
    };
  }

  if (conciseAnswer) {
    const prefix = isUncertain ? 'Possible: ' : 'Ans: ';
    return {
      phase: 'answered',
      detail: `${prefix}${conciseAnswer}`.slice(0, 140),
      conciseAnswer,
      isUncertain,
      visible: params.visible,
      updatedAt,
    };
  }

  if (params.pipelineStatus === 'no-question-in-view') {
    return {
      phase: 'scanning',
      detail: 'Scanning · Align question',
      visible: params.visible,
      updatedAt,
    };
  }

  return {
    phase: 'scanning',
    detail: 'Ready · Scanning',
    visible: params.visible,
    updatedAt,
  };
}

export function hasScannerLiveStatusChanged(
  prev: ScannerLiveStatusState | null,
  next: ScannerLiveStatusState
): boolean {
  if (!prev) return true;
  return (
    prev.phase !== next.phase ||
    prev.detail !== next.detail ||
    prev.visible !== next.visible ||
    Boolean(prev.isUncertain) !== Boolean(next.isUncertain)
  );
}

export function shouldApplyIncomingLiveStatus(
  current: ScannerLiveStatusState | null,
  incoming: ScannerLiveStatusState
): boolean {
  if (!current) return true;
  const curMs = Date.parse(current.updatedAt);
  const incMs = Date.parse(incoming.updatedAt);
  if (Number.isFinite(curMs) && Number.isFinite(incMs) && incMs < curMs) {
    return false;
  }
  return hasScannerLiveStatusChanged(current, incoming);
}

export function normalizeScannerLivePhase(raw: unknown): ScannerLivePhase {
  switch (raw) {
    case 'scanning':
    case 'reading':
    case 'solving':
    case 'answered':
    case 'offline':
    case 'paused':
    case 'error':
    case 'idle':
      return raw;
    default:
      return 'idle';
  }
}
