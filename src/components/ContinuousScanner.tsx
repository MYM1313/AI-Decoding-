import {
  startTransition,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';
import {
  Camera,
  CameraOff,
  Eye,
  EyeOff,
  Flashlight,
  Loader2,
  Lock,
  Pause,
  Play,
  RefreshCw,
  ScanLine,
  Square,
  SwitchCamera,
  Unlock,
  Upload,
  Volume2,
} from 'lucide-react';
import type {
  ParsedMcqQuestion,
  PipelineDiagnostics,
  PracticeResultRecord,
  ScannerPipelineStatus,
  ScannerSettings,
  ScanRegion,
  UsageStats,
} from '../types/study';
import {
  captureImageBlobForVision,
  captureJpegForVision,
  cropVisionCaptureByFocusBox,
  isVideoElementReady,
  releaseFrameProcessorBuffers,
  sampleLocalRegionExposure,
  sampleVideoSignature,
  type VisionJpegCapture,
} from '../services/vision/frameProcessor';
import { LocalVisionPipeline } from '../services/vision/localVisionPipeline';
import { voiceAnswerService } from '../services/audio/voiceAnswerService';
import {
  computeSceneDelta,
  computeStationaryTextDelta,
  SceneChangeDetector,
  shouldAutoTriggerScan,
  shouldProbeStationaryChange,
  type FrameThumbSignature,
} from '../services/vision/sceneChangeDetector';
import { computeDarkInkZoneDelta } from '../services/vision/darkInkZoneDetector';
import {
  canAttemptQuestionBudget,
  canRunAutoPickAttempt,
  computeAutoPickBackoffMs,
  decideTransientAutoRetry,
  extractExplicitQuestionNumber,
  isSimilarPartialOcrText,
  MAX_REQUESTS_PER_SINGLE_QUESTION,
  recordQuestionBudgetAttempt,
  shouldSkipAutoPickDuplicate,
} from '../services/vision/liveScanDedupe';
import {
  capLiveBackoffMs,
  isAnalysisWatchdogExpired,
  isCaptureWatchdogExpired,
  LIVE_ANALYZE_TIMEOUT_MS,
  refundQuestionBudgetAttempt,
  resolveRetryWaitStatus,
  shouldRefundQuestionBudgetOnError,
} from '../services/vision/scannerResilience';
import {
  CAMERA_ZOOM_PRESETS,
  clampCameraZoom,
  DEFAULT_CAMERA_ZOOM,
  formatZoomLabel,
  loadSavedCameraZoom,
  MAX_CAMERA_ZOOM,
  MIN_CAMERA_ZOOM,
  resolveCameraZoomCapabilities,
  resolveCameraZoomPlan,
  saveCameraZoom,
  type CameraZoomCapabilities,
} from '../services/vision/cameraZoom';
import {
  computeSafeExposureCompensation,
  detectCameraFocusCapabilities,
  lockCameraFocus,
  mapViewportPointToCameraPoint,
  triggerPointAutofocus,
  unlockCameraFocus,
  type CameraFocusCapabilities,
} from '../services/vision/cameraFocus';
import {
  assessFrameQualityFromSignature,
  AutoCameraOptimizer,
  computeHonestOcrConfidencePercent,
} from '../services/vision/autoCameraOptimizer';
import {
  classifyCameraInitializationError,
  queryCameraPermissionStatus,
  resolveCameraStartingCopy,
  shouldRequestNewCameraStream,
  type CameraPermissionState,
} from '../services/vision/cameraPermission';
import {
  analyzePracticeQuestionRequest,
  PracticeApiError,
} from '../services/api/practiceClient';
import {
  areDistinctPracticeQuestions,
  canTriggerAiAnalysis,
  computeContentFingerprint,
  hasOptionSequenceGap,
  scrubSensitiveQuestionPayload,
} from '../utils/mcqParser';
import {
  validateImageScanReadiness,
  validatePracticeTextSubmission,
} from '../utils/questionValidation';
import {
  completeQuestionSession,
  findCompletedQuestion,
  loadQuestionSessionState,
  saveQuestionSessionState,
} from '../utils/questionSessionStore';
import { studyIndexedDb } from '../services/storage/indexedDbAdapter';
import { devLog, devWarn } from '../utils/devLogger';
import {
  classifyAiRoutingTier,
  isMathOrSymbolicComplex,
  MISSING_VISUAL_OR_PASSAGE_RE,
  trySolveDeterministicFastPath,
} from '../../server/practiceVerifier';

import type { ReceivedStudyContent } from '../types/companion';
import {
  buildCompanionVisibilityAlert,
  CompanionAlertThrottler,
  resolveAlignedCorrectOption,
  type ScannerAlertCategory,
} from '../utils/companionAlerts';
import { buildScannerLiveStatusState } from '../utils/scannerLiveStatus';

export type CameraHardwareState =
  | 'starting'
  | 'active'
  | 'stopped'
  | 'interrupted'
  | 'permission-denied'
  | 'unavailable'
  | 'in-use'
  | 'unsupported';

interface ContinuousScannerProps {
  settings: ScannerSettings;
  usageStats: UsageStats;
  pipelineStatus?: ScannerPipelineStatus;
  latestResult?: PracticeResultRecord | null;
  showInitialAudioPlayButton?: boolean;
  onInitialAudioPlayClick?: () => void;
  autoStartCamera?: boolean;
  externalCancelEpoch?: number;
  onStatusChange: (status: ScannerPipelineStatus, detail: string) => void;
  onParsedQuestionChange: (parsed: ParsedMcqQuestion | null) => void;
  onResultReady: (
    record: PracticeResultRecord,
    source: 'live-ai' | 'cached',
    saveStatus: 'saved' | 'error',
    isNewQuestion?: boolean
  ) => void;
  onCompanionAlert?: (alert: ReceivedStudyContent) => void;
  onAnalysisError: (message: string | null) => void;
  onUsageUpdate: (next: UsageStats) => void;
  onScanRegionChange: (region: ScanRegion) => void;
  onDiagnosticsChange?: (patch: Partial<PipelineDiagnostics>) => void;
  onExit: () => void;
  previewStatusVisible?: boolean;
  onPreviewStatusVisibleChange?: (visible: boolean) => void;
}

function createRecordId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `scan_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

async function waitForVideoReady(video: HTMLVideoElement, timeoutMs = 4500): Promise<boolean> {
  if (video.readyState >= 2 && video.videoWidth > 16 && video.videoHeight > 16 && !video.ended) {
    return true;
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('loadedmetadata', onReady);
      video.removeEventListener('canplay', onReady);
      video.removeEventListener('resize', onReady);
      clearTimeout(timer);
      resolve(ok);
    };

    const onReady = () => {
      if (video.videoWidth > 16 && video.videoHeight > 16) {
        finish(true);
      }
    };

    const timer = setTimeout(() => {
      finish(video.videoWidth > 0 && video.videoHeight > 0);
    }, timeoutMs);

    video.addEventListener('loadedmetadata', onReady);
    video.addEventListener('loadeddata', onReady);
    video.addEventListener('canplay', onReady);
    video.addEventListener('resize', onReady);
  });
}

function yieldToNextPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => setTimeout(resolve, 0));
    } else {
      setTimeout(resolve, 16);
    }
  });
}

export function ContinuousScanner({
  settings,
  usageStats,
  pipelineStatus = 'idle',
  latestResult = null,
  showInitialAudioPlayButton = false,
  onInitialAudioPlayClick,
  autoStartCamera = true,
  externalCancelEpoch = 0,
  onStatusChange,
  onParsedQuestionChange,
  onResultReady,
  onCompanionAlert,
  onAnalysisError,
  onUsageUpdate,
  onScanRegionChange,
  onDiagnosticsChange,
  onExit,
  previewStatusVisible,
  onPreviewStatusVisibleChange,
}: ContinuousScannerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const viewportContainerRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const ocrPipelineRef = useRef<LocalVisionPipeline | null>(null);
  const detectorRef = useRef<SceneChangeDetector>(
    new SceneChangeDetector({
      changeThreshold: Math.max(0.038, Math.min(0.055, settings.changeSensitivity ?? 0.05)),
      motionThreshold: 0.08,
      requiredStableSamples: 2,
      maxChangingSamples: 4,
    })
  );
  const analyzeAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const mountedRef = useRef(true);
  const acquireIdRef = useRef(0);
  const inFlightAcquireRef = useRef<Promise<void> | null>(null);
  const activeRequestSeqRef = useRef(0);

  const initialQuestionSession = loadQuestionSessionState();
  const lastAnsweredFingerprintRef = useRef<string>(
    initialQuestionSession.activeEntry?.fingerprint ?? ''
  );
  const lastAnsweredQuestionRef = useRef<string>(
    initialQuestionSession.activeEntry?.question ?? ''
  );
  const lastAnsweredOptionsRef = useRef<string[]>(
    initialQuestionSession.activeEntry?.options ?? []
  );
  const lastAnsweredRawOcrRef = useRef<string>(
    initialQuestionSession.activeEntry?.result?.recognizedText ?? ''
  );
  const lastSolvedAtMsRef = useRef<number>(0);
  const currentParsedQuestionRef = useRef<ParsedMcqQuestion | null>(null);
  const lastAttemptedOcrFingerprintRef = useRef<string>(
    initialQuestionSession.activeEntry?.fingerprint ?? ''
  );
  const lastAttemptedQuestionRef = useRef<string>(
    initialQuestionSession.activeEntry?.question ?? ''
  );
  const lastAttemptedOptionsRef = useRef<string[]>(
    initialQuestionSession.activeEntry?.options ?? []
  );
  const lastAttemptedRawOcrRef = useRef<string>(
    initialQuestionSession.activeEntry?.result?.recognizedText ?? ''
  );
  const lastAnsweredSignatureRef = useRef<FrameThumbSignature | null>(null);
  const lastAttemptedSignatureRef = useRef<FrameThumbSignature | null>(null);
  const autoPickHoldUntilRef = useRef<number>(0);
  const apiBackoffUntilRef = useRef<number>(0);
  const consecutiveApiFailuresRef = useRef<number>(0);
  const failedRetryRef = useRef<{ key: string; count: number }>({ key: '', count: 0 });
  const questionAttemptCountsRef = useRef<Map<string, number>>(new Map());
  const lastStationaryProbeAtRef = useRef<number>(0);
  const lastBaselineRawOcrProbeRef = useRef<string>('');
  const lastAiAttemptAtRef = useRef<number>(0);
  const autoAttemptTimestampsRef = useRef<number[]>([]);
  const lastUnreadableAtRef = useRef<number>(0);
  const alertThrottlerRef = useRef<CompanionAlertThrottler>(new CompanionAlertThrottler(8000));
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);
  const usageRef = useRef<UsageStats>(usageStats);
  usageRef.current = usageStats;

  const settingsRef = useRef<ScannerSettings>(settings);
  settingsRef.current = settings;

  useEffect(() => {
    detectorRef.current.setChangeThreshold(
      Math.max(0.038, Math.min(0.055, settings.changeSensitivity ?? 0.05))
    );
  }, [settings.changeSensitivity]);

  useEffect(() => {
    if (externalCancelEpoch > 0) {
      analyzeAbortRef.current?.abort();
      activeRequestSeqRef.current += 1;
      isAnalyzingRef.current = false;
      analyzingStartedAtMsRef.current = 0;
      isCaptureBusyRef.current = false;
      captureBusyStartedAtMsRef.current = 0;
      setIsAnalyzing(false);
    }
  }, [externalCancelEpoch]);

  const [cameraState, setCameraState] = useState<CameraHardwareState>('starting');
  const isLive = cameraState === 'active';
  const [cameraError, setCameraError] = useState<string>('');
  const [cameraSettingsSteps, setCameraSettingsSteps] = useState<string[]>([]);
  const [permissionState, setPermissionState] = useState<CameraPermissionState>('prompt');
  const permissionStateRef = useRef<CameraPermissionState>('prompt');
  const permissionGrantedSessionRef = useRef(false);
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [videoDimensions, setVideoDimensions] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchEnabled, setTorchEnabled] = useState(false);
  const [zoomLevel, setZoomLevel] = useState<number>(() => loadSavedCameraZoom());
  const [digitalZoomScale, setDigitalZoomScale] = useState<number>(1.0);
  const [zoomSourceKind, setZoomSourceKind] = useState<'native' | 'hybrid' | 'digital' | 'multi-lens'>('native');
  const [isScrubbingZoom, setIsScrubbingZoom] = useState(false);
  const [zoomCaps, setZoomCaps] = useState<CameraZoomCapabilities>({
    hasHardwareZoom: false,
    minZoom: 1,
    maxZoom: 1,
    zoomStep: null,
    supportsHalfXConstraint: false,
    ultraWideDeviceId: null,
    primaryBackDeviceId: null,
    mode: 'single-lens-fallback',
  });
  const [isSwitchingZoom, setIsSwitchingZoom] = useState(false);
  const [zoomNotice, setZoomNotice] = useState<string | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [supportsTapFocus, setSupportsTapFocus] = useState(false);
  const [focusCapabilities, setFocusCapabilities] = useState<CameraFocusCapabilities>(() =>
    detectCameraFocusCapabilities(null)
  );
  const [isMotionUnstable, setIsMotionUnstable] = useState(false);
  const [isBlurry, setIsBlurry] = useState(false);
  const [liveImageQuality, setLiveImageQuality] = useState<number>(0);
  const [liveOcrConfidence, setLiveOcrConfidence] = useState<number>(0);
  const [focusNotice, setFocusNotice] = useState<string | null>(null);
  const [focusState, setFocusState] = useState<{
    x: number;
    y: number;
    phase: 'focusing' | 'locked' | 'auto-settled' | 'unsupported';
    key: number;
    modeLabel?: string;
  } | null>(null);
  const [isOffline, setIsOffline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine === false : false
  );
  const [showPreviewStatus, setShowPreviewStatus] = useState<boolean>(() => {
    if (typeof previewStatusVisible === 'boolean') {
      return previewStatusVisible;
    }
    try {
      if (typeof localStorage !== 'undefined') {
        return localStorage.getItem('study_preview_status_overlay_v1') !== 'false';
      }
    } catch {
      // Ignore storage errors
    }
    return true;
  });

  useEffect(() => {
    if (typeof previewStatusVisible === 'boolean') {
      setShowPreviewStatus(previewStatusVisible);
    }
  }, [previewStatusVisible]);

  const showPreviewStatusRef = useRef<boolean>(showPreviewStatus);
  showPreviewStatusRef.current = showPreviewStatus;

  const togglePreviewStatus = useCallback(() => {
    const next = !showPreviewStatusRef.current;
    setShowPreviewStatus(next);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('study_preview_status_overlay_v1', next ? 'true' : 'false');
      }
    } catch {
      // Ignore storage errors
    }
    onPreviewStatusVisibleChange?.(next);
  }, [onPreviewStatusVisibleChange]);
  const [, setOverlayHint] = useState<string>('Auto-scanning · Align question inside box');

  const isAnalyzingRef = useRef(false);
  const analyzingStartedAtMsRef = useRef(0);
  const isCaptureBusyRef = useRef(false);
  const captureBusyStartedAtMsRef = useRef(0);
  const wasInBackoffRef = useRef(false);
  const lastReportedQualityRef = useRef<number>(-1);
  const lastReportedUnstableRef = useRef<boolean | null>(null);
  const lastReportedBlurryRef = useRef<boolean | null>(null);
  const lastReportedDetectorStateRef = useRef<string>('');
  const lastReportedSceneDeltaRef = useRef<number>(-1);
  const lastAttemptRestoreRef = useRef<(() => void) | null>(null);
  const zoomLevelRef = useRef<number>(zoomLevel);
  zoomLevelRef.current = zoomLevel;
  const digitalZoomScaleRef = useRef<number>(1.0);
  digitalZoomScaleRef.current = digitalZoomScale;
  const zoomCapsRef = useRef<CameraZoomCapabilities>(zoomCaps);
  zoomCapsRef.current = zoomCaps;
  const hardwareZoomFailedRef = useRef(false);
  const pendingHardwareZoomRef = useRef<{ track: MediaStreamTrack; zoom: number } | null>(null);
  const applyingHardwareZoomRef = useRef(false);
  const zoomDetectorResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zoomPresetAnimRafRef = useRef<number | null>(null);
  const autoOptimizerRef = useRef<AutoCameraOptimizer>(new AutoCameraOptimizer());
  const liveImageQualityRef = useRef<number>(0);
  const focusLockedRef = useRef<boolean>(false);
  focusLockedRef.current = focusState?.phase === 'locked';
  const primaryBackDeviceIdRef = useRef<string | null>(null);
  const focusOpSeqRef = useRef(0);
  const focusFadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focusNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastPreviewTapRef = useRef<{ x: number; y: number; time: number } | null>(null);

  const updateDiag = useCallback(
    (patch: Partial<PipelineDiagnostics>) => {
      onDiagnosticsChange?.(patch);
    },
    [onDiagnosticsChange]
  );

  const emitVisibilityAlert = useCallback(
    (
      category: ScannerAlertCategory,
      title: string,
      message: string,
      guidance: string,
      bypassThrottle = false
    ) => {
      if (!onCompanionAlert) return;
      if (!bypassThrottle && !alertThrottlerRef.current.shouldEmit(category, message)) {
        return;
      }
      onCompanionAlert(
        buildCompanionVisibilityAlert({
          category,
          title,
          message,
          guidance,
        })
      );
    },
    [onCompanionAlert]
  );

  const acquireWakeLock = useCallback(async () => {
    try {
      const nav = navigator as Navigator & {
        wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
      };
      if (nav.wakeLock && !wakeLockRef.current && document.visibilityState === 'visible') {
        wakeLockRef.current = await nav.wakeLock.request('screen');
      }
    } catch {
      // Ignore if Wake Lock API is unsupported or denied
    }
  }, []);

  const releaseWakeLock = useCallback(() => {
    const sentinel = wakeLockRef.current;
    wakeLockRef.current = null;
    if (sentinel) {
      void sentinel.release().catch(() => undefined);
    }
  }, []);

  const getOcrPipeline = useCallback(() => {
    if (!ocrPipelineRef.current) {
      ocrPipelineRef.current = new LocalVisionPipeline();
    }
    return ocrPipelineRef.current;
  }, []);

  const clearFocusTimers = useCallback(() => {
    if (focusFadeTimerRef.current) {
      clearTimeout(focusFadeTimerRef.current);
      focusFadeTimerRef.current = null;
    }
    if (focusNoticeTimerRef.current) {
      clearTimeout(focusNoticeTimerRef.current);
      focusNoticeTimerRef.current = null;
    }
  }, []);

  const showTransientFocusNotice = useCallback(
    (msg: string, durationMs = 2600) => {
      if (focusNoticeTimerRef.current) {
        clearTimeout(focusNoticeTimerRef.current);
      }
      setFocusNotice(msg);
      focusNoticeTimerRef.current = setTimeout(() => {
        focusNoticeTimerRef.current = null;
        if (mountedRef.current) setFocusNotice(null);
      }, durationMs);
    },
    []
  );

  const stopTracks = useCallback(() => {
    acquireIdRef.current += 1;
    inFlightAcquireRef.current = null;
    focusOpSeqRef.current += 1;
    clearFocusTimers();
    if (zoomPresetAnimRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(zoomPresetAnimRafRef.current);
      zoomPresetAnimRafRef.current = null;
    }
    if (zoomDetectorResetTimerRef.current) {
      clearTimeout(zoomDetectorResetTimerRef.current);
      zoomDetectorResetTimerRef.current = null;
    }
    pendingHardwareZoomRef.current = null;
    hardwareZoomFailedRef.current = false;
    autoOptimizerRef.current.resetAll();
    liveImageQualityRef.current = 0;
    lastPreviewTapRef.current = null;
    setFocusState(null);
    setFocusNotice(null);
    setLiveImageQuality(0);
    setLiveOcrConfidence(0);
    setSupportsTapFocus(false);
    setFocusCapabilities(detectCameraFocusCapabilities(null));
    setTorchSupported(false);
    setTorchEnabled(false);
    setZoomNotice(null);
    setDigitalZoomScale(1.0);
    digitalZoomScaleRef.current = 1.0;
    setVideoDimensions({ w: 0, h: 0 });
    releaseWakeLock();
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors
        }
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    updateDiag({ videoResolution: 'none' });
  }, [clearFocusTimers, releaseWakeLock, updateDiag]);

  const processRecognizedQuestion = useCallback(
    async (params: {
      parsed: ParsedMcqQuestion | null;
      visionCapture: VisionJpegCapture | null;
      triggerSource: 'auto-pick' | 'manual' | 'upload';
      ocrDurationMs?: number;
      captureSignature?: FrameThumbSignature | null;
    }) => {
      const { parsed, visionCapture, triggerSource, ocrDurationMs, captureSignature } = params;

      if (!mountedRef.current) return;

      if (parsed) {
        currentParsedQuestionRef.current = parsed;
        startTransition(() => {
          onParsedQuestionChange(parsed);
        });
        updateDiag({
          lastOcrConfidence: Math.round(parsed.confidence * 100),
          lastOcrDurationMs: ocrDurationMs ?? null,
        });
      }

      const refreshSceneLock = (options?: { lockAsAnswered?: boolean }) => {
        const v = videoRef.current;
        const liveSig =
          v && isVideoElementReady(v)
            ? sampleVideoSignature(
                v,
                settingsRef.current.scanRegion,
                'contain',
                digitalZoomScaleRef.current
              )
            : null;
        const lockSig = captureSignature ?? liveSig;
        if (lockSig && !lockSig.isBlank) {
          // Always lock the frame signature that was actually analyzed rather than
          // whatever newer question the user moved to during OCR/AI latency.
          detectorRef.current.markCaptured(lockSig);
          if (options?.lockAsAnswered !== false) {
            lastAnsweredSignatureRef.current = lockSig;
          }
          const sens = settingsRef.current.changeSensitivity ?? 0.03;
          if (
            captureSignature &&
            liveSig &&
            !liveSig.isBlank &&
            computeSceneDelta(captureSignature, liveSig) >= sens
          ) {
            currentParsedQuestionRef.current = null;
          }
        }
      };

      const isAlreadyAnsweredContent = (
        fp: string | undefined,
        question: string,
        options: string[]
      ): boolean => {
        if (lastAnsweredQuestionRef.current || lastAnsweredFingerprintRef.current) {
          const sameAsInMemory = !areDistinctPracticeQuestions(
            {
              fingerprint: lastAnsweredFingerprintRef.current,
              question: lastAnsweredQuestionRef.current,
              options: lastAnsweredOptionsRef.current,
            },
            {
              fingerprint: fp,
              question,
              options,
            }
          );
          if (sameAsInMemory) return true;
        }
        const persisted = loadQuestionSessionState();
        return findCompletedQuestion(persisted, { fingerprint: fp, question, options }) !== null;
      };

      const recordAnsweredLock = (
        fp: string,
        question: string,
        options: string[],
        rawOcrText?: string
      ) => {
        lastAnsweredFingerprintRef.current = fp;
        lastAnsweredQuestionRef.current = question;
        lastAnsweredOptionsRef.current = options;
        if (rawOcrText && rawOcrText.trim()) {
          lastAnsweredRawOcrRef.current = rawOcrText.trim();
          lastAttemptedRawOcrRef.current = rawOcrText.trim();
          lastBaselineRawOcrProbeRef.current = rawOcrText.trim();
        } else {
          lastBaselineRawOcrProbeRef.current = '';
        }
        if (fp) {
          lastAttemptedOcrFingerprintRef.current = fp;
        }
        lastAttemptedQuestionRef.current = question;
        lastAttemptedOptionsRef.current = options;
        lastSolvedAtMsRef.current = Date.now();
      };

      const handleCompletedDuplicate = (
        matchedEntry: NonNullable<ReturnType<typeof findCompletedQuestion>>['entry'],
        activeFingerprint: string | null
      ) => {
        recordAnsweredLock(
          matchedEntry.fingerprint,
          matchedEntry.question,
          matchedEntry.options,
          parsed?.rawText || matchedEntry.result?.recognizedText
        );
        lastUnreadableAtRef.current = 0;
        alertThrottlerRef.current.markResultSynced();
        refreshSceneLock();

        if (activeFingerprint === matchedEntry.fingerprint) {
          onStatusChange(
            'locked-waiting-next',
            'Already completed — move to next question when ready'
          );
          setOverlayHint('Answered · Move to next question');
          return;
        }

        const outcome = completeQuestionSession(
          loadQuestionSessionState(),
          matchedEntry.result
        );
        saveQuestionSessionState(outcome.state);
        onStatusChange(
          'locked-waiting-next',
          'Restored completed answer (0 AI tokens used)'
        );
        setOverlayHint('Completed · Move to next question');
        onResultReady(outcome.preservedResult, 'cached', 'saved', true);
      };

      const currentSettings = settingsRef.current;
      const mode = currentSettings.analysisMode ?? 'smart-hybrid';

      // Persistent completed-question check BEFORE cache/AI calls:
      // ignores minor OCR variations & formatting differences, never resets timer
      if (parsed?.isValidPracticeQuestion) {
        const persisted = loadQuestionSessionState();
        const completedMatch = findCompletedQuestion(persisted, {
          fingerprint: parsed.fingerprint,
          question: parsed.question,
          options: parsed.options,
        });
        if (completedMatch) {
          handleCompletedDuplicate(completedMatch.entry, persisted.activeFingerprint);
          return;
        }

        if (
          triggerSource === 'auto-pick' &&
          isAlreadyAnsweredContent(parsed.fingerprint, parsed.question, parsed.options)
        ) {
          refreshSceneLock();
          onStatusChange('locked-waiting-next', 'Already answered — move to next question');
          setOverlayHint('Answered · Move to next question');
          return;
        }
      }

      // Check local IndexedDB deduplication cache if OCR gave a valid candidate
      if (parsed?.isValidPracticeQuestion && parsed.fingerprint) {
        try {
          const cached = await studyIndexedDb.getCachedResult(parsed.fingerprint);
          if (!mountedRef.current) return;
          if (cached) {
            const persisted = loadQuestionSessionState();
            const isSameAsActive =
              persisted.activeFingerprint === cached.fingerprint ||
              (triggerSource === 'auto-pick' &&
                isAlreadyAnsweredContent(parsed.fingerprint, cached.question, cached.options));
            const outcome = completeQuestionSession(persisted, cached);
            saveQuestionSessionState(outcome.state);
            recordAnsweredLock(
              outcome.entry.fingerprint,
              outcome.entry.question,
              outcome.entry.options,
              parsed?.rawText || cached.recognizedText
            );
            lastUnreadableAtRef.current = 0;
            alertThrottlerRef.current.markResultSynced();
            refreshSceneLock();
            if (isSameAsActive && !outcome.isNewQuestion) {
              onStatusChange('locked-waiting-next', 'Already answered — move to next question');
              setOverlayHint('Answered · Move to next question');
              return;
            }
            const nextUsage: UsageStats = {
              ...usageRef.current,
              totalCachedHits: usageRef.current.totalCachedHits + 1,
            };
            onUsageUpdate(nextUsage);
            onStatusChange('locked-waiting-next', 'Loaded cached answer (0 AI tokens used)');
            setOverlayHint('Cached answer · Move to next question');
            onResultReady(outcome.preservedResult, 'cached', 'saved', outcome.isNewQuestion);
            return;
          }
        } catch {
          // Proceed normally if cache lookup fails
        }
      }

      if (navigator.onLine === false) {
        const offlineMsg =
          'Device is offline. Local OCR preview remains available; reconnect to resume AI answers.';
        onStatusChange('offline', offlineMsg);
        setOverlayHint('Offline · Local OCR only');
        emitVisibilityAlert(
          'offline',
          'Main Device Offline',
          offlineMsg,
          'Auto-scanning will resume automatically as soon as internet connectivity returns.'
        );
        return;
      }

      const effectiveMinOcrConfidence = currentSettings.minOcrConfidence ?? 0.3;
      const smartHybridTextThreshold = Math.max(effectiveMinOcrConfidence, 0.72);
      const hasGapInOptions = parsed ? hasOptionSequenceGap(parsed.options) : false;
      const combinedOcrCheckText = parsed ? [parsed.question, ...parsed.options].join(' ') : '';
      const hasRiskyVisualMath = Boolean(
        parsed &&
          /[∫∑∏∂∇]|d\s*\/\s*d[a-z]|\[\[|\blog_|\b[a-z]\d+\b|\d+\s+\d+\/\d+|[√∛∜^_≤≥≠≈⁰-⁹₀-₉]/i.test(
            combinedOcrCheckText
          )
      );

      // Instant (<1ms) verified deterministic fast-path for clean, crisp math/logic scans
      const canAttemptInstantLocalSolve = Boolean(
        mode !== 'vision-fallback' &&
          parsed?.isValidPracticeQuestion &&
          !parsed.isUncertain &&
          !parsed.isIncomplete &&
          !hasGapInOptions &&
          !hasRiskyVisualMath &&
          ((parsed.options.length >= 2 && parsed.confidence >= 0.80) ||
            (parsed.options.length === 0 && parsed.confidence >= 0.88))
      );

      if (canAttemptInstantLocalSolve && parsed) {
        const instantStart = performance.now();
        const instantSolved = trySolveDeterministicFastPath({
          question: parsed.question,
          options: parsed.options,
          recognizedText: parsed.rawText,
          ocrConfidence: parsed.confidence,
          hasImage: false,
        });
        if (instantSolved) {
          const instantDurationMs = Math.max(1, Math.round(performance.now() - instantStart));
          const fingerprint =
            parsed.fingerprint ||
            computeContentFingerprint(instantSolved.question, instantSolved.options);

          lastUnreadableAtRef.current = 0;
          alertThrottlerRef.current.markResultSynced();

          const existingCompleted = findCompletedQuestion(loadQuestionSessionState(), {
            fingerprint,
            question: instantSolved.question,
            options: instantSolved.options,
          });
          if (existingCompleted) {
            handleCompletedDuplicate(
              existingCompleted.entry,
              loadQuestionSessionState().activeFingerprint
            );
            return;
          }

          const record: PracticeResultRecord = {
            id: createRecordId(),
            fingerprint,
            question: instantSolved.question,
            recognizedText: parsed.rawText,
            ocrConfidence: parsed.confidence,
            sourceMode: 'ocr-text',
            options: instantSolved.options,
            correctOption: instantSolved.correctOption,
            answer: instantSolved.answer,
            explanation: instantSolved.explanation,
            confidence: instantSolved.confidence,
            ambiguity: undefined,
            isIncomplete: false,
            verification: instantSolved.verification,
            provider: 'local-fast-path',
            routingTier: 'instant-local',
            processingDurationMs: instantDurationMs,
            timestamp: new Date().toISOString(),
            savedImageDataUrl:
              currentSettings.retainImagesOnRequest && visionCapture
                ? visionCapture.dataUrl
                : undefined,
          };

          const sessionOutcome = completeQuestionSession(loadQuestionSessionState(), record);
          saveQuestionSessionState(sessionOutcome.state);
          const finalRecord = sessionOutcome.preservedResult;

          recordAnsweredLock(
            finalRecord.fingerprint,
            finalRecord.question,
            finalRecord.options,
            parsed.rawText
          );
          updateDiag({
            lastApiDurationMs: instantDurationMs,
            lastApiStatus: 'INSTANT VERIFIED',
          });

          let saveStatus: 'saved' | 'error' = 'saved';
          if (sessionOutcome.isNewQuestion) {
            try {
              await studyIndexedDb.cacheResult(finalRecord);
              await studyIndexedDb.saveHistoryItem(finalRecord);
            } catch {
              saveStatus = 'error';
            }
          }

          refreshSceneLock();
          onStatusChange(
            'locked-waiting-next',
            'Instant verified answer — move to next question when ready'
          );
          setOverlayHint('Verified instantly · Move to next');
          onResultReady(
            finalRecord,
            sessionOutcome.isNewQuestion ? 'live-ai' : 'cached',
            saveStatus,
            sessionOutcome.isNewQuestion
          );
          return;
        }
      }

      // Send text-only when OCR is genuinely high confidence and free of visual math/diagram risks;
      // distinguish real math operators/formulas from plain English hyphens ("non-metal") or "True/False".
      const textWithoutRanges = combinedOcrCheckText.replace(
        /\b(?:1\d{3}|20\d{2})\s*[-–]\s*(?:1\d{3}|20\d{2}|\d{2})\b/g,
        ' '
      );
      const textForMathCheck = textWithoutRanges.replace(/_{2,}/g, ' ');
      const hasMathOperatorsOrSymbols = Boolean(
        parsed &&
          (/\d\s*[+*/^×÷=<>≤≥≠≈]\s*[\d(a-z\-]/i.test(textForMathCheck) ||
            /\d\s+[-−]\s+[\d(a-z]/i.test(textForMathCheck) ||
            /(?:^|[\s(=+\-*/])[-−]\s*\d/.test(textForMathCheck) ||
            /[a-z]\s*[=^_<>≤≥≠]\s*[\da-z(\-]/i.test(textForMathCheck) ||
            /[√∛∜∫∑∏∂∇±≤≥≠≈⁰-⁹₀-₉_½⅓⅔¼¾⅕⅖⅗⅘⅙⅚⅐⅛⅜⅝⅞⅑⅒<>]/.test(textForMathCheck) ||
            /\d\s*\/\s*\d/.test(textForMathCheck) ||
            /\b(?!(?:q|p)\d+\b)[a-z]\d+\b/i.test(textForMathCheck))
      );
      const referencesVisualOrMissingContext = Boolean(
        parsed && MISSING_VISUAL_OR_PASSAGE_RE.test(combinedOcrCheckText)
      );
      const rawNonEmptyLines = parsed
        ? parsed.rawText
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
        : [];
      const hasUnparsedChoiceLines = Boolean(
        parsed &&
          parsed.options.length === 0 &&
          rawNonEmptyLines.length >= 4 &&
          rawNonEmptyLines.slice(1).filter((l) => l.length <= 75).length >= 3
      );
      const wmCleanedOcrIsComplete =
        !visionCapture?.watermarkRemoved ||
        Boolean(
          parsed &&
            parsed.confidence >= 0.82 &&
            parsed.options.length >= 2 &&
            /[?.!_]\s*$/.test(parsed.question.trim()) &&
            !/^["'`]|^(?:question\s+\d+\s*:\s*)?["'`0]{1,2}\s/i.test(parsed.question.trim()) &&
            !/\b00\b/.test(parsed.question) &&
            !/\b(?:clear\s+re|revisit\s+la)\b/i.test(
              [parsed.question, ...parsed.options].join(' ')
            )
        );
      const ocrIsCleanAndHighConf = Boolean(
        parsed?.isValidPracticeQuestion &&
          !parsed.isUncertain &&
          !parsed.isIncomplete &&
          !hasGapInOptions &&
          !hasMathOperatorsOrSymbols &&
          !referencesVisualOrMissingContext &&
          !hasUnparsedChoiceLines &&
          wmCleanedOcrIsComplete &&
          ((parsed.options.length >= 2 && parsed.confidence >= smartHybridTextThreshold) ||
            (parsed.options.length === 0 &&
              parsed.confidence >= Math.max(smartHybridTextThreshold, 0.80)))
      );

      let useTextOnly = false;
      if (mode === 'text-only') {
        if (!parsed?.isValidPracticeQuestion) {
          const detail =
            parsed?.validationError ||
            'Your question is not clearly readable in Text-Only mode. Adjust the scan box, switch to Smart Hybrid, or move to the next question.';
          if (triggerSource === 'auto-pick') {
            autoPickHoldUntilRef.current = Date.now() + 2000;
            lastAttemptedSignatureRef.current = captureSignature ?? lastAttemptedSignatureRef.current;
            refreshSceneLock({ lockAsAnswered: false });
            detectorRef.current.reset();
          }
          onStatusChange('no-question-in-view', detail);
          setOverlayHint('Align question cleanly inside box');
          emitVisibilityAlert(
            'text-mode-unreadable',
            'Question Text Not Clear Enough',
            'Your question is not visible cleanly in Text-Only mode. Move to the next question or adjust the scan box.',
            detail,
            triggerSource !== 'auto-pick'
          );
          return;
        }
        useTextOnly = true;
      } else if (mode === 'smart-hybrid') {
        // Smart-hybrid uses text-only when OCR is pristine, high-confidence, and free of visual math/symbols/diagrams;
        // when math operators, subscripts, or diagrams exist, it routes with compressed cropped pixels to AI Vision
        useTextOnly =
          (ocrIsCleanAndHighConf && !hasRiskyVisualMath && !hasMathOperatorsOrSymbols) ||
          !visionCapture?.base64;
      } else if (mode === 'vision-fallback') {
        useTextOnly =
          !visionCapture?.base64 && Boolean(parsed?.isValidPracticeQuestion && parsed.question?.trim());
      }

      if (useTextOnly && parsed) {
        const textCheck = validatePracticeTextSubmission({
          question: parsed.question,
          options: parsed.options,
          recognizedText: parsed.rawText,
        });
        if (!textCheck.valid) {
          if (triggerSource === 'auto-pick') {
            autoPickHoldUntilRef.current = Date.now() + 2000;
            lastAttemptedSignatureRef.current = captureSignature ?? lastAttemptedSignatureRef.current;
            refreshSceneLock({ lockAsAnswered: false });
            detectorRef.current.reset();
          }
          onStatusChange('no-question-in-view', textCheck.reason);
          setOverlayHint('No readable question detected');
          emitVisibilityAlert(
            'unreadable-question',
            'No Question Detected',
            textCheck.reason,
            textCheck.reason,
            triggerSource !== 'auto-pick'
          );
          return;
        }
      }

      if (!useTextOnly) {
        // Strict no-leak privacy gate: NEVER transmit a frame whose repeating name/ID
        // watermark could not be cleanly stripped locally in browser RAM.
        const residualRatio = visionCapture?.residualWatermarkRatio ?? 1;
        if (
          visionCapture?.hasWatermark &&
          (!visionCapture.watermarkRemoved || residualRatio > 0.35)
        ) {
          if (triggerSource === 'auto-pick') {
            autoPickHoldUntilRef.current = Date.now() + 2000;
            lastAttemptedSignatureRef.current = captureSignature ?? lastAttemptedSignatureRef.current;
            refreshSceneLock({ lockAsAnswered: false });
            detectorRef.current.reset();
          }
          const privacyMsg =
            'Watermark could not be removed safely. Blocked sending the image to protect your sensitive info — hold steadier or zoom closer.';
          onStatusChange('no-question-in-view', privacyMsg);
          setOverlayHint('Protected · Hold steady to clean watermark');
          emitVisibilityAlert(
            'unreadable-question',
            'Image Blocked for Privacy',
            privacyMsg,
            'Hold the phone steady and flat against the screen so repeating name/code stamps can be erased locally before sending.',
            triggerSource !== 'auto-pick'
          );
          return;
        }

        const imageReadiness = !visionCapture || !visionCapture.base64
          ? {
              ready: false,
              code: 'BLANK_IMAGE' as const,
              category: 'blank-or-dark' as const,
              title: 'No Question Visible in Scan Box',
              message:
                'No readable question detected. Align a practice question inside the scan box or try a clearer image.',
              guidance: 'The scan area appears blank or lacks readable question text.',
            }
          : validateImageScanReadiness({
              isBlankFrame: visionCapture.isBlankFrame,
              visibilityStatus: visionCapture.visibilityStatus,
              mode,
              parsed,
              triggerSource,
            });

        if (!imageReadiness.ready) {
          if (triggerSource === 'auto-pick') {
            autoPickHoldUntilRef.current =
              Date.now() + (visionCapture?.isBlankFrame ? 1500 : 2000);
            if (!visionCapture?.isBlankFrame) {
              lastAttemptedSignatureRef.current =
                captureSignature ?? lastAttemptedSignatureRef.current;
              refreshSceneLock({ lockAsAnswered: false });
              detectorRef.current.reset();
            }
          }
          onStatusChange('no-question-in-view', imageReadiness.message);
          setOverlayHint(imageReadiness.title);
          emitVisibilityAlert(
            imageReadiness.category,
            imageReadiness.title,
            imageReadiness.message,
            imageReadiness.guidance,
            triggerSource !== 'auto-pick'
          );
          return;
        }
      }

      if (visionCapture) {
        updateDiag({ lastCaptureSizeKb: visionCapture.sizeKb });
      }

      const nowMs = Date.now();
      const autoPickGuard = canRunAutoPickAttempt({
        triggerSource,
        nowMs,
        apiBackoffUntilMs: apiBackoffUntilRef.current,
        lastAttemptAtMs: Math.max(
          lastAiAttemptAtRef.current,
          usageRef.current.lastRequestTimestamp
        ),
        cooldownMs: currentSettings.cooldownMs,
        recentAutoTimestamps: autoAttemptTimestampsRef.current,
        maxAutoPerMinute: 15,
      });
      autoAttemptTimestampsRef.current = autoPickGuard.prunedTimestamps;

      if (!autoPickGuard.allowed) {
        if (triggerSource === 'auto-pick') {
          detectorRef.current.reset();
        }
        const waitSec = Math.max(1, Math.ceil(autoPickGuard.waitMs / 1000));
        onStatusChange(
          'throttled',
          autoPickGuard.reason === 'auto-rpm-cap'
            ? `Paced to prevent RPM spikes · Next auto-scan in ${waitSec}s`
            : autoPickGuard.reason === 'api-backoff'
              ? `Backing off after API error · Auto-scan resumes in ${waitSec}s`
              : `Cooldown active (${waitSec}s remaining)`
        );
        setOverlayHint(`Waiting ${waitSec}s...`);
        return;
      }

      const gate = canTriggerAiAnalysis({
        nowMs,
        lastRequestMs: Math.max(
          lastAiAttemptAtRef.current,
          usageRef.current.lastRequestTimestamp
        ),
        cooldownMs: currentSettings.cooldownMs,
        sessionUsed: usageRef.current.sessionRequests,
        maxSessionRequests: currentSettings.maxRequestsPerSession,
      });

      if (!gate.allowed) {
        if (gate.reason === 'limit-reached') {
          onStatusChange(
            'limit-reached',
            `Session cap reached (${currentSettings.maxRequestsPerSession} AI calls). Adjust in Settings.`
          );
          setOverlayHint('Session limit reached');
          return;
        }
        if (triggerSource === 'auto-pick') {
          detectorRef.current.reset();
          const waitSec = Math.max(1, Math.ceil((gate.waitMs ?? 250) / 1000));
          onStatusChange('throttled', `Cooldown active (${waitSec}s remaining)`);
          setOverlayHint(`Ready shortly...`);
          return;
        }
      }

      if (
        triggerSource === 'auto-pick' &&
        parsed?.isValidPracticeQuestion &&
        parsed.fingerprint &&
        !shouldAutoTriggerScan({
          evalAction: 'auto-pick',
          currentOcrFingerprint: parsed.fingerprint,
          lastAttemptedOcrFingerprint: lastAttemptedOcrFingerprintRef.current,
        })
      ) {
        refreshSceneLock();
        onStatusChange('locked-waiting-next', 'Already checked — move to next question');
        setOverlayHint('Move to next question');
        return;
      }

      if (
        triggerSource === 'auto-pick' &&
        parsed?.isValidPracticeQuestion &&
        (lastAttemptedQuestionRef.current || lastAttemptedOcrFingerprintRef.current) &&
        !areDistinctPracticeQuestions(
          {
            fingerprint: lastAttemptedOcrFingerprintRef.current,
            question: lastAttemptedQuestionRef.current,
            options: lastAttemptedOptionsRef.current,
          },
          {
            fingerprint: parsed.fingerprint,
            question: parsed.question,
            options: parsed.options,
          }
        )
      ) {
        refreshSceneLock();
        onStatusChange('locked-waiting-next', 'Already checked — move to next question');
        setOverlayHint('Move to next question');
        return;
      }

      // Guard against partial/noisy OCR fragments OR minor visual framing shifts re-solving the same question
      const liveDedupeDecision = shouldSkipAutoPickDuplicate({
        triggerSource,
        parsed,
        captureSignature,
        lastAnsweredSignature: lastAnsweredSignatureRef.current,
        lastAttemptedSignature: lastAttemptedSignatureRef.current,
        lastAnsweredQuestion: lastAnsweredQuestionRef.current,
        lastAnsweredOptions: lastAnsweredOptionsRef.current,
        lastAnsweredRawOcr: lastAnsweredRawOcrRef.current,
        lastAttemptedRawOcr: lastAttemptedRawOcrRef.current,
        lastSolvedAtMs: lastSolvedAtMsRef.current,
        lastAttemptedAtMs: lastAiAttemptAtRef.current,
        nowMs: Date.now(),
        changeSensitivity: currentSettings.changeSensitivity ?? 0.06,
        completedEntries: loadQuestionSessionState().completedOrder.map((fp) => {
          const entry = loadQuestionSessionState().completedByFingerprint[fp];
          return {
            fingerprint: fp,
            question: entry?.question ?? '',
            options: entry?.options ?? [],
          };
        }),
      });
      if (liveDedupeDecision.skip) {
        const isTransientVisualHold =
          liveDedupeDecision.reason === 'post-solve-visual-hold' ||
          liveDedupeDecision.reason === 'post-attempt-visual-hold' ||
          ((liveDedupeDecision.reason === 'visual-delta-too-small' ||
            liveDedupeDecision.reason === 'attempt-visual-delta-too-small') &&
            (liveDedupeDecision.sceneDelta ?? 0) >= 0.03);
        if (isTransientVisualHold) {
          autoPickHoldUntilRef.current = Date.now() + 800;
          detectorRef.current.reset();
          onStatusChange('watching-scene', 'Settling frame before reading next question...');
          setOverlayHint('Settling frame...');
        } else {
          const isOcrDuplicate =
            liveDedupeDecision.reason === 'partial-ocr-match' ||
            liveDedupeDecision.reason === 'completed-partial-match';
          refreshSceneLock({
            lockAsAnswered: isOcrDuplicate,
          });
          onStatusChange('locked-waiting-next', 'Already checked — move to next question');
          setOverlayHint('Answered · Move to next question');
        }
        return;
      }

      // Snapshot prior attempt state so transient failures or aborts never permanently
      // blacklist this question or force the user to shake the phone to retry.
      const prevAttemptedSnapshot = {
        fingerprint: lastAttemptedOcrFingerprintRef.current,
        question: lastAttemptedQuestionRef.current,
        options: lastAttemptedOptionsRef.current,
        rawOcr: lastAttemptedRawOcrRef.current,
        signature: lastAttemptedSignatureRef.current,
      };
      const restoreAttemptSnapshot = () => {
        lastAttemptedOcrFingerprintRef.current = prevAttemptedSnapshot.fingerprint;
        lastAttemptedQuestionRef.current = prevAttemptedSnapshot.question;
        lastAttemptedOptionsRef.current = prevAttemptedSnapshot.options;
        lastAttemptedRawOcrRef.current = prevAttemptedSnapshot.rawOcr;
        lastAttemptedSignatureRef.current = prevAttemptedSnapshot.signature;
      };
      const retryQuestionKey =
        parsed?.fingerprint ||
        (parsed?.question?.trim() ? computeContentFingerprint(parsed.question, parsed.options) : '') ||
        (captureSignature
          ? `vis_${Math.round(captureSignature.mean)}_${Math.round(captureSignature.stdDev)}`
          : 'current-frame');

      // Cap automatic requests per single question (normally 1, max 3 total)
      if (
        triggerSource === 'auto-pick' &&
        !canAttemptQuestionBudget(
          questionAttemptCountsRef.current,
          retryQuestionKey,
          MAX_REQUESTS_PER_SINGLE_QUESTION
        )
      ) {
        refreshSceneLock({ lockAsAnswered: false });
        onStatusChange(
          'locked-waiting-next',
          'Max attempts used for this question — move to next question'
        );
        setOverlayHint('Move to next question');
        return;
      }

      if (parsed?.isValidPracticeQuestion && parsed.fingerprint) {
        lastAttemptedOcrFingerprintRef.current = parsed.fingerprint;
        lastAttemptedQuestionRef.current = parsed.question;
        lastAttemptedOptionsRef.current = parsed.options;
      }
      if (parsed?.rawText?.trim()) {
        lastAttemptedRawOcrRef.current = parsed.rawText.trim();
      }

      // Lock the captured frame signature only as in-flight (NOT as answered) before launching the AI call
      // so camera noise cannot queue a duplicate request, while transient failures can unlock cleanly.
      if (triggerSource === 'auto-pick') {
        refreshSceneLock({ lockAsAnswered: false });
        recordQuestionBudgetAttempt(questionAttemptCountsRef.current, retryQuestionKey);
      }

      // Guard against concurrent overlapping requests overwriting newer state
      if (isAnalyzingRef.current) {
        restoreAttemptSnapshot();
        return;
      }
      analyzeAbortRef.current?.abort();
      const controller = new AbortController();
      analyzeAbortRef.current = controller;
      const reqSeq = ++activeRequestSeqRef.current;

      const attemptStartedAt = Date.now();
      lastAiAttemptAtRef.current = attemptStartedAt;
      if (captureSignature) {
        lastAttemptedSignatureRef.current = captureSignature;
      }
      if (triggerSource === 'auto-pick') {
        autoAttemptTimestampsRef.current = [
          ...autoAttemptTimestampsRef.current.filter((ts) => ts > attemptStartedAt - 60_000),
          attemptStartedAt,
        ];
      }
      usageRef.current = {
        ...usageRef.current,
        lastRequestTimestamp: attemptStartedAt,
      };
      onUsageUpdate(usageRef.current);

      lastAttemptRestoreRef.current = restoreAttemptSnapshot;
      isAnalyzingRef.current = true;
      analyzingStartedAtMsRef.current = attemptStartedAt;
      setIsAnalyzing(true);
      onStatusChange(
        'processing-question',
        useTextOnly
          ? 'Sending compact OCR text to AI...'
          : 'Solving cropped question region with AI Vision...'
      );
      setOverlayHint(useTextOnly ? 'Solving OCR text...' : 'Solving cropped image...');

      const isMulti = (parsed?.completeQuestions?.length ?? 0) >= 2;
      const detectedTier = classifyAiRoutingTier({
        question: parsed?.question,
        options: parsed?.options,
        hasImage: !useTextOnly,
        looksMultiQuestion: isMulti,
      });
      const isMathComplex = Boolean(
        parsed && isMathOrSymbolicComplex(parsed.question, parsed.options)
      );
      const inputChars =
        (parsed?.question.length ?? 0) + (parsed?.options.join(' ').length ?? 0);
      const minNeededForInput = inputChars > 0 ? Math.ceil(inputChars / 2.2) + 140 : 240;
      const baseBudget = currentSettings.maxOutputTokens ?? 420;
      const effectiveTokenBudget = isMulti
        ? Math.max(baseBudget, minNeededForInput, 560)
        : useTextOnly && detectedTier === 'fast-easy' && inputChars <= 160
          ? Math.min(baseBudget, 150)
          : detectedTier === 'deep-math' && isMathComplex
            ? Math.max(baseBudget, minNeededForInput, 520)
            : Math.max(baseBudget, minNeededForInput, 260);
      const usedMode: 'ocr-text' | 'vision-crop' = useTextOnly ? 'ocr-text' : 'vision-crop';

      try {
        // Strictly send at most 1 AI request per question — never follow up with token-boost retries,
        // automatic OCR-to-vision second calls, or post-response verification calls.
        const rawQuestionNumMatch = parsed?.rawText
          ? /(?:^|\n)\s*(?:question\s*(?:no\.?|number|#)?|q\.?)\s*(\d{1,3})\s*(?:[.:)\-]|\s|$)/i.exec(
              parsed.rawText
            )
          : null;
        const textQuestionToSend =
          parsed &&
          rawQuestionNumMatch &&
          !/^(?:question|q\.?)\s*\d|\d+[.)]/i.test(parsed.question.trim())
            ? `Question ${rawQuestionNumMatch[1]}: ${parsed.question}`
            : parsed?.question ?? '';

        const scrubbedTextPayload =
          useTextOnly && parsed
            ? scrubSensitiveQuestionPayload(
                {
                  question: textQuestionToSend,
                  options: parsed.options,
                  ...(parsed.options.length === 0 ? { recognizedText: parsed.rawText } : {}),
                },
                currentSettings.privacyBlocklist
              )
            : null;
        // When falling back to Vision AI on a cleaned watermark-removed crop, omit incomplete
        // OCR hints so Vision AI reads the spotless image directly without missing-option bias.
        const omitPartialHintForCleanedCrop = Boolean(visionCapture?.watermarkRemoved);
        const scrubbedHintPayload =
          !useTextOnly && !omitPartialHintForCleanedCrop && parsed
            ? scrubSensitiveQuestionPayload(
                {
                  question: parsed.question || undefined,
                  options: parsed.options?.length ? parsed.options : undefined,
                },
                currentSettings.privacyBlocklist
              )
            : null;

        const apiRes = await analyzePracticeQuestionRequest(
          useTextOnly && parsed && scrubbedTextPayload
            ? {
                question: scrubbedTextPayload.question ?? '',
                options: scrubbedTextPayload.options ?? [],
                ...(parsed.options.length === 0 && scrubbedTextPayload.recognizedText
                  ? { recognizedText: scrubbedTextPayload.recognizedText }
                  : {}),
                ocrConfidence: parsed.confidence,
                maxOutputTokens: effectiveTokenBudget,
              }
            : {
                imageBase64: visionCapture!.base64,
                mimeType: visionCapture!.mimeType,
                ...(scrubbedHintPayload?.question ? { question: scrubbedHintPayload.question } : {}),
                ...(scrubbedHintPayload?.options?.length
                  ? { options: scrubbedHintPayload.options }
                  : {}),
                ...(!omitPartialHintForCleanedCrop && parsed?.confidence !== undefined
                  ? { ocrConfidence: parsed.confidence }
                  : {}),
                maxOutputTokens: effectiveTokenBudget,
              },
          {
            signal: controller.signal,
            timeoutMs: LIVE_ANALYZE_TIMEOUT_MS,
            maxAttempts: 1,
          }
        );

        if (!mountedRef.current || reqSeq !== activeRequestSeqRef.current) return;

        consecutiveApiFailuresRef.current = 0;
        apiBackoffUntilRef.current = 0;
        autoPickHoldUntilRef.current = 0;
        failedRetryRef.current = { key: '', count: 0 };
        onAnalysisError(null);

        const nextUsage: UsageStats = {
          ...usageRef.current,
          sessionRequests: usageRef.current.sessionRequests + 1,
          lastRequestTimestamp: attemptStartedAt,
        };
        onUsageUpdate(nextUsage);

        updateDiag({
          lastApiDurationMs: apiRes.durationMs,
          lastApiStatus: apiRes.data.routingTier ? `200 OK · ${apiRes.data.routingTier}` : '200 OK',
        });

        if (!apiRes.data.hasQuestion || !apiRes.data.question) {
          const unreadableMessage =
            apiRes.data.answer?.trim() ||
            'Your question is not visible. Please move to the next question.';
          const unreadableGuidance =
            apiRes.data.explanation?.trim() ||
            'The question could not be read due to heavy blur, camera fog, lighting, or framing. Adjust the camera/scan box or move to the next question.';
          lastUnreadableAtRef.current = Date.now();
          if (
            triggerSource === 'auto-pick' &&
            canAttemptQuestionBudget(
              questionAttemptCountsRef.current,
              retryQuestionKey,
              MAX_REQUESTS_PER_SINGLE_QUESTION
            )
          ) {
            autoPickHoldUntilRef.current = Date.now() + 2000;
            restoreAttemptSnapshot();
            detectorRef.current.reset();
            onStatusChange('no-question-in-view', `${unreadableMessage} · Retrying automatically`);
            setOverlayHint('Not clear · Retrying automatically...');
          } else {
            autoPickHoldUntilRef.current = Date.now() + 4500;
            refreshSceneLock({ lockAsAnswered: false });
            onStatusChange('no-question-in-view', unreadableMessage);
            setOverlayHint('Not visible · Move to next question');
          }
          emitVisibilityAlert(
            'unreadable-question',
            'Question Not Visible',
            unreadableMessage,
            unreadableGuidance,
            triggerSource !== 'auto-pick'
          );
          return;
        }

        lastUnreadableAtRef.current = 0;
        alertThrottlerRef.current.markResultSynced();

        const fingerprint =
          apiRes.fingerprint ||
          computeContentFingerprint(apiRes.data.question, apiRes.data.options);

        const solvedFromImage =
          usedMode === 'vision-crop' &&
          !apiRes.data.isIncomplete &&
          !apiRes.data.verification?.abstained &&
          Boolean((apiRes.data.answer ?? '').trim()) &&
          !/^(?:no question detected|unable to determine)/i.test((apiRes.data.answer ?? '').trim());
        const clearAiAnswer =
          !apiRes.data.isIncomplete &&
          !apiRes.data.verification?.abstained &&
          Boolean((apiRes.data.answer ?? '').trim()) &&
          !/^(?:no question detected|unable to determine)/i.test((apiRes.data.answer ?? '').trim());
        const resolvedIsIncomplete = solvedFromImage
          ? false
          : apiRes.data.isIncomplete || Boolean(parsed?.isIncomplete);

        const apiAmbiguity = (apiRes.data.ambiguity ?? '').trim();
        // When AI clearly solved the cropped question without reporting ambiguity, do not let
        // stale local OCR warnings (e.g. slight frame blur) relabel the confident answer as "Possible".
        const combinedAmbiguity =
          solvedFromImage || (clearAiAnswer && !parsed?.isIncomplete)
            ? apiAmbiguity
            : [apiAmbiguity, ...(parsed?.uncertaintyReasons ?? [])]
                .filter(Boolean)
                .join(' ')
                .trim();

        const isUncertain =
          resolvedIsIncomplete ||
          Boolean(apiAmbiguity);

        onParsedQuestionChange({
          rawText:
            parsed?.rawText || [apiRes.data.question, ...apiRes.data.options].join('\n'),
          normalizedText: apiRes.data.question.toLowerCase(),
          question: apiRes.data.question,
          options: apiRes.data.options,
          confidence: parsed?.confidence ?? apiRes.data.confidence,
          isValidPracticeQuestion: true,
          isUncertain,
          isIncomplete: resolvedIsIncomplete,
          uncertaintyReasons: combinedAmbiguity ? [combinedAmbiguity] : [],
          fingerprint,
        });

        const existingPostAi = findCompletedQuestion(loadQuestionSessionState(), {
          fingerprint,
          question: apiRes.data.question,
          options: apiRes.data.options,
        });
        if (existingPostAi) {
          handleCompletedDuplicate(
            existingPostAi.entry,
            loadQuestionSessionState().activeFingerprint
          );
          return;
        }

        const isSameAsLast =
          triggerSource === 'auto-pick' &&
          isAlreadyAnsweredContent(fingerprint, apiRes.data.question, apiRes.data.options);

        if (isSameAsLast) {
          refreshSceneLock();
          onStatusChange(
            'locked-waiting-next',
            'Answered — move to next question when ready'
          );
          setOverlayHint('Answered · Move to next question');
          return;
        }

        const rawRecord: PracticeResultRecord = {
          id: createRecordId(),
          fingerprint,
          question: apiRes.data.question,
          recognizedText: parsed?.rawText,
          ocrConfidence: parsed?.confidence,
          sourceMode: usedMode,
          options: apiRes.data.options,
          correctOption: apiRes.data.correctOption,
          answer: apiRes.data.answer,
          explanation: apiRes.data.explanation,
          confidence: apiRes.data.confidence,
          ambiguity: combinedAmbiguity || undefined,
          isIncomplete: resolvedIsIncomplete,
          items: apiRes.data.items,
          verification: apiRes.data.verification,
          provider: apiRes.data.provider,
          routingTier: apiRes.data.routingTier,
          apiKeyId: apiRes.data.apiKeyId,
          apiKeyLabel: apiRes.data.apiKeyLabel,
          modelUsed: apiRes.data.modelUsed,
          usage: apiRes.data.usage,
          processingDurationMs: apiRes.durationMs,
          timestamp: new Date().toISOString(),
          savedImageDataUrl:
            currentSettings.retainImagesOnRequest && visionCapture
              ? visionCapture.dataUrl
              : undefined,
        };

        const sessionOutcome = completeQuestionSession(loadQuestionSessionState(), rawRecord);
        saveQuestionSessionState(sessionOutcome.state);
        const record = sessionOutcome.preservedResult;

        recordAnsweredLock(
          record.fingerprint,
          record.question,
          record.options,
          parsed?.rawText || record.recognizedText
        );

        let saveStatus: 'saved' | 'error' = 'saved';
        if (sessionOutcome.isNewQuestion) {
          try {
            await studyIndexedDb.cacheResult(record);
            await studyIndexedDb.saveHistoryItem(record);
          } catch {
            saveStatus = 'error';
          }
        }

        refreshSceneLock();
        onStatusChange(
          'locked-waiting-next',
          'Answered — move to next question when ready'
        );
        setOverlayHint('Answered · Move to next question');
        onResultReady(
          record,
          sessionOutcome.isNewQuestion ? 'live-ai' : 'cached',
          saveStatus,
          sessionOutcome.isNewQuestion
        );
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          if (mountedRef.current && reqSeq === activeRequestSeqRef.current) {
            restoreAttemptSnapshot();
            if (triggerSource === 'auto-pick') {
              detectorRef.current.reset();
            }
            onStatusChange('paused', 'Analysis cancelled');
          }
          return;
        }
        if (reqSeq !== activeRequestSeqRef.current) {
          return;
        }
        if (err instanceof PracticeApiError) {
          updateDiag({ lastApiStatus: `${err.code}${err.status ? ` (${err.status})` : ''}` });
          if (err.code === 'QUOTA_EXCEEDED') {
            if (triggerSource === 'auto-pick') {
              refreshSceneLock({ lockAsAnswered: false });
            }
            onAnalysisError(null);
            onStatusChange('quota-exceeded', 'AI tokens over · Scanning stays active');
            voiceAnswerService.announceTokensOver();
            setOverlayHint('AI tokens over · Move to next question');
            return;
          }

          const currentRetryCount =
            failedRetryRef.current.key === retryQuestionKey ? failedRetryRef.current.count : 0;
          const retryDecision =
            triggerSource === 'auto-pick'
              ? decideTransientAutoRetry({
                  errorCode: err.code,
                  retryAfterMs: err.retryAfterMs,
                  currentRetryCount,
                })
              : { shouldRetry: false, nextRetryCount: currentRetryCount, backoffMs: 0, isRateLimited: err.code === 'RATE_LIMITED' };

          if (retryDecision.shouldRetry) {
            failedRetryRef.current = {
              key: retryQuestionKey,
              count: retryDecision.nextRetryCount,
            };
            consecutiveApiFailuresRef.current += 1;
            const cappedRetryMs = capLiveBackoffMs(err.code, retryDecision.backoffMs);
            const retryUntil = Date.now() + cappedRetryMs;
            apiBackoffUntilRef.current = retryUntil;
            autoPickHoldUntilRef.current = retryUntil;
            wasInBackoffRef.current = true;
            // Refund transient upstream/network errors so a brief outage never permanently locks out this question.
            if (shouldRefundQuestionBudgetOnError(err.code)) {
              refundQuestionBudgetAttempt(questionAttemptCountsRef.current, retryQuestionKey);
            }
            // Unlock the stationary question so the auto-scan loop retries it automatically
            // once the short backoff elapses — no phone shake required.
            restoreAttemptSnapshot();
            detectorRef.current.reset();
            const waitSec = Math.max(1, Math.ceil(cappedRetryMs / 1000));
            onAnalysisError(null);
            onStatusChange(
              resolveRetryWaitStatus(),
              retryDecision.isRateLimited
                ? `Rate limit active · Retrying automatically in ${waitSec}s`
                : `Temporary delay · Retrying automatically in ${waitSec}s`
            );
            setOverlayHint(`Retrying automatically in ${waitSec}s...`);
            return;
          }

          if (triggerSource === 'auto-pick') {
            refreshSceneLock({ lockAsAnswered: false });
            if (shouldRefundQuestionBudgetOnError(err.code)) {
              refundQuestionBudgetAttempt(questionAttemptCountsRef.current, retryQuestionKey);
            }
          }
          consecutiveApiFailuresRef.current += 1;
          const backoffMs = capLiveBackoffMs(
            err.code,
            computeAutoPickBackoffMs(
              err.code,
              err.retryAfterMs,
              consecutiveApiFailuresRef.current
            )
          );
          const backoffUntil = Date.now() + backoffMs;
          apiBackoffUntilRef.current = backoffUntil;
          autoPickHoldUntilRef.current = backoffUntil;
          wasInBackoffRef.current = true;

          if (err.code === 'RATE_LIMITED') {
            const waitSec = Math.max(1, Math.ceil(backoffMs / 1000));
            onStatusChange('throttled', `Rate limit (30/min) · Auto-scan paused for ${waitSec}s`);
          } else if (err.code === 'NETWORK_ERROR') {
            onStatusChange('network-error', err.message);
          } else if (err.code === 'TIMEOUT') {
            onStatusChange('error', err.message);
          } else if (err.code === 'PROVIDER_UNAVAILABLE') {
            const waitSec = Math.max(1, Math.ceil(backoffMs / 1000));
            onStatusChange('error', `Provider busy (503) · Auto-scan paused for ${waitSec}s`);
          } else if (err.code === 'AUTH_ERROR' || err.code === 'PERMISSION_DENIED') {
            onStatusChange('error', err.message);
          } else {
            onStatusChange('error', err.message);
          }
          onAnalysisError(err.message);
          emitVisibilityAlert(
            'network-or-api',
            err.code === 'RATE_LIMITED'
              ? 'Request Rate Limit Reached (30 RPM)'
              : err.code === 'PROVIDER_UNAVAILABLE'
                ? 'NaraRouter Provider Temporarily Unavailable (503)'
                : err.code === 'MODEL_UNAVAILABLE'
                  ? 'Configured AI Model Unavailable'
                  : err.code === 'AUTH_ERROR'
                    ? 'API Authentication Failed (401)'
                    : err.code === 'PERMISSION_DENIED'
                      ? 'API Permission Denied (403)'
                      : err.code === 'TIMEOUT'
                        ? 'AI Request Timed Out'
                        : 'Temporary AI / Network Issue',
            err.message,
            err.code === 'RATE_LIMITED'
              ? 'The 30 requests/minute global cap is active. Wait briefly before scanning the next question (keys are NOT rotated for RPM limits).'
              : err.code === 'PROVIDER_UNAVAILABLE'
                ? 'Upstream NaraRouter service returned HTTP 503. Wait briefly and tap Scan Now, or submit via Review / Edit.'
                : err.code === 'TIMEOUT'
                  ? 'Tap Scan Now or use Review / Edit to submit question text directly.'
                  : err.code === 'AUTH_ERROR' || err.code === 'PERMISSION_DENIED'
                    ? 'Open Settings -> NaraRouter API to check server environment credentials.'
                    : 'Locked on current frame — tap Scan Now or move to the next question.',
            triggerSource !== 'auto-pick'
          );
          setOverlayHint(
            err.code === 'RATE_LIMITED'
              ? '30/min rate limit · Wait briefly'
              : err.code === 'PROVIDER_UNAVAILABLE'
                ? 'Provider unavailable (503) · Retry shortly'
                : err.code === 'TIMEOUT'
                  ? 'Timed out · Move to next or tap Scan Now'
                  : 'Request failed · Move to next or tap Scan Now'
          );
        } else {
          const message = err instanceof Error ? err.message : 'Failed to analyze question.';
          updateDiag({ lastApiStatus: 'ERROR' });
          const currentRetryCount =
            failedRetryRef.current.key === retryQuestionKey ? failedRetryRef.current.count : 0;
          const retryDecision =
            triggerSource === 'auto-pick'
              ? decideTransientAutoRetry({
                  errorCode: 'ERROR',
                  currentRetryCount,
                })
              : { shouldRetry: false, nextRetryCount: currentRetryCount, backoffMs: 0, isRateLimited: false };

          if (retryDecision.shouldRetry) {
            failedRetryRef.current = {
              key: retryQuestionKey,
              count: retryDecision.nextRetryCount,
            };
            consecutiveApiFailuresRef.current += 1;
            const cappedRetryMs = capLiveBackoffMs('ERROR', retryDecision.backoffMs);
            const retryUntil = Date.now() + cappedRetryMs;
            apiBackoffUntilRef.current = retryUntil;
            autoPickHoldUntilRef.current = retryUntil;
            wasInBackoffRef.current = true;
            restoreAttemptSnapshot();
            detectorRef.current.reset();
            const waitSec = Math.max(1, Math.ceil(cappedRetryMs / 1000));
            onAnalysisError(null);
            onStatusChange(
              resolveRetryWaitStatus(),
              `Temporary delay · Retrying automatically in ${waitSec}s`
            );
            setOverlayHint(`Retrying automatically in ${waitSec}s...`);
            return;
          }

          if (triggerSource === 'auto-pick') {
            refreshSceneLock({ lockAsAnswered: false });
          }
          consecutiveApiFailuresRef.current += 1;
          const backoffUntil =
            Date.now() +
            capLiveBackoffMs(
              'ERROR',
              computeAutoPickBackoffMs('ERROR', undefined, consecutiveApiFailuresRef.current)
            );
          apiBackoffUntilRef.current = backoffUntil;
          autoPickHoldUntilRef.current = backoffUntil;
          wasInBackoffRef.current = true;
          onStatusChange('error', message);
          onAnalysisError(message);
          emitVisibilityAlert(
            'network-or-api',
            'Temporary Processing Delay',
            message,
            'Locked on current question — tap Scan Now or move to the next question.',
            triggerSource !== 'auto-pick'
          );
          setOverlayHint('Move to next or tap Scan Now');
        }
      } finally {
        if (reqSeq === activeRequestSeqRef.current) {
          isAnalyzingRef.current = false;
          analyzingStartedAtMsRef.current = 0;
          lastAttemptRestoreRef.current = null;
          if (mountedRef.current) {
            setIsAnalyzing(false);
          }
        }
      }
    },
    [
      emitVisibilityAlert,
      onAnalysisError,
      onParsedQuestionChange,
      onResultReady,
      onStatusChange,
      onUsageUpdate,
      updateDiag,
    ]
  );

  const runLiveFrameCapturePipeline = useCallback(
    async (
      video: HTMLVideoElement,
      triggerSource: 'auto-pick' | 'manual',
      initialSignature?: FrameThumbSignature | null,
      options?: {
        silentUntilConfirmed?: boolean;
        preParsedOcr?: ParsedMcqQuestion | null;
        preOcrDurationMs?: number;
      }
    ) => {
      if (!isVideoElementReady(video) || isAnalyzingRef.current || isCaptureBusyRef.current) return;
      isCaptureBusyRef.current = true;
      captureBusyStartedAtMsRef.current = Date.now();
      try {

      const currentSettings = settingsRef.current;
      const mode = currentSettings.analysisMode ?? 'smart-hybrid';
      const silentUntilConfirmed = Boolean(options?.silentUntilConfirmed) && triggerSource === 'auto-pick';

      // Snapshot the frame signature synchronously alongside captureJpegForVision so async
      // OCR/AI latency never locks a newer question that enters the frame mid-request.
      const captureSignature =
        initialSignature ??
        sampleVideoSignature(
          video,
          currentSettings.scanRegion,
          'contain',
          digitalZoomScaleRef.current
        );

      // Capture cropped JPEG synchronously before async OCR so the exact frame matches
      let visionCapture: VisionJpegCapture | null = null;
      const visionMaxDim = Math.min(Math.max(currentSettings.imageMaxDimension, 1280), 1280);
      const ocrMaxDim = Math.max(
        1280,
        Math.min(1600, currentSettings.imageMaxDimension >= 1024 ? 1440 : 1280)
      );
      try {
        visionCapture = captureJpegForVision(
          video,
          video.videoWidth,
          video.videoHeight,
          visionMaxDim,
          0.82,
          {
            scanRegion: currentSettings.scanRegion,
            objectFit: 'contain',
            viewportWidth: video.clientWidth,
            viewportHeight: video.clientHeight,
            digitalZoom: digitalZoomScaleRef.current,
          }
        );
      } catch (err: unknown) {
        devWarn('frame-capture-error', {
          message: err instanceof Error ? err.message : 'Capture failed',
        });
        return;
      }

      const skipOcrBecauseUnreadable =
        visionCapture.isBlankFrame ||
        (triggerSource === 'auto-pick' &&
          visionCapture.visibilityStatus === 'fog-or-severe-blur');
      // Hybrid Privacy-First OCR: if repeating watermarks were detected AND cleaned locally,
      // run OCR strictly on the ALREADY-CLEANED tight crop so sensitive stamps never enter OCR.
      // Only skip OCR if watermark removal could not clear the frame safely.
      const skipOcrBecauseWatermarked =
        mode !== 'text-only' &&
        visionCapture.hasWatermark &&
        !visionCapture.watermarkRemoved;

      let parsed: ParsedMcqQuestion | null = options?.preParsedOcr ?? null;
      let ocrDurationMs: number | undefined = options?.preOcrDurationMs;

      if (
        !parsed &&
        mode !== 'vision-fallback' &&
        !skipOcrBecauseUnreadable &&
        !skipOcrBecauseWatermarked
      ) {
        try {
          if (!silentUntilConfirmed) {
            onStatusChange(
              'ocr-scanning',
              visionCapture.watermarkRemoved
                ? 'Reading cleaned question text locally...'
                : 'Running local OCR on scan region...'
            );
            setOverlayHint(
              visionCapture.watermarkRemoved
                ? 'Reading cleaned text...'
                : 'Reading text locally...'
            );
          }
          await yieldToNextPaint();
          if (!mountedRef.current || !isVideoElementReady(video)) return;

          const ocrResult = visionCapture.watermarkRemoved
            ? await getOcrPipeline().recognizeCleanedDataUrl(
                visionCapture.dataUrl,
                currentSettings.minOcrConfidence
              )
            : await getOcrPipeline().recognizeVideoFrame(video, {
                maxDimension: ocrMaxDim,
                minConfidence: currentSettings.minOcrConfidence,
                scanRegion: currentSettings.scanRegion,
                objectFit: 'contain',
                digitalZoom: digitalZoomScaleRef.current,
              });

          if (!mountedRef.current) return;
          if (ocrResult) {
            parsed = ocrResult.parsed;
            ocrDurationMs = ocrResult.ocrDurationMs;
            const honestPct = computeHonestOcrConfidencePercent({
              rawConfidence: ocrResult.ocrConfidence,
              parsed: ocrResult.parsed,
              imageQualityPercent: liveImageQualityRef.current,
              visibilityStatus: ocrResult.metrics.visibilityStatus,
            });
            setLiveOcrConfidence(honestPct);
            autoOptimizerRef.current.markOcrResult(honestPct, ocrResult.parsed, Date.now());
          }
        } catch (ocrErr: unknown) {
          devWarn('ocr-fallback-to-vision', {
            message: ocrErr instanceof Error ? ocrErr.message : 'OCR worker error',
          });
        }
      }

      if (visionCapture && !visionCapture.watermarkRemoved && parsed?.questionFocusBox) {
        visionCapture = await cropVisionCaptureByFocusBox(
          visionCapture,
          parsed.questionFocusBox,
          Math.max(1024, visionMaxDim)
        );
      }

      await processRecognizedQuestion({
        parsed,
        visionCapture,
        triggerSource,
        ocrDurationMs,
        captureSignature,
      });
      } finally {
        isCaptureBusyRef.current = false;
        captureBusyStartedAtMsRef.current = 0;
      }
    },
    [getOcrPipeline, onStatusChange, processRecognizedQuestion]
  );

  const triggerAutoTextFocus = useCallback(async (focusPoint: { x: number; y: number }) => {
    const track = streamRef.current?.getVideoTracks()[0];
    const video = videoRef.current;
    const container = viewportContainerRef.current;
    if (!track || !video || !container) return;

    const caps = detectCameraFocusCapabilities(track);
    const rect = container.getBoundingClientRect();
    const camPoint = mapViewportPointToCameraPoint({
      x: focusPoint.x * rect.width,
      y: focusPoint.y * rect.height,
      viewportWidth: rect.width,
      viewportHeight: rect.height,
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
      objectFit: 'contain',
      digitalZoom: digitalZoomScaleRef.current,
    });

    let targetEv: number | null = null;
    if (caps.exposureCompensationRange) {
      const expStats = sampleLocalRegionExposure(video, camPoint.x, camPoint.y);
      if (expStats) {
        const currentSettings = (track.getSettings?.() ?? {}) as {
          exposureCompensation?: number;
        };
        targetEv = computeSafeExposureCompensation({
          meanLuminance: expStats.meanLuminance,
          highlightRatio: expStats.highlightRatio,
          minEv: caps.exposureCompensationRange.min,
          maxEv: caps.exposureCompensationRange.max,
          step: caps.exposureCompensationRange.step,
          currentEv: currentSettings.exposureCompensation,
        });
      }
    }

    await triggerPointAutofocus({
      track,
      capabilities: caps,
      point: camPoint,
      targetEv,
    });
  }, []);

  const startCameraStream = useCallback(
    async (opts?: { deviceId?: string | null; facing?: 'environment' | 'user'; forceRestart?: boolean }) => {
      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function'
      ) {
        const isInsecure = typeof window !== 'undefined' && window.isSecureContext === false;
        const resolution = classifyCameraInitializationError(
          { name: isInsecure ? 'SecurityError' : 'UnsupportedError' },
          { isSecureContext: !isInsecure }
        );
        setCameraState('unsupported');
        updateDiag({ cameraState: 'unsupported' });
        setCameraError(resolution.message);
        setCameraSettingsSteps(resolution.settingsSteps);
        onStatusChange(
          'error',
          isInsecure
            ? 'HTTPS required for live camera — image upload available'
            : 'Camera API unsupported in this browser'
        );
        return;
      }

      if (opts?.forceRestart) {
        permissionGrantedSessionRef.current = false;
        permissionStateRef.current = 'prompt';
        setPermissionState('prompt');
        stopTracks();
      }

      const targetFacing = opts?.facing ?? facingMode;
      const targetDeviceId = opts?.deviceId !== undefined ? opts.deviceId : selectedDeviceId;
      const activeTrack = streamRef.current?.getVideoTracks()?.[0];
      const hasLiveTrack = Boolean(activeTrack && activeTrack.readyState === 'live');
      const currentActiveDeviceId = activeTrack?.getSettings?.().deviceId ?? selectedDeviceId ?? null;

      // Never repeatedly request camera permission when permission is already granted
      // and the requested live video track is already active.
      if (
        !shouldRequestNewCameraStream({
          hasLiveStreamTrack: hasLiveTrack,
          permissionState: permissionStateRef.current,
          permissionGrantedInSession: permissionGrantedSessionRef.current,
          currentDeviceId: currentActiveDeviceId,
          targetDeviceId,
          currentFacing: facingMode,
          targetFacing,
          forceRestart: opts?.forceRestart,
        })
      ) {
        setCameraState('active');
        setCameraError('');
        setCameraSettingsSteps([]);
        return;
      }

      // If an identical initial acquisition is already in flight, join it rather than issuing
      // duplicate concurrent getUserMedia requests (unless forceRestart or invalidated by unmount).
      if (
        !opts?.forceRestart &&
        inFlightAcquireRef.current &&
        opts?.deviceId === undefined &&
        opts?.facing === undefined
      ) {
        const activePromise = inFlightAcquireRef.current;
        const activeAcquireSnapshot = acquireIdRef.current;
        await activePromise.catch(() => undefined);
        if (mountedRef.current && acquireIdRef.current === activeAcquireSnapshot) {
          return;
        }
      }

      if (!opts?.forceRestart) {
        stopTracks();
      }
      detectorRef.current.reset();
      const myAcquireId = acquireIdRef.current;

      if (inFlightAcquireRef.current) {
        await inFlightAcquireRef.current.catch(() => undefined);
        if (!mountedRef.current || myAcquireId !== acquireIdRef.current) {
          return;
        }
      }

      const runAcquire = async () => {
        const startCopy = resolveCameraStartingCopy(
          permissionStateRef.current,
          permissionGrantedSessionRef.current
        );
        setCameraState('starting');
        updateDiag({ cameraState: 'starting', detectorState: 'waiting-initial' });
        setCameraError('');
        setCameraSettingsSteps([]);
        onStatusChange('camera-starting', startCopy.statusDetail);

        // Keep initial getUserMedia constraints strictly standard so mobile browsers
        // never silently downgrade to 640x480 when rejecting non-standard keys.
        const preferredConstraints: MediaTrackConstraints = targetDeviceId
          ? {
              deviceId: { exact: targetDeviceId },
              width: { ideal: 1920, max: 3840 },
              height: { ideal: 1080, max: 2160 },
              aspectRatio: { ideal: 16 / 9 },
            }
          : {
              facingMode: { ideal: targetFacing },
              width: { ideal: 1920, max: 3840 },
              height: { ideal: 1080, max: 2160 },
              aspectRatio: { ideal: 16 / 9 },
            };

        let acquiredStream: MediaStream | null = null;
        try {
          devLog('camera-getUserMedia-request', {
            targetFacing,
            hasDeviceId: Boolean(targetDeviceId),
          });
          try {
            acquiredStream = await navigator.mediaDevices.getUserMedia({
              video: preferredConstraints,
              audio: false,
            });
          } catch (constraintErr: unknown) {
            const errName = (constraintErr as { name?: string })?.name ?? '';
            if (
              errName === 'OverconstrainedError' ||
              errName === 'ConstraintNotSatisfiedError'
            ) {
              // Graceful constraint fallback on devices rejecting ideal/exact resolution
              acquiredStream = await navigator.mediaDevices.getUserMedia({
                video: targetDeviceId ? true : { facingMode: { ideal: targetFacing } },
                audio: false,
              });
            } else {
              throw constraintErr;
            }
          }

          if (!mountedRef.current || myAcquireId !== acquireIdRef.current) {
            for (const track of acquiredStream.getTracks()) {
              try {
                track.stop();
              } catch {
                // ignore
              }
            }
            return;
          }

          streamRef.current = acquiredStream;
          const video = videoRef.current;
          if (!video) {
            stopTracks();
            return;
          }

          video.srcObject = acquiredStream;
          await video.play().catch(() => undefined);

          const ready = await waitForVideoReady(video);
          if (!mountedRef.current || myAcquireId !== acquireIdRef.current) {
            return;
          }

          if (!ready) {
            throw new Error('Camera stream started, but video frames never became ready.');
          }

          setVideoDimensions({ w: video.videoWidth, h: video.videoHeight });

          const [track] = acquiredStream.getVideoTracks();
          let zoomRange: { min?: number; max?: number; step?: number } | null = null;
          hardwareZoomFailedRef.current = false;
          if (track) {
            try {
              const caps = track.getCapabilities?.() as MediaTrackCapabilities & {
                torch?: boolean;
                zoom?: { min?: number; max?: number; step?: number };
                focusMode?: string[];
                focusDistance?: { min?: number; max?: number };
                pointsOfInterest?: boolean;
                imageStabilization?: boolean;
              };
              setTorchSupported(Boolean(caps?.torch));
              const detectedFocusCaps = detectCameraFocusCapabilities(track);
              setFocusCapabilities(detectedFocusCaps);
              const canFocus = Boolean(
                detectedFocusCaps.supportsPointFocus ||
                  detectedFocusCaps.supportsFocusLock ||
                  detectedFocusCaps.supportsFocusDistance
              );
              setSupportsTapFocus(canFocus);
              zoomRange = caps?.zoom ?? null;

              const advCaps = caps as MediaTrackCapabilities & {
                focusMode?: string[];
                imageStabilization?: boolean;
                exposureMode?: string[];
                whiteBalanceMode?: string[];
                sharpness?: { min?: number; max?: number; step?: number };
              };
              const advConstraints: Record<string, unknown> = {};
              if (advCaps?.focusMode?.includes('continuous')) {
                advConstraints.focusMode = 'continuous';
              }
              if (advCaps?.exposureMode?.includes('continuous')) {
                advConstraints.exposureMode = 'continuous';
              }
              if (advCaps?.whiteBalanceMode?.includes('continuous')) {
                advConstraints.whiteBalanceMode = 'continuous';
              }
              if (advCaps?.imageStabilization) {
                advConstraints.imageStabilization = true;
              }
              if (
                advCaps?.sharpness &&
                typeof advCaps.sharpness.min === 'number' &&
                typeof advCaps.sharpness.max === 'number' &&
                advCaps.sharpness.max > advCaps.sharpness.min
              ) {
                // Gently boost sensor sharpness for crisp laptop/document text without haloing
                const span = advCaps.sharpness.max - advCaps.sharpness.min;
                const rawSharp = advCaps.sharpness.min + span * 0.72;
                const step =
                  typeof advCaps.sharpness.step === 'number' && advCaps.sharpness.step > 0
                    ? advCaps.sharpness.step
                    : 0;
                advConstraints.sharpness =
                  step > 0
                    ? advCaps.sharpness.min +
                      Math.round((rawSharp - advCaps.sharpness.min) / step) * step
                    : rawSharp;
              }
              if (Object.keys(advConstraints).length > 0) {
                try {
                  await track.applyConstraints({
                    advanced: [advConstraints] as unknown as MediaTrackConstraintSet[],
                  });
                } catch {
                  // Retry critical focus mode alone if combined advanced set was rejected
                  if (advConstraints.focusMode) {
                    try {
                      await track.applyConstraints({
                        advanced: [{ focusMode: advConstraints.focusMode }] as unknown as MediaTrackConstraintSet[],
                      });
                    } catch {
                      // Ignore if unsupported
                    }
                  }
                }
              }
            } catch {
              setTorchSupported(false);
              setSupportsTapFocus(false);
              setFocusCapabilities(detectCameraFocusCapabilities(null));
            }

            track.addEventListener('ended', () => {
              if (!mountedRef.current) return;
              streamRef.current = null;
              setTorchSupported(false);
              setTorchEnabled(false);
              setZoomNotice(null);
              releaseWakeLock();
              setCameraState('interrupted');
              updateDiag({ cameraState: 'interrupted', videoResolution: 'none' });
              const msg = 'Camera stream disconnected or ended by the browser/OS.';
              setCameraError(msg);
              onStatusChange('paused', 'Camera disconnected');
              emitVisibilityAlert(
                'camera-issue',
                'Camera Disconnected',
                msg,
                'Tap Start / Resume Camera on your scanning device to continue.',
                true
              );
            });
          }

          let enumeratedVideoDevices: MediaDeviceInfo[] = [];
          if (typeof navigator.mediaDevices.enumerateDevices === 'function') {
            const all = await navigator.mediaDevices.enumerateDevices().catch(() => []);
            enumeratedVideoDevices = all.filter((d) => d.kind === 'videoinput');
            if (mountedRef.current && myAcquireId === acquireIdRef.current) {
              setVideoDevices(enumeratedVideoDevices);
            }
          }

          const activeDeviceId = track?.getSettings?.().deviceId ?? targetDeviceId ?? null;
          const nextZoomCaps = resolveCameraZoomCapabilities({
            zoomRange,
            devices: enumeratedVideoDevices,
            facingMode: targetFacing,
            currentDeviceId: activeDeviceId,
          });
          if (nextZoomCaps.primaryBackDeviceId) {
            primaryBackDeviceIdRef.current = nextZoomCaps.primaryBackDeviceId;
          }
          zoomCapsRef.current = nextZoomCaps;
          if (mountedRef.current && myAcquireId === acquireIdRef.current) {
            setZoomCaps(nextZoomCaps);
          }

          const initialPlan = resolveCameraZoomPlan({
            desiredZoom: zoomLevelRef.current,
            capabilities: nextZoomCaps,
            facingMode: targetFacing,
            activeDeviceId,
            hardwareZoomFailed: false,
            allowMultiLensSwitch: true,
          });

          if (
            initialPlan.requiresLensSwitchTo === 'ultra-wide' &&
            nextZoomCaps.ultraWideDeviceId &&
            activeDeviceId !== nextZoomCaps.ultraWideDeviceId
          ) {
            // Re-acquire directly on ultra-wide rear lens when 0.5x was pre-selected
            void startCameraStream({
              deviceId: nextZoomCaps.ultraWideDeviceId,
              facing: 'environment',
            });
            return;
          }

          let initialDigitalScale = initialPlan.digitalZoomScale;
          let initialStrategy = initialPlan.strategy;
          if (track && initialPlan.targetHardwareZoom !== null) {
            try {
              await track.applyConstraints({
                advanced: [{ zoom: initialPlan.targetHardwareZoom } as MediaTrackConstraintSet],
              });
            } catch {
              hardwareZoomFailedRef.current = true;
              const fallbackPlan = resolveCameraZoomPlan({
                desiredZoom: zoomLevelRef.current,
                capabilities: nextZoomCaps,
                facingMode: targetFacing,
                activeDeviceId,
                hardwareZoomFailed: true,
                allowMultiLensSwitch: false,
              });
              initialDigitalScale = fallbackPlan.digitalZoomScale;
              initialStrategy = fallbackPlan.strategy;
            }
          }

          digitalZoomScaleRef.current = initialDigitalScale;
          if (mountedRef.current && myAcquireId === acquireIdRef.current) {
            setDigitalZoomScale(initialDigitalScale);
            setZoomSourceKind(
              initialStrategy === 'hybrid-digital'
                ? 'hybrid'
                : initialStrategy === 'digital-fallback'
                  ? 'digital'
                  : initialStrategy === 'multi-lens'
                    ? 'multi-lens'
                    : 'native'
            );
          }

          const resolution = `${video.videoWidth}x${video.videoHeight}`;
          permissionGrantedSessionRef.current = true;
          permissionStateRef.current = 'granted';
          setPermissionState('granted');
          setCameraSettingsSteps([]);
          setCameraState('active');
          updateDiag({ cameraState: 'active', videoResolution: resolution });
          devLog('camera-ready', { resolution });
          void acquireWakeLock();

          onStatusChange(
            'watching-scene',
            'Auto-scanning live — align question inside the scan box'
          );
          setOverlayHint('Auto-scanning · Align question inside box');
        } catch (err: unknown) {
          if (acquiredStream) {
            for (const track of acquiredStream.getTracks()) {
              try {
                track.stop();
              } catch {
                // ignore
              }
            }
          }
          if (!mountedRef.current || myAcquireId !== acquireIdRef.current) {
            return;
          }

          stopTracks();
          const domErr = err as { name?: string; message?: string };
          const name = domErr?.name ?? '';
          devWarn('camera-error', { name, message: domErr?.message });

          const resolved = classifyCameraInitializationError(err, {
            isSecureContext: typeof window !== 'undefined' ? window.isSecureContext !== false : true,
          });
          if (resolved.state === 'permission-denied') {
            permissionGrantedSessionRef.current = false;
            permissionStateRef.current = 'denied';
            setPermissionState('denied');
          }

          setCameraState(resolved.state);
          updateDiag({ cameraState: resolved.state, videoResolution: 'none' });
          setCameraError(resolved.message);
          setCameraSettingsSteps(resolved.settingsSteps);
          onStatusChange(
            'error',
            resolved.state === 'permission-denied'
              ? 'Camera permission denied — enable in browser settings or upload image'
              : 'Camera unavailable — image upload available'
          );
        }
      };

      const promise = runAcquire();
      inFlightAcquireRef.current = promise;
      try {
        await promise;
      } finally {
        if (inFlightAcquireRef.current === promise) {
          inFlightAcquireRef.current = null;
        }
      }
    },
    [facingMode, onStatusChange, selectedDeviceId, stopTracks, updateDiag]
  );

  const scheduleZoomDetectorReset = useCallback(() => {
    if (zoomDetectorResetTimerRef.current) {
      clearTimeout(zoomDetectorResetTimerRef.current);
    }
    zoomDetectorResetTimerRef.current = setTimeout(() => {
      zoomDetectorResetTimerRef.current = null;
      const v = videoRef.current;
      // Preserve locked/answered state across zoom changes by re-anchoring to the new zoom framing
      // instead of resetting to 'waiting-initial' (which would re-trigger auto-pick on the same question).
      if (
        (detectorRef.current.currentState === 'locked' ||
          lastAnsweredQuestionRef.current ||
          lastAttemptedSignatureRef.current) &&
        v &&
        isVideoElementReady(v)
      ) {
        const newZoomedSig = sampleVideoSignature(
          v,
          settingsRef.current.scanRegion,
          'contain',
          digitalZoomScaleRef.current
        );
        if (newZoomedSig && !newZoomedSig.isBlank) {
          detectorRef.current.markCaptured(newZoomedSig);
          lastAnsweredSignatureRef.current = newZoomedSig;
          lastAttemptedSignatureRef.current = newZoomedSig;
          return;
        }
      }
      if (detectorRef.current.currentState !== 'locked') {
        currentParsedQuestionRef.current = null;
        detectorRef.current.reset();
      }
    }, 240);
  }, []);

  const queueHardwareZoomConstraint = useCallback(
    (track: MediaStreamTrack, targetZoom: number) => {
      pendingHardwareZoomRef.current = { track, zoom: targetZoom };
      if (applyingHardwareZoomRef.current) {
        return;
      }

      applyingHardwareZoomRef.current = true;
      void (async () => {
        try {
          while (pendingHardwareZoomRef.current) {
            const nextOp = pendingHardwareZoomRef.current;
            pendingHardwareZoomRef.current = null;
            if (!mountedRef.current || nextOp.track.readyState === 'ended') {
              continue;
            }
            try {
              await nextOp.track.applyConstraints({
                advanced: [{ zoom: nextOp.zoom } as MediaTrackConstraintSet],
              });
            } catch {
              hardwareZoomFailedRef.current = true;
              const fallbackPlan = resolveCameraZoomPlan({
                desiredZoom: zoomLevelRef.current,
                capabilities: zoomCapsRef.current,
                facingMode,
                activeDeviceId:
                  streamRef.current?.getVideoTracks()[0]?.getSettings?.().deviceId ??
                  selectedDeviceId,
                hardwareZoomFailed: true,
                allowMultiLensSwitch: false,
              });
              digitalZoomScaleRef.current = fallbackPlan.digitalZoomScale;
              if (mountedRef.current) {
                setDigitalZoomScale(fallbackPlan.digitalZoomScale);
                setZoomSourceKind('digital');
              }
            }
          }
        } finally {
          applyingHardwareZoomRef.current = false;
        }
      })();
    },
    [facingMode, selectedDeviceId]
  );

  const applyZoomImmediate = useCallback(
    (
      rawZoom: number,
      options?: {
        allowMultiLensSwitch?: boolean;
        resetDetector?: boolean;
      }
    ) => {
      const clamped = clampCameraZoom(rawZoom);
      setZoomLevel(clamped);
      zoomLevelRef.current = clamped;

      const track = streamRef.current?.getVideoTracks()[0];
      if (cameraState !== 'active' || !track) {
        return;
      }

      const currentDeviceId = track.getSettings?.().deviceId ?? selectedDeviceId;
      const plan = resolveCameraZoomPlan({
        desiredZoom: clamped,
        capabilities: zoomCapsRef.current,
        facingMode,
        activeDeviceId: currentDeviceId,
        hardwareZoomFailed: hardwareZoomFailedRef.current,
        allowMultiLensSwitch: options?.allowMultiLensSwitch ?? false,
      });

      if (plan.requiresLensSwitchTo === 'ultra-wide' && zoomCapsRef.current.ultraWideDeviceId) {
        if (currentDeviceId) {
          primaryBackDeviceIdRef.current = currentDeviceId;
        }
        setIsSwitchingZoom(true);
        setSelectedDeviceId(zoomCapsRef.current.ultraWideDeviceId);
        setDigitalZoomScale(1);
        digitalZoomScaleRef.current = 1;
        setZoomSourceKind('multi-lens');
        setZoomNotice(null);
        void startCameraStream({
          deviceId: zoomCapsRef.current.ultraWideDeviceId,
          facing: 'environment',
        }).finally(() => {
          if (mountedRef.current) setIsSwitchingZoom(false);
        });
        return;
      }

      if (plan.requiresLensSwitchTo === 'primary') {
        const backId = primaryBackDeviceIdRef.current ?? zoomCapsRef.current.primaryBackDeviceId;
        setIsSwitchingZoom(true);
        setSelectedDeviceId(backId);
        setZoomSourceKind('native');
        setZoomNotice(null);
        void startCameraStream({
          deviceId: backId ?? null,
          facing: 'environment',
        }).finally(() => {
          if (mountedRef.current) setIsSwitchingZoom(false);
        });
        return;
      }

      if (plan.targetHardwareZoom !== null) {
        queueHardwareZoomConstraint(track, plan.targetHardwareZoom);
      }

      digitalZoomScaleRef.current = plan.digitalZoomScale;
      setDigitalZoomScale(plan.digitalZoomScale);
      setZoomSourceKind(
        plan.strategy === 'hybrid-digital'
          ? 'hybrid'
          : plan.strategy === 'digital-fallback'
            ? 'digital'
            : plan.strategy === 'multi-lens'
              ? 'multi-lens'
              : 'native'
      );

      if (plan.strategy === 'widest-available' && clamped < 0.85) {
        setZoomNotice('Widest lens active · 0.5× hardware unavailable');
      } else {
        setZoomNotice(null);
      }

      if (options?.resetDetector) {
        scheduleZoomDetectorReset();
      }
    },
    [
      cameraState,
      facingMode,
      queueHardwareZoomConstraint,
      scheduleZoomDetectorReset,
      selectedDeviceId,
      startCameraStream,
    ]
  );

  const handleSelectZoomPreset = useCallback(
    (nextZoom: number) => {
      autoOptimizerRef.current.onManualZoomChanged();

      const target = saveCameraZoom(nextZoom);
      if (zoomPresetAnimRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(zoomPresetAnimRafRef.current);
        zoomPresetAnimRafRef.current = null;
      }
      setIsScrubbingZoom(false);

      const track = streamRef.current?.getVideoTracks()[0];
      if (cameraState !== 'active' || !track) {
        setZoomLevel(target);
        zoomLevelRef.current = target;
        return;
      }

      const currentDeviceId = track.getSettings?.().deviceId ?? selectedDeviceId;
      const targetPlan = resolveCameraZoomPlan({
        desiredZoom: target,
        capabilities: zoomCapsRef.current,
        facingMode,
        activeDeviceId: currentDeviceId,
        hardwareZoomFailed: hardwareZoomFailedRef.current,
        allowMultiLensSwitch: true,
      });

      // If switching physical lens for 0.5x ultra-wide or pure digital CSS transition, apply cleanly
      if (
        targetPlan.requiresLensSwitchTo !== null ||
        targetPlan.strategy === 'digital-fallback' ||
        targetPlan.strategy === 'widest-available' ||
        typeof requestAnimationFrame !== 'function'
      ) {
        applyZoomImmediate(target, {
          allowMultiLensSwitch: true,
          resetDetector: true,
        });
        return;
      }

      // Smoothly interpolate native/hybrid zoom over 180ms without restarting the camera
      const startZoom = zoomLevelRef.current;
      if (Math.abs(target - startZoom) < 0.02) {
        applyZoomImmediate(target, {
          allowMultiLensSwitch: true,
          resetDetector: true,
        });
        return;
      }

      const durationMs = 180;
      const startTime = performance.now();
      const stepFrame = (now: number) => {
        if (!mountedRef.current) return;
        const progress = Math.min(1, (now - startTime) / durationMs);
        const eased = 1 - Math.pow(1 - progress, 3);
        const lerped = startZoom + (target - startZoom) * eased;
        applyZoomImmediate(progress >= 1 ? target : lerped, {
          allowMultiLensSwitch: progress >= 1,
          resetDetector: progress >= 1,
        });
        if (progress < 1) {
          zoomPresetAnimRafRef.current = requestAnimationFrame(stepFrame);
        } else {
          zoomPresetAnimRafRef.current = null;
        }
      };

      zoomPresetAnimRafRef.current = requestAnimationFrame(stepFrame);
    },
    [applyZoomImmediate, cameraState, facingMode, selectedDeviceId]
  );

  // Lifecycle: immediate camera permission & auto-start, permission-change watcher, visibility pause, cleanup
  useEffect(() => {
    mountedRef.current = true;
    let activePermStatus: { removeEventListener?: (t: 'change', fn: () => void) => void; onchange?: unknown } | null = null;
    let handlePermChange: (() => void) | null = null;

    if (autoStartCamera) {
      setCameraState('starting');
      // Request camera immediately with zero delays, loading gates, or extra steps
      void startCameraStream();

      // Non-blocking Permissions API check to tailor UI copy & react if user allows/blocks in settings
      void queryCameraPermissionStatus().then(({ state, statusObj }) => {
        if (!mountedRef.current) return;
        permissionStateRef.current = state;
        setPermissionState(state);
        if (state === 'granted') {
          permissionGrantedSessionRef.current = true;
        }
        if (statusObj && typeof statusObj.addEventListener === 'function') {
          handlePermChange = () => {
            if (!mountedRef.current) return;
            const updated =
              statusObj.state === 'granted' ||
              statusObj.state === 'denied' ||
              statusObj.state === 'prompt'
                ? statusObj.state
                : 'unsupported';
            permissionStateRef.current = updated;
            setPermissionState(updated);
            if (updated === 'granted') {
              permissionGrantedSessionRef.current = true;
              if (!streamRef.current && !inFlightAcquireRef.current) {
                void startCameraStream();
              }
            } else if (updated === 'denied') {
              permissionGrantedSessionRef.current = false;
              stopTracks();
              const deniedRes = classifyCameraInitializationError({ name: 'NotAllowedError' });
              setCameraState('permission-denied');
              setCameraError(deniedRes.message);
              setCameraSettingsSteps(deniedRes.settingsSteps);
              updateDiag({ cameraState: 'permission-denied', videoResolution: 'none' });
              onStatusChange('error', 'Camera permission denied — enable in browser settings');
            }
          };
          statusObj.addEventListener('change', handlePermChange);
          activePermStatus = statusObj;
        }
      });
    } else {
      setCameraState('stopped');
      setCameraError('Camera ready. Tap Start Camera to begin.');
    }

    const handleVisibility = () => {
      // Continuous non-stop operation: never pause camera stream on visibility change
    };

    const handlePageHide = () => {
      analyzeAbortRef.current?.abort();
      stopTracks();
    };

    const handleOffline = () => {
      setIsOffline(true);
      onStatusChange('offline', 'Network offline — local OCR available, AI paused');
      setOverlayHint('Offline · Waiting for connection');
    };

    const handleOnline = () => {
      setIsOffline(false);
      apiBackoffUntilRef.current = 0;
      autoPickHoldUntilRef.current = 0;
      consecutiveApiFailuresRef.current = 0;
      failedRetryRef.current = { key: '', count: 0 };
      if (!lastAnsweredQuestionRef.current || detectorRef.current.currentState !== 'locked') {
        detectorRef.current.reset();
      }
      if (streamRef.current) {
        onStatusChange('watching-scene', 'Connection restored — auto-scanning active');
        setOverlayHint('Connection restored · Auto-scanning');
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);

    return () => {
      mountedRef.current = false;
      if (activePermStatus && handlePermChange && typeof activePermStatus.removeEventListener === 'function') {
        activePermStatus.removeEventListener('change', handlePermChange);
      }
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
      analyzeAbortRef.current?.abort();
      activeRequestSeqRef.current += 1;
      stopTracks();
      void ocrPipelineRef.current?.dispose();
      ocrPipelineRef.current = null;
      releaseFrameProcessorBuffers();
      updateDiag({ cameraState: 'stopped' });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Non-blocking sequential scene-change & OCR loop (fault-tolerant for 4+ hour continuous sessions)
  useEffect(() => {
    if (cameraState !== 'active' || isOffline) {
      return;
    }

    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const tick = async () => {
      if (cancelled || !mountedRef.current) return;

      try {
        const nowWatchMs = Date.now();
        // Hard watchdog: never allow a hung fetch/promise/IndexedDB write to freeze "Solving..." for minutes.
        if (
          isAnalyzingRef.current &&
          isAnalysisWatchdogExpired(analyzingStartedAtMsRef.current, nowWatchMs)
        ) {
          devWarn('live-analysis-watchdog-reset', {
            elapsedMs: nowWatchMs - analyzingStartedAtMsRef.current,
          });
          analyzeAbortRef.current?.abort();
          analyzeAbortRef.current = null;
          activeRequestSeqRef.current += 1;
          isAnalyzingRef.current = false;
          analyzingStartedAtMsRef.current = 0;
          isCaptureBusyRef.current = false;
          captureBusyStartedAtMsRef.current = 0;
          lastAttemptRestoreRef.current?.();
          lastAttemptRestoreRef.current = null;
          detectorRef.current.reset();
          setIsAnalyzing(false);
          onStatusChange('watching-scene', 'Request timed out — resuming continuous scan');
          setOverlayHint('Resuming auto-scan...');
        } else if (
          isCaptureBusyRef.current &&
          !isAnalyzingRef.current &&
          isCaptureWatchdogExpired(captureBusyStartedAtMsRef.current, nowWatchMs)
        ) {
          devWarn('live-capture-watchdog-reset', {
            elapsedMs: nowWatchMs - captureBusyStartedAtMsRef.current,
          });
          isCaptureBusyRef.current = false;
          captureBusyStartedAtMsRef.current = 0;
          detectorRef.current.reset();
          onStatusChange('watching-scene', 'Scanner recovered — continuing auto-scan');
        }

        const video = videoRef.current;
        if (
          video &&
          isVideoElementReady(video) &&
          !isAnalyzingRef.current
        ) {
          const signature = sampleVideoSignature(
            video,
            settingsRef.current.scanRegion,
            'contain',
            digitalZoomScaleRef.current
          );
          if (signature) {
            const nowMs = Date.now();
            const quality = assessFrameQualityFromSignature(
              signature,
              video.videoWidth,
              video.videoHeight,
              digitalZoomScaleRef.current
            );
            liveImageQualityRef.current = quality.qualityScore;
            if (lastReportedQualityRef.current !== quality.qualityScore) {
              lastReportedQualityRef.current = quality.qualityScore;
              setLiveImageQuality(quality.qualityScore);
            }

            let inCooldownOrHold =
              nowMs < apiBackoffUntilRef.current || nowMs < autoPickHoldUntilRef.current;

            if (!inCooldownOrHold && wasInBackoffRef.current) {
              wasInBackoffRef.current = false;
              detectorRef.current.reset();
              onStatusChange('watching-scene', 'Resuming continuous auto-scan...');
              setOverlayHint('Auto-scanning active');
            }

            if (inCooldownOrHold) {
              // If a new question enters view while holding on an older question, leave the hold immediately.
              if (nowMs >= apiBackoffUntilRef.current && autoPickHoldUntilRef.current > nowMs) {
                const prevQualitySig =
                  lastAnsweredSignatureRef.current ?? lastAttemptedSignatureRef.current;
                if (prevQualitySig) {
                  const delta = computeSceneDelta(prevQualitySig, signature);
                  const statDelta = computeStationaryTextDelta(prevQualitySig, signature);
                  const inkZoneDelta = computeDarkInkZoneDelta(
                    prevQualitySig.darkInkZones,
                    signature.darkInkZones
                  ).zoneDelta;
                  const currentSens = Math.max(
                    0.038,
                    Math.min(0.055, settingsRef.current.changeSensitivity ?? 0.05)
                  );
                  if (delta >= currentSens || statDelta >= 0.16 || inkZoneDelta >= 0.11) {
                    autoPickHoldUntilRef.current = 0;
                    lastUnreadableAtRef.current = 0;
                    currentParsedQuestionRef.current = null;
                    failedRetryRef.current = { key: '', count: 0 };
                    inCooldownOrHold = false;
                  }
                }
              }
            }

            if (!inCooldownOrHold) {
              const evalResult = detectorRef.current.evaluateFrame(signature, isAnalyzingRef.current);
              const currentSens = Math.max(0.038, Math.min(0.055, settingsRef.current.changeSensitivity ?? 0.05));
              const stationaryDelta = lastAnsweredSignatureRef.current
                ? computeStationaryTextDelta(lastAnsweredSignatureRef.current, signature)
                : 0;
              const darkInkZoneDelta = lastAnsweredSignatureRef.current
                ? computeDarkInkZoneDelta(
                    lastAnsweredSignatureRef.current.darkInkZones,
                    signature.darkInkZones
                  ).zoneDelta
                : 0;
              const sceneChanged =
                evalResult.state === 'changing' ||
                evalResult.action === 'auto-pick' ||
                evalResult.sceneDelta >= currentSens ||
                stationaryDelta >= 0.16 ||
                darkInkZoneDelta >= 0.11;

              if (sceneChanged) {
                currentParsedQuestionRef.current = null;
                autoOptimizerRef.current.onNewPageDetected(nowMs, zoomLevelRef.current);
                setLiveOcrConfidence((prev) => (prev === 0 ? prev : 0));
              }

              const unstable =
                evalResult.motionDelta > 0.12 ||
                evalResult.reason === 'scene-changing' ||
                evalResult.reason === 'stabilizing';
              if (lastReportedUnstableRef.current !== unstable) {
                lastReportedUnstableRef.current = unstable;
                setIsMotionUnstable(unstable);
              }

              const hasCleanQuestionInView = Boolean(
                currentParsedQuestionRef.current?.isValidPracticeQuestion &&
                  (currentParsedQuestionRef.current?.confidence ?? 0) >= 0.70
              );
              const blurry = Boolean(
                (signature.isBlurry || quality.issues.includes('blur')) && !hasCleanQuestionInView
              );
              if (lastReportedBlurryRef.current !== blurry) {
                lastReportedBlurryRef.current = blurry;
                setIsBlurry(blurry);
              }

              const roundedDelta = Number(evalResult.sceneDelta.toFixed(3));
              if (
                lastReportedDetectorStateRef.current !== evalResult.state ||
                lastReportedSceneDeltaRef.current !== roundedDelta
              ) {
                lastReportedDetectorStateRef.current = evalResult.state;
                lastReportedSceneDeltaRef.current = roundedDelta;
                updateDiag({
                  detectorState: evalResult.state,
                  lastSceneDelta: roundedDelta,
                });
              }

              const optAction = autoOptimizerRef.current.evaluateTick({
                nowMs,
                quality,
                currentZoom: zoomLevelRef.current,
                minAutoZoom: DEFAULT_CAMERA_ZOOM,
                maxAutoZoom: MAX_CAMERA_ZOOM,
                isBlankFrame: evalResult.action === 'skip-blank',
                isMotionUnstable: unstable,
                isAnalyzing: isAnalyzingRef.current,
                focusLockedByUser: focusLockedRef.current,
              });

              if (optAction.type === 'focus') {
                void triggerAutoTextFocus(optAction.focusPoint);
              }

              if (evalResult.action === 'skip-blank') {
                setLiveOcrConfidence(0);
                const isDark = signature.mean < 40;
                const isGlare = signature.mean > 250;
                const title = isDark
                  ? 'Camera Covered or Too Dark'
                  : isGlare
                    ? 'Heavy Glare or Blank White Frame'
                    : 'Blank Scan Region';
                const msg = isDark
                  ? 'Your question is not visible because the lens appears covered or dark.'
                  : isGlare
                    ? 'Your question is not visible due to glare or blank white exposure.'
                    : 'Blank area in scan box. Align a question inside the box or move to the next question.';
                setOverlayHint(title);
                onStatusChange('no-question-in-view', msg);
              } else if (shouldAutoTriggerScan({ evalAction: evalResult.action })) {
                const tickGuard = canRunAutoPickAttempt({
                  triggerSource: 'auto-pick',
                  nowMs,
                  apiBackoffUntilMs: apiBackoffUntilRef.current,
                  lastAttemptAtMs: lastAiAttemptAtRef.current,
                  cooldownMs: settingsRef.current.cooldownMs,
                  recentAutoTimestamps: autoAttemptTimestampsRef.current,
                  maxAutoPerMinute: 15,
                });
                autoAttemptTimestampsRef.current = tickGuard.prunedTimestamps;
                if (tickGuard.allowed) {
                  const verifySilently =
                    evalResult.reason !== 'initial-frame-ready' &&
                    evalResult.sceneDelta < currentSens * 1.2 &&
                    Boolean(lastAnsweredQuestionRef.current);
                  await runLiveFrameCapturePipeline(video, 'auto-pick', signature, {
                    silentUntilConfirmed: verifySilently,
                  });
                } else {
                  // Wait briefly for cooldown without discarding this pending stationary question.
                  detectorRef.current.reset();
                }
              } else if (
                settingsRef.current.analysisMode !== 'vision-fallback' &&
                shouldProbeStationaryChange({
                  detectorState: evalResult.state,
                  isAnalyzing: isAnalyzingRef.current,
                  isCaptureBusy: isCaptureBusyRef.current,
                  isBlank: signature.isBlank,
                  isBlurry: blurry,
                  sceneDelta: evalResult.sceneDelta,
                  stationaryDelta,
                  nowMs,
                  lastProbeAtMs: lastStationaryProbeAtRef.current,
                  lastSolvedAtMs: lastSolvedAtMsRef.current,
                }) &&
                !ocrPipelineRef.current?.busy
              ) {
                lastStationaryProbeAtRef.current = nowMs;
                try {
                  const probeOcr = await getOcrPipeline().recognizeVideoFrame(video, {
                    maxDimension: 1280,
                    minConfidence: settingsRef.current.minOcrConfidence,
                    scanRegion: settingsRef.current.scanRegion,
                    objectFit: 'contain',
                    digitalZoom: digitalZoomScaleRef.current,
                  });
                  if (!cancelled && mountedRef.current && probeOcr?.parsed) {
                    const p = probeOcr.parsed;
                    const rawNew = probeOcr.rawText?.trim() ?? '';
                    const baselineRaw =
                      lastBaselineRawOcrProbeRef.current ||
                      lastAnsweredRawOcrRef.current ||
                      lastAnsweredQuestionRef.current;

                    const matchesSameBaseline =
                      Boolean(rawNew && baselineRaw) &&
                      isSimilarPartialOcrText(rawNew, baselineRaw, 0.65);

                    const qNumNew = extractExplicitQuestionNumber(rawNew);
                    const qNumPrev = extractExplicitQuestionNumber(baselineRaw);
                    const qNumChanged =
                      qNumNew !== null && qNumPrev !== null && qNumNew !== qNumPrev;

                    const hasSubstantialNewText =
                      rawNew.length >= 18 && rawNew.split(/\s+/).length >= 4;

                    const isDistinctFromAnswered =
                      !matchesSameBaseline &&
                      (qNumChanged ||
                        (p.isValidPracticeQuestion &&
                          Boolean(p.fingerprint) &&
                          p.fingerprint !== lastAnsweredFingerprintRef.current &&
                          p.fingerprint !== lastAttemptedOcrFingerprintRef.current &&
                          areDistinctPracticeQuestions(
                            {
                              fingerprint: lastAnsweredFingerprintRef.current,
                              question: lastAnsweredQuestionRef.current,
                              options: lastAnsweredOptionsRef.current,
                            },
                            {
                              fingerprint: p.fingerprint,
                              question: p.question,
                              options: p.options,
                            }
                          )) ||
                        (!p.isValidPracticeQuestion &&
                          hasSubstantialNewText &&
                          stationaryDelta >= 0.08 &&
                          !isSimilarPartialOcrText(
                            rawNew,
                            [lastAnsweredQuestionRef.current, ...lastAnsweredOptionsRef.current].join(' '),
                            0.55
                          )));

                    if (isDistinctFromAnswered) {
                      const probeGuard = canRunAutoPickAttempt({
                        triggerSource: 'auto-pick',
                        nowMs: Date.now(),
                        apiBackoffUntilMs: apiBackoffUntilRef.current,
                        lastAttemptAtMs: lastAiAttemptAtRef.current,
                        cooldownMs: settingsRef.current.cooldownMs,
                        recentAutoTimestamps: autoAttemptTimestampsRef.current,
                        maxAutoPerMinute: 15,
                      });
                      autoAttemptTimestampsRef.current = probeGuard.prunedTimestamps;
                      if (probeGuard.allowed) {
                        autoPickHoldUntilRef.current = 0;
                        lastUnreadableAtRef.current = 0;
                        failedRetryRef.current = { key: '', count: 0 };
                        currentParsedQuestionRef.current = p;
                        detectorRef.current.reset();
                        await runLiveFrameCapturePipeline(video, 'auto-pick', signature, {
                          silentUntilConfirmed: true,
                          preParsedOcr: p,
                          preOcrDurationMs: probeOcr.ocrDurationMs,
                        });
                      } else {
                        detectorRef.current.reset();
                      }
                    } else if (rawNew) {
                      lastBaselineRawOcrProbeRef.current = rawNew;
                    }
                  }
                } catch {
                  // Ignore silent background probe errors; normal motion detection continues
                }
              }
            }
          }
        }
      } catch (err: unknown) {
        devWarn('auto-scan-tick-error', {
          message: err instanceof Error ? err.message : 'Unexpected scanner tick error',
        });
      } finally {
        if (!cancelled && mountedRef.current) {
          const detState = detectorRef.current.currentState;
          const delayMs =
            detState === 'changing' || detState === 'waiting-initial'
              ? 95
              : Math.max(110, Math.min(800, settingsRef.current.samplingIntervalMs));
          timerId = setTimeout(() => {
            void tick();
          }, delayMs);
        }
      }
    };

    timerId = setTimeout(() => {
      void tick();
    }, 100);

    return () => {
      cancelled = true;
      if (timerId !== null) clearTimeout(timerId);
    };
  }, [
    cameraState,
    emitVisibilityAlert,
    isOffline,
    onStatusChange,
    runLiveFrameCapturePipeline,
    triggerAutoTextFocus,
    updateDiag,
  ]);

  const handleStopOrStartCamera = () => {
    // Continuous non-stop operation: camera cannot be paused or stopped
    void startCameraStream({ forceRestart: true });
  };

  const handleDoubleTapFocus = useCallback(
    async (x: number, y: number, rect: DOMRect) => {
      if (!isLive) return;

      const opSeq = ++focusOpSeqRef.current;
      clearFocusTimers();

      const track = streamRef.current?.getVideoTracks()[0];
      const video = videoRef.current;
      const caps = detectCameraFocusCapabilities(track);
      setFocusCapabilities(caps);

      const camPoint = mapViewportPointToCameraPoint({
        x,
        y,
        viewportWidth: rect.width,
        viewportHeight: rect.height,
        videoWidth: video?.videoWidth ?? 0,
        videoHeight: video?.videoHeight ?? 0,
        objectFit: 'contain',
        digitalZoom: digitalZoomScaleRef.current,
      });

      let targetEv: number | null = null;
      if (caps.exposureCompensationRange && video) {
        const expStats = sampleLocalRegionExposure(video, camPoint.x, camPoint.y);
        if (expStats) {
          const currentSettings = (track?.getSettings?.() ?? {}) as {
            exposureCompensation?: number;
          };
          targetEv = computeSafeExposureCompensation({
            meanLuminance: expStats.meanLuminance,
            highlightRatio: expStats.highlightRatio,
            minEv: caps.exposureCompensationRange.min,
            maxEv: caps.exposureCompensationRange.max,
            step: caps.exposureCompensationRange.step,
            currentEv: currentSettings.exposureCompensation,
          });
        }
      }

      const canTargetOrLock = caps.supportsPointFocus || caps.supportsFocusLock;
      if (!track || !canTargetOrLock) {
        if (track && caps.supportsExposureAdjustment && targetEv !== null) {
          await triggerPointAutofocus({
            track,
            capabilities: caps,
            point: camPoint,
            targetEv,
          });
        }
        if (!mountedRef.current || focusOpSeqRef.current !== opSeq) return;
        setFocusState({ x, y, phase: 'unsupported', key: opSeq });
        showTransientFocusNotice(
          'Automatic focus active — tap-to-focus & focus lock not supported on this device',
          2800
        );
        focusFadeTimerRef.current = setTimeout(() => {
          focusFadeTimerRef.current = null;
          if (mountedRef.current && focusOpSeqRef.current === opSeq) {
            setFocusState(null);
          }
        }, 1600);
        return;
      }

      setFocusNotice(null);
      setFocusState({ x, y, phase: 'focusing', key: opSeq });

      const pointResult = await triggerPointAutofocus({
        track,
        capabilities: caps,
        point: camPoint,
        targetEv,
      });

      if (!mountedRef.current || focusOpSeqRef.current !== opSeq) return;

      // Allow autofocus lens sweep to converge at the selected point before locking
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 550);
      });

      if (!mountedRef.current || focusOpSeqRef.current !== opSeq) return;

      const lockResult = await lockCameraFocus({ track, capabilities: caps });

      if (!mountedRef.current || focusOpSeqRef.current !== opSeq) return;

      if (lockResult.locked) {
        setFocusState({
          x,
          y,
          phase: 'locked',
          key: opSeq,
          modeLabel: lockResult.modeUsed === 'manual' ? 'AF Locked' : 'Focus Locked',
        });
        return;
      }

      if (pointResult.pointApplied) {
        setFocusState({ x, y, phase: 'auto-settled', key: opSeq });
        showTransientFocusNotice(
          'Focused at area (continuous AF — focus lock unsupported on this device)',
          2600
        );
      } else {
        setFocusState({ x, y, phase: 'unsupported', key: opSeq });
        showTransientFocusNotice(
          'Automatic focus active — manual focus lock unsupported on this device',
          2600
        );
      }

      focusFadeTimerRef.current = setTimeout(() => {
        focusFadeTimerRef.current = null;
        if (mountedRef.current && focusOpSeqRef.current === opSeq) {
          setFocusState(null);
        }
      }, 2200);
    },
    [clearFocusTimers, isLive, showTransientFocusNotice]
  );

  const handleUnlockFocus = useCallback(async () => {
    focusOpSeqRef.current += 1;
    clearFocusTimers();
    setFocusState(null);

    const track = streamRef.current?.getVideoTracks()[0];
    if (track) {
      const caps = detectCameraFocusCapabilities(track);
      await unlockCameraFocus({ track, capabilities: caps });
    }

    if (mountedRef.current) {
      showTransientFocusNotice('Focus unlocked · Continuous autofocus active', 2000);
    }
  }, [clearFocusTimers, showTransientFocusNotice]);

  const handlePreviewPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const container = viewportContainerRef.current;
    if (!container || !isLive) return;
    if (!e.isPrimary || e.button > 0) return;

    const target = e.target as HTMLElement | null;
    if (target?.closest('button, [role="group"], [data-focus-control="true"]')) {
      return;
    }

    const rect = container.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const now = performance.now();
    const prev = lastPreviewTapRef.current;

    if (prev && now - prev.time <= 350 && Math.hypot(x - prev.x, y - prev.y) <= 48) {
      lastPreviewTapRef.current = null;
      void handleDoubleTapFocus(x, y, rect);
    } else {
      lastPreviewTapRef.current = { x, y, time: now };
    }
  };

  const handleManualPickNow = () => {
    const video = videoRef.current;
    if (!video || !isVideoElementReady(video) || isAnalyzingRef.current || isCaptureBusyRef.current) return;

    apiBackoffUntilRef.current = 0;
    autoPickHoldUntilRef.current = 0;
    consecutiveApiFailuresRef.current = 0;
    failedRetryRef.current = { key: '', count: 0 };
    lastAttemptedOcrFingerprintRef.current = '';
    lastAttemptedQuestionRef.current = '';
    lastAttemptedOptionsRef.current = [];
    lastAttemptedRawOcrRef.current = '';
    lastAnsweredRawOcrRef.current = '';
    lastSolvedAtMsRef.current = 0;
    lastAnsweredSignatureRef.current = null;
    lastAttemptedSignatureRef.current = null;
    const sig = sampleVideoSignature(
      video,
      settings.scanRegion,
      'contain',
      digitalZoomScaleRef.current
    );
    if (sig) {
      detectorRef.current.markCaptured(sig);
    }
    void runLiveFrameCapturePipeline(video, 'manual');
  };

  const handleToggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || !torchSupported) return;
    const next = !torchEnabled;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchEnabled(next);
    } catch {
      setTorchSupported(false);
    }
  };

  const handleZoomSliderInput = useCallback(
    (rawValue: number) => {
      autoOptimizerRef.current.onManualZoomChanged();
      if (zoomPresetAnimRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(zoomPresetAnimRafRef.current);
        zoomPresetAnimRafRef.current = null;
      }
      const saved = saveCameraZoom(rawValue);
      setIsScrubbingZoom(true);
      applyZoomImmediate(saved, {
        allowMultiLensSwitch: false,
        resetDetector: false,
      });
    },
    [applyZoomImmediate]
  );

  const handleZoomSliderCommit = useCallback(() => {
    setIsScrubbingZoom(false);
    const saved = saveCameraZoom(zoomLevelRef.current);
    applyZoomImmediate(saved, {
      allowMultiLensSwitch: true,
      resetDetector: true,
    });
  }, [applyZoomImmediate]);

  const handleSwitchCamera = async () => {
    autoOptimizerRef.current.resetAll();
    setLiveImageQuality(0);
    liveImageQualityRef.current = 0;
    setLiveOcrConfidence(0);
    const rememberedZoom = clampCameraZoom(zoomLevelRef.current);
    setZoomLevel(rememberedZoom);
    zoomLevelRef.current = rememberedZoom;
    setDigitalZoomScale(1.0);
    digitalZoomScaleRef.current = 1.0;
    hardwareZoomFailedRef.current = false;
    setZoomNotice(null);

    if (videoDevices.length > 1 && streamRef.current) {
      const currentTrack = streamRef.current.getVideoTracks()[0];
      const currentId = currentTrack?.getSettings().deviceId;
      const idx = videoDevices.findIndex((d) => d.deviceId === currentId);
      const next = videoDevices[(idx + 1) % videoDevices.length];
      if (next) {
        setSelectedDeviceId(next.deviceId);
        await startCameraStream({ deviceId: next.deviceId });
        return;
      }
    }

    const nextFacing = facingMode === 'environment' ? 'user' : 'environment';
    setFacingMode(nextFacing);
    setSelectedDeviceId(null);
    await startCameraStream({ deviceId: null, facing: nextFacing });
  };

  const handleFallbackUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    apiBackoffUntilRef.current = 0;
    autoPickHoldUntilRef.current = 0;
    consecutiveApiFailuresRef.current = 0;
    lastAttemptedOcrFingerprintRef.current = '';
    lastAttemptedQuestionRef.current = '';
    lastAttemptedOptionsRef.current = [];
    lastAttemptedRawOcrRef.current = '';
    lastAnsweredRawOcrRef.current = '';
    lastSolvedAtMsRef.current = 0;
    lastAnsweredSignatureRef.current = null;
    lastAttemptedSignatureRef.current = null;
    analyzeAbortRef.current?.abort();
    activeRequestSeqRef.current += 1;
    isAnalyzingRef.current = false;
    setIsAnalyzing(false);

    onStatusChange('capturing-frame', 'Preparing uploaded practice image...');
    try {
      const uploadVisionMaxDim = Math.min(Math.max(settings.imageMaxDimension, 1280), 1280);
      let visionCapture = await captureImageBlobForVision(file, uploadVisionMaxDim);
      if (!mountedRef.current) return;
      let parsed: ParsedMcqQuestion | null = null;
      let ocrDurationMs: number | undefined;

      // Hybrid Privacy-First OCR: run OCR strictly on the ALREADY-CLEANED tight crop
      // when repeating watermarks were erased locally; only skip if cleanup failed.
      const skipUploadOcrForWatermark =
        settings.analysisMode !== 'text-only' &&
        visionCapture.hasWatermark &&
        !visionCapture.watermarkRemoved;

      if (settings.analysisMode !== 'vision-fallback' && !skipUploadOcrForWatermark) {
        try {
          onStatusChange(
            'ocr-scanning',
            visionCapture.watermarkRemoved
              ? 'Reading cleaned question text locally...'
              : 'Running local OCR on uploaded image...'
          );
          const ocrRes = visionCapture.watermarkRemoved
            ? await getOcrPipeline().recognizeCleanedDataUrl(
                visionCapture.dataUrl,
                settings.minOcrConfidence
              )
            : await getOcrPipeline().recognizeImageBlob(file, {
                maxDimension: settings.imageMaxDimension,
                minConfidence: settings.minOcrConfidence,
              });
          if (!mountedRef.current) return;
          parsed = ocrRes.parsed;
          ocrDurationMs = ocrRes.ocrDurationMs;
        } catch {
          // Vision fallback handles image cleanly if OCR fails
        }
      }

      if (!visionCapture.watermarkRemoved && parsed?.questionFocusBox) {
        visionCapture = await cropVisionCaptureByFocusBox(
          visionCapture,
          parsed.questionFocusBox,
          Math.max(1024, uploadVisionMaxDim)
        );
        if (!mountedRef.current) return;
      }

      await processRecognizedQuestion({
        parsed,
        visionCapture,
        triggerSource: 'upload',
        ocrDurationMs,
      });
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : 'Failed to process selected image.';
      onStatusChange('error', msg);
      onAnalysisError(msg);
    }
  };

  return (
    <div className="w-full border-b border-[#E5E7EB] bg-white overflow-hidden flex flex-col">
      {/* Camera Status Header */}
      <div className="flex items-center justify-between gap-3 px-3 sm:px-5 py-2 bg-white border-b border-[#E5E7EB]">
        <div className="flex items-center gap-2 text-xs font-medium text-[#171717] min-w-0">
          {isLive ? (
            <Camera className="w-4 h-4 text-[#16A34A] shrink-0" aria-hidden="true" />
          ) : (
            <CameraOff className="w-4 h-4 text-[#737373] shrink-0" aria-hidden="true" />
          )}
          <span className="truncate">
            {isOffline
              ? 'Offline · Local OCR Only'
              : cameraState === 'active'
                ? 'Auto-Scan Active'
                : cameraState === 'starting'
                  ? 'Camera Starting'
                  : cameraState === 'stopped'
                    ? 'Camera Stopped'
                    : 'Camera Inactive'}
          </span>
          {zoomNotice && isLive && (
            <span className="hidden sm:inline text-[11px] text-[#52525B] truncate">
              · {zoomNotice}
            </span>
          )}
          {focusState?.phase === 'locked' && isLive ? (
            <span className="hidden sm:inline text-[11px] text-amber-600 font-semibold truncate">
              · {focusState.modeLabel ?? 'AF Locked'}
            </span>
          ) : supportsTapFocus && isLive ? (
            <span className="hidden sm:inline text-[11px] text-[#6D5DFB] truncate">
              · Double-tap preview to focus{focusCapabilities.supportsFocusLock ? ' & lock' : ''}
            </span>
          ) : null}
        </div>

        <button
          type="button"
          onClick={() => {
            analyzeAbortRef.current?.abort();
            stopTracks();
            onExit();
          }}
          className="min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-medium text-[#52525B] hover:text-[#171717] hover:bg-[#F7F8FA] transition-colors whitespace-nowrap shrink-0"
        >
          Stop &amp; Exit
        </button>
      </div>

      {/* Full-Width Camera Preview (.continuous-scanner-video) */}
      <div
        ref={viewportContainerRef}
        data-testid="camera-preview-viewport"
        onPointerUp={handlePreviewPointerUp}
        className="continuous-scanner-video relative w-full h-[56dvh] sm:h-[68dvh] lg:h-[78dvh] min-h-[280px] sm:min-h-[420px] max-h-[820px] bg-[#0B0F17] flex items-center justify-center overflow-hidden cursor-crosshair touch-manipulation select-none"
      >
        {/* Compact Solving-Status / Answer HUD + Small Toggle */}
        {(() => {
          const effectivePipelineStatus: ScannerPipelineStatus = isAnalyzing
            ? pipelineStatus === 'ocr-scanning'
              ? 'ocr-scanning'
              : 'processing-question'
            : pipelineStatus;
          const liveHud = buildScannerLiveStatusState({
            pipelineStatus: effectivePipelineStatus,
            latestResult,
            isOffline,
            visible: showPreviewStatus,
          });
          const isSolvingNow = liveHud.phase === 'reading' || liveHud.phase === 'solving';
          const isUncertainResult = Boolean(liveHud.isUncertain);

          return (
            <div
              data-focus-control="true"
              data-testid="preview-status-hud"
              onPointerDown={(e) => e.stopPropagation()}
              onPointerUp={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              className="absolute top-2.5 left-2.5 z-20 flex items-center gap-1.5 max-w-[calc(100%-20px)]"
            >
              <button
                type="button"
                data-focus-control="true"
                data-testid="preview-status-toggle"
                onPointerUp={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  togglePreviewStatus();
                }}
                aria-pressed={showPreviewStatus}
                aria-label={showPreviewStatus ? 'Hide solving status on camera preview' : 'Show solving status on camera preview'}
                title={showPreviewStatus ? 'Hide status' : 'Show status'}
                className="h-6 px-2 rounded-md bg-black/75 hover:bg-black/90 border border-white/25 text-white text-[10px] font-semibold inline-flex items-center gap-1 backdrop-blur-sm shadow-sm transition-colors shrink-0 cursor-pointer"
              >
                {showPreviewStatus ? (
                  <Eye className="w-3 h-3 text-[#4ADE80]" aria-hidden="true" />
                ) : (
                  <EyeOff className="w-3 h-3 text-white/70" aria-hidden="true" />
                )}
                <span>{showPreviewStatus ? 'On' : 'Status'}</span>
              </button>

              {showPreviewStatus && (
                <div
                  data-testid="preview-status-badge"
                  aria-live="polite"
                  className="h-6 px-2.5 rounded-md bg-black/75 backdrop-blur-sm border border-white/20 text-[11px] font-medium text-white inline-flex items-center gap-1.5 shadow-sm min-w-0 max-w-[215px] sm:max-w-[340px]"
                >
                  {isSolvingNow ? (
                    <>
                      <Loader2 className="w-3 h-3 animate-spin text-[#FACC15] shrink-0" aria-hidden="true" />
                      <span className="truncate text-[#FEF08A] font-semibold">
                        {liveHud.detail}
                      </span>
                    </>
                  ) : liveHud.phase === 'answered' && liveHud.conciseAnswer ? (
                    <>
                      <span
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                          isUncertainResult ? 'bg-amber-400' : 'bg-[#4ADE80]'
                        }`}
                        aria-hidden="true"
                      />
                      <span className="truncate">
                        {isUncertainResult ? 'Possible: ' : 'Ans: '}
                        <span className="font-semibold text-white">{liveHud.conciseAnswer}</span>
                      </span>
                    </>
                  ) : liveHud.phase === 'offline' ? (
                    <>
                      <span className="w-1.5 h-1.5 rounded-full bg-rose-400 shrink-0" aria-hidden="true" />
                      <span className="truncate text-white/85">{liveHud.detail}</span>
                    </>
                  ) : (
                    <>
                      <span className="w-1.5 h-1.5 rounded-full bg-[#4ADE80] shrink-0" aria-hidden="true" />
                      <span className="truncate text-white/90">{liveHud.detail}</span>
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })()}
        <video
          ref={videoRef}
          playsInline
          muted
          autoPlay
          onResize={(e) => {
            const v = e.currentTarget;
            if (v.videoWidth > 16 && v.videoHeight > 16) {
              setVideoDimensions({ w: v.videoWidth, h: v.videoHeight });
              updateDiag({ videoResolution: `${v.videoWidth}x${v.videoHeight}` });
            }
          }}
          style={{
            transform:
              digitalZoomScale > 1.001
                ? `scale(${digitalZoomScale.toFixed(4)})`
                : undefined,
            transformOrigin: 'center center',
          }}
          aria-label="Continuous practice scanner live camera preview"
          className={`w-full h-full object-contain bg-[#0B0F17] ${
            digitalZoomScale > 1.001 ? 'will-change-transform' : ''
          } transition-transform ${
            isScrubbingZoom ? 'duration-0' : 'duration-200 ease-out'
          } ${isLive ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
        />

        {/* iPhone-Style Double-Tap Focus Square & Focus Lock Indicator */}
        {focusState && isLive && (() => {
          const vw = viewportContainerRef.current?.clientWidth || 360;
          const vh = viewportContainerRef.current?.clientHeight || 540;
          const clampedX = Math.max(44, Math.min(vw - 44, focusState.x));
          const clampedY = Math.max(44, Math.min(vh - 76, focusState.y));
          const isYellow = focusState.phase === 'focusing' || focusState.phase === 'locked';

          return (
            <div
              key={focusState.key}
              style={{ left: clampedX, top: clampedY }}
              className="absolute -translate-x-1/2 -translate-y-1/2 z-30 flex flex-col items-center gap-1.5 pointer-events-none"
            >
              {/* Focus Square */}
              <div
                aria-hidden="true"
                className={`relative w-16 h-16 border-[1.75px] transition-colors duration-200 ${
                  focusState.phase === 'focusing'
                    ? 'border-[#FACC15] animate-focus-acquire shadow-[0_0_0_1px_rgba(0,0,0,0.35)]'
                    : focusState.phase === 'locked'
                      ? 'border-[#FACC15] shadow-[0_0_14px_rgba(250,204,21,0.45)]'
                      : focusState.phase === 'auto-settled'
                        ? 'border-white/90 shadow-[0_0_10px_rgba(0,0,0,0.4)]'
                        : 'border-white/75 border-dashed opacity-85'
                }`}
              >
                {/* Reticle Midpoint Ticks */}
                <span className={`absolute top-0 left-1/2 -translate-x-1/2 w-[1.5px] h-1.5 ${isYellow ? 'bg-[#FACC15]' : 'bg-white/90'}`} />
                <span className={`absolute bottom-0 left-1/2 -translate-x-1/2 w-[1.5px] h-1.5 ${isYellow ? 'bg-[#FACC15]' : 'bg-white/90'}`} />
                <span className={`absolute left-0 top-1/2 -translate-y-1/2 h-[1.5px] w-1.5 ${isYellow ? 'bg-[#FACC15]' : 'bg-white/90'}`} />
                <span className={`absolute right-0 top-1/2 -translate-y-1/2 h-[1.5px] w-1.5 ${isYellow ? 'bg-[#FACC15]' : 'bg-white/90'}`} />
              </div>

              {/* Status / Lock Badge */}
              {focusState.phase === 'focusing' && (
                <span className="px-2 py-0.5 rounded bg-black/75 text-[#FACC15] text-[10px] font-semibold tracking-wide uppercase shadow">
                  Focusing...
                </span>
              )}

              {focusState.phase === 'locked' && (
                <div className="pointer-events-auto flex items-center gap-1">
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#FACC15] text-[#111827] text-[10px] font-bold tracking-wide uppercase shadow">
                    <Lock className="w-2.5 h-2.5" aria-hidden="true" />
                    <span>{focusState.modeLabel ?? 'AF Locked'}</span>
                  </span>
                  <button
                    type="button"
                    data-focus-control="true"
                    onPointerUp={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleUnlockFocus();
                    }}
                    aria-label="Unlock camera focus"
                    className="min-h-[28px] inline-flex items-center gap-1 px-2 py-0.5 rounded bg-black/80 hover:bg-black text-white text-[10px] font-medium border border-white/25 shadow transition-colors"
                  >
                    <Unlock className="w-2.5 h-2.5" aria-hidden="true" />
                    <span>Unlock</span>
                  </button>
                </div>
              )}

              {focusState.phase === 'auto-settled' && (
                <span className="px-2 py-0.5 rounded bg-black/75 text-white text-[10px] font-medium shadow">
                  Focused (Auto)
                </span>
              )}
            </div>
          );
        })()}

        {/* Blur / Out-of-Focus Warning Overlay */}
        {isLive && isBlurry && (
          <div className="absolute top-4 inset-x-4 z-20 flex justify-center pointer-events-none">
            <div className="rounded-xl bg-black/75 backdrop-blur-md px-3.5 py-1.5 border border-amber-400/40 text-white text-xs font-medium flex items-center gap-2 shadow-lg animate-pulse">
              <span className="w-2 h-2 rounded-full bg-[#F59E0B]" aria-hidden="true" />
              <span>
                {supportsTapFocus
                  ? 'Image blurry or out of focus · Double-tap to focus or hold steady'
                  : 'Image blurry or out of focus · Hold steady or adjust camera distance'}
              </span>
            </div>
          </div>
        )}

        {/* Motion / Stability Warning Overlay */}
        {isLive && isMotionUnstable && !isBlurry && (
          <div className="absolute top-4 inset-x-4 z-20 flex justify-center pointer-events-none">
            <div className="rounded-xl bg-black/75 backdrop-blur-md px-3.5 py-1.5 border border-white/20 text-white text-xs font-medium flex items-center gap-2 shadow-lg animate-pulse">
              <span className="w-2 h-2 rounded-full bg-[#EAB308]" aria-hidden="true" />
              <span>Camera moving · Hold steady over question</span>
            </div>
          </div>
        )}

        {/* Transient Focus Feedback Notification */}
        {focusNotice && (
          <div className="absolute top-14 inset-x-4 z-20 flex justify-center pointer-events-none">
            <div className="rounded-xl bg-black/80 backdrop-blur-md px-3 py-1.5 border border-white/20 text-white text-xs font-medium shadow-md text-center">
              {focusNotice}
            </div>
          </div>
        )}

        {/* Compact Status Panel (Only OCR Confidence % and Image Quality %) */}
        {isLive && (
          <div
            aria-label="Live image quality and OCR confidence"
            className="pointer-events-none absolute bottom-2.5 right-2.5 z-20 inline-flex items-center gap-2 rounded-lg bg-black/65 backdrop-blur-sm border border-white/15 px-2.5 py-1 text-[11px] text-white shadow-sm"
          >
            <span className="inline-flex items-center gap-1 font-mono-tabular">
              <span className="text-white/75">Image Quality</span>
              <span
                className={`font-semibold ${
                  liveImageQuality >= 70
                    ? 'text-[#4ADE80]'
                    : liveImageQuality >= 45
                      ? 'text-[#FACC15]'
                      : 'text-[#F87171]'
                }`}
              >
                {liveImageQuality}%
              </span>
            </span>
            <span className="w-px h-3 bg-white/20" aria-hidden="true" />
            <span className="inline-flex items-center gap-1 font-mono-tabular">
              <span className="text-white/75">OCR Confidence</span>
              <span
                className={`font-semibold ${
                  liveOcrConfidence >= 75
                    ? 'text-[#4ADE80]'
                    : liveOcrConfidence >= 50
                      ? 'text-[#FACC15]'
                      : 'text-[#F87171]'
                }`}
              >
                {liveOcrConfidence}%
              </span>
            </span>
          </div>
        )}

        {/* Camera Permission / Unavailable / Stopped Fallback */}
        {!isLive && (
          <div
            data-testid="camera-fallback-panel"
            data-camera-state={cameraState}
            data-permission-state={permissionState}
            className="absolute inset-0 z-10 flex items-center justify-center p-4 bg-[#F7F8FA]"
          >
            <div className="w-full max-w-md rounded-xl border border-[#E5E7EB] bg-white p-4 sm:p-5 text-center space-y-3 shadow-xs">
              <div className="mx-auto w-10 h-10 rounded-xl bg-[#F7F8FA] border border-[#E5E7EB] flex items-center justify-center text-[#171717]">
                {cameraState === 'starting' ? (
                  <RefreshCw className="w-5 h-5 animate-spin text-[#6D5DFB]" aria-hidden="true" />
                ) : (
                  <CameraOff className="w-5 h-5" aria-hidden="true" />
                )}
              </div>

              {(() => {
                const startCopy = resolveCameraStartingCopy(
                  permissionState,
                  permissionGrantedSessionRef.current
                );
                return (
                  <div className="space-y-1.5">
                    <h2 className="text-sm font-semibold text-[#171717]">
                      {cameraState === 'starting'
                        ? startCopy.title
                        : cameraState === 'permission-denied'
                          ? 'Camera Permission Required'
                          : cameraState === 'stopped'
                            ? 'Camera Stopped'
                            : cameraState === 'interrupted'
                              ? 'Camera Paused'
                              : cameraState === 'in-use'
                                ? 'Camera In Use'
                                : 'Camera Unavailable'}
                    </h2>
                    <p className="text-xs text-[#52525B] leading-relaxed">
                      {cameraState === 'starting' ? startCopy.subtitle : cameraError}
                    </p>
                    {cameraState !== 'starting' && cameraSettingsSteps.length > 0 && (
                      <ol className="text-left text-[11px] text-[#52525B] bg-[#F7F8FA] border border-[#E5E7EB] rounded-lg px-3 py-2 space-y-1 list-decimal list-inside">
                        {cameraSettingsSteps.map((step, idx) => (
                          <li key={idx} className="leading-snug">
                            {step}
                          </li>
                        ))}
                      </ol>
                    )}
                  </div>
                );
              })()}

              <div className="flex flex-col sm:flex-row gap-2">
                {cameraState !== 'starting' && cameraState !== 'unsupported' && (
                  <button
                    type="button"
                    onClick={() => void startCameraStream({ forceRestart: true })}
                    className="flex-1 min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] text-white text-xs font-medium transition-colors whitespace-nowrap"
                  >
                    <Camera className="w-4 h-4" aria-hidden="true" />
                    {cameraState === 'stopped'
                      ? 'Start Camera'
                      : cameraState === 'interrupted'
                        ? 'Resume Camera'
                        : 'Retry Camera'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex-1 min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-[#171717] text-xs font-medium transition-colors whitespace-nowrap"
                >
                  <Upload className="w-4 h-4" aria-hidden="true" />
                  Scan Image File
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Smooth 0.5x–3.0x Camera Zoom Lens Panel (Placed Below Camera Preview) */}
      <div className="bg-[#F7F8FA] border-t border-[#E5E7EB] px-3 sm:px-4 py-2 flex flex-col gap-1.5">
        {zoomNotice && isLive && (
          <p className="sm:hidden text-[11px] font-medium text-[#52525B] text-center truncate">
            {zoomNotice}
          </p>
        )}

        <div className="w-full max-w-2xl mx-auto flex flex-col gap-1.5">
          {/* Selectable Zoom Presets */}
          <div
            role="group"
            aria-label="Camera zoom presets"
            className="flex items-center justify-start sm:justify-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {CAMERA_ZOOM_PRESETS.map((preset) => {
              const active = Math.abs(zoomLevel - preset) < 0.025;
              const label = formatZoomLabel(preset);
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => handleSelectZoomPreset(preset)}
                  disabled={isSwitchingZoom}
                  aria-pressed={active}
                  aria-label={`Set camera zoom to ${label}`}
                  className={`min-h-[34px] px-2.5 rounded-full text-[11px] font-semibold font-mono-tabular transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6D5DFB] ${
                    active
                      ? 'bg-[#6D5DFB] text-white shadow-sm'
                      : 'bg-white border border-[#E5E7EB] text-[#171717] hover:bg-[#EFEFFD] hover:border-[#6D5DFB]/40'
                  } disabled:opacity-60`}
                >
                  {label}
                </button>
              );
            })}
          </div>

          {/* Precision Slider + Active Zoom Level Readout */}
          <div className="flex items-center gap-2.5 px-0.5">
            <span
              aria-live="polite"
              className="inline-flex items-center px-2 py-0.5 rounded-md bg-[#171717] text-white text-[11px] font-bold font-mono-tabular shrink-0"
            >
              {formatZoomLabel(zoomLevel)}
            </span>

            <span className="text-[10px] text-[#52525B] font-mono-tabular shrink-0 hidden sm:inline">
              0.5×
            </span>

            <input
              type="range"
              min={MIN_CAMERA_ZOOM}
              max={MAX_CAMERA_ZOOM}
              step={0.05}
              value={zoomLevel}
              disabled={isSwitchingZoom}
              onChange={(e) => handleZoomSliderInput(Number(e.target.value))}
              onPointerUp={handleZoomSliderCommit}
              onTouchEnd={handleZoomSliderCommit}
              onKeyUp={handleZoomSliderCommit}
              aria-label="Fine-tune camera zoom from 0.5x to 3.0x"
              aria-valuetext={formatZoomLabel(zoomLevel)}
              className="w-full h-7 accent-[#6D5DFB] cursor-pointer touch-pan-x"
            />

            <span className="text-[10px] text-[#52525B] font-mono-tabular shrink-0 hidden sm:inline">
              3.0×
            </span>

            {isLive && (
              <span className="text-[10px] text-[#52525B] font-medium shrink-0 hidden sm:inline">
                {zoomSourceKind === 'hybrid'
                  ? 'Hybrid'
                  : zoomSourceKind === 'digital'
                    ? 'Digital'
                    : zoomSourceKind === 'multi-lens'
                      ? 'Ultra-Wide'
                      : 'Native'}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Hidden Fallback File Input */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        onChange={(e) => void handleFallbackUpload(e)}
        className="sr-only"
        aria-label="Scan practice image file"
      />

      {/* Primary Camera Controls (Zero Overlap with Video Preview, >=44px Mobile Hitboxes) */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 sm:px-4 py-2.5 bg-white border-t border-[#E5E7EB]">
        <div className="flex items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={handleStopOrStartCamera}
            disabled={cameraState === 'starting'}
            className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border border-[#16A34A]/30 bg-[#16A34A]/10 text-[#16A34A] text-xs sm:text-sm font-semibold transition-colors whitespace-nowrap shrink-0"
            title="Camera runs continuously non-stop"
          >
            <Camera className="w-4 h-4" aria-hidden="true" />
            <span>Continuous Active</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={handleManualPickNow}
            disabled={!isLive || isAnalyzing}
            aria-label="Scan current frame immediately"
            title="Scan current frame immediately"
            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] disabled:opacity-45 text-[#171717] text-xs font-medium transition-colors whitespace-nowrap shrink-0"
          >
            <ScanLine className="w-4 h-4" aria-hidden="true" />
            <span className="hidden sm:inline">Scan Frame</span>
          </button>

          {torchSupported && (
            <button
              type="button"
              onClick={() => void handleToggleTorch()}
              disabled={!isLive}
              aria-label={torchEnabled ? 'Turn off flashlight' : 'Turn on flashlight'}
              aria-pressed={torchEnabled}
              title={torchEnabled ? 'Turn off flashlight' : 'Turn on flashlight'}
              className={`min-w-[44px] min-h-[44px] inline-flex items-center justify-center px-3 rounded-xl border transition-colors shrink-0 ${
                torchEnabled
                  ? 'border-[#6D5DFB] bg-[#6D5DFB]/10 text-[#6D5DFB]'
                  : 'border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-[#171717]'
              }`}
            >
              <Flashlight className="w-4 h-4" aria-hidden="true" />
            </button>
          )}

          <button
            type="button"
            onClick={() => void handleSwitchCamera()}
            disabled={!isLive}
            aria-label="Switch camera"
            title="Switch camera"
            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center px-3 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] disabled:opacity-45 text-[#171717] text-xs font-medium transition-colors whitespace-nowrap shrink-0"
          >
            <SwitchCamera className="w-4 h-4" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            aria-label="Upload image file"
            title="Upload image file"
            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center px-3 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-[#171717] text-xs font-medium transition-colors whitespace-nowrap shrink-0"
          >
            <Upload className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Large Initial Audio Play Button (Directly below Continuous Active / Torch / Upload bar until clicked once) */}
      {showInitialAudioPlayButton && (
        <div
          data-testid="initial-audio-play-section"
          className="px-3 sm:px-5 py-4 bg-[#F7F8FA] border-t border-[#E5E7EB]"
        >
          <button
            type="button"
            data-testid="initial-audio-play-button"
            onClick={() => onInitialAudioPlayClick?.()}
            className="w-full min-h-[92px] sm:min-h-[108px] px-6 py-4 rounded-2xl bg-[#6D5DFB] hover:bg-[#5B4CE6] active:scale-[0.99] text-white shadow-md transition-all flex items-center justify-center gap-3.5 cursor-pointer focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-[#6D5DFB]/40"
          >
            <span className="w-12 h-12 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
              <Play className="w-6 h-6 fill-white text-white" aria-hidden="true" />
            </span>
            <span className="text-left">
              <span className="block font-display text-lg sm:text-xl font-bold leading-tight tracking-tight">
                Play Audio to Start
              </span>
              <span className="mt-0.5 inline-flex items-center gap-1.5 text-xs sm:text-sm text-white/90 font-medium">
                <Volume2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>Plays short phrase &amp; returns to camera preview</span>
              </span>
            </span>
          </button>
        </div>
      )}
    </div>
  );
}
