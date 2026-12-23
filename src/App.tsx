import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Camera, History, Home, Loader2, Monitor, ScanLine, Settings as SettingsIcon } from 'lucide-react';
import {
  buildCompanionStudyPayload,
  buildCompanionVisibilityAlert,
  formatIncompleteBannerSummary,
  resolveAlignedCorrectOption,
} from './utils/companionAlerts';
import type { OptionDisplayLayout } from './utils/optionLayout';
import type {
  AppView,
  ParsedMcqQuestion,
  PipelineDiagnostics,
  PracticeResultRecord,
  ScannerPipelineStatus,
  ScannerSettings,
  ScanRegion,
  UsageStats,
} from './types/study';
import {
  DEFAULT_SCANNER_SETTINGS,
  DEFAULT_USAGE_STATS,
  studyIndexedDb,
} from './services/storage/indexedDbAdapter';
import {
  analyzePracticeQuestionRequest,
  checkApiHealth,
  PracticeApiError,
} from './services/api/practiceClient';
import { computeContentFingerprint } from './utils/mcqParser';
import { validatePracticeTextSubmission } from './utils/questionValidation';
import {
  buildParsedQuestionFromResult,
  clearQuestionSessionState,
  completeQuestionSession,
  findCompletedQuestion,
  loadQuestionSessionState,
  saveQuestionSessionState,
} from './utils/questionSessionStore';
import {
  classifyAiRoutingTier,
  isMathOrSymbolicComplex,
  trySolveDeterministicFastPath,
} from '../server/practiceVerifier';
import {
  pathForView,
  resolveRouteFromLocation,
  type ResolvedRouteView,
} from './utils/routing';
import { ContinuousScanner } from './components/ContinuousScanner';
import { CompactResultPanel } from './components/CompactResultPanel';
import { McqOptionsGrid } from './components/McqOptionsGrid';
import { VoiceAnswerPanel } from './components/VoiceAnswerPanel';
import { HomeView } from './components/HomeView';
import { DevDiagnosticsPanel } from './components/DevDiagnosticsPanel';
import { SolvingTimer } from './components/SolvingTimer';
import { ToastStack, type ToastMessage } from './components/Toast';
import { CompanionPage } from './components/companion/CompanionPage';
import {
  speakPracticeAnswer,
  voiceAnswerService,
} from './services/audio/voiceAnswerService';
import {
  buildScannerLiveStatusState,
  hasScannerLiveStatusChanged,
  type ScannerLiveStatusState,
} from './utils/scannerLiveStatus';
import {
  clearCompanionSyncQueue,
  enqueueStudyContentToAuthorizedSession,
  flushCompanionSyncQueue,
  subscribeCompanionSyncPendingCount,
  subscribeHostStatusToggleUpdates,
  subscribeLiveStatusChannel,
  subscribeToHostSessionDevices,
  syncLiveScannerStatus,
  syncLiveStatusToggleBidirectional,
  syncStudyContentToAuthorizedSession,
} from './services/supabase/realtimeCompanionService';
import {
  createAuthorizedStudySession,
  getHostActiveStudySession,
  getHostStudySessionRecordById,
  listPairedDevicesForSession,
  loadCachedHostStudySession,
  revokePairedDevice,
  revokeStudySession,
  saveCachedHostStudySession,
  SupabaseSyncError,
} from './services/supabase/studySyncRepository';
import type {
  PairedDeviceRecord,
  ReceivedStudyContent,
  StudySessionRecord,
} from './types/companion';

const HistoryView = lazy(() =>
  import('./components/HistoryView').then((m) => ({ default: m.HistoryView }))
);
const SettingsView = lazy(() =>
  import('./components/SettingsView').then((m) => ({ default: m.SettingsView }))
);

const INITIAL_DIAGNOSTICS: PipelineDiagnostics = {
  cameraState: 'idle',
  videoResolution: 'none',
  detectorState: 'waiting-initial',
  lastSceneDelta: null,
  lastCaptureSizeKb: null,
  lastOcrConfidence: null,
  lastOcrDurationMs: null,
  apiHealthOk: null,
  apiConfigured: null,
  lastApiDurationMs: null,
  lastApiStatus: 'none',
};

export default function App() {
  const [view, setView] = useState<ResolvedRouteView>(() => {
    if (typeof window !== 'undefined') {
      return resolveRouteFromLocation(
        window.location.pathname,
        window.location.search,
        window.location.hash
      ).view;
    }
    return 'home';
  });

  useEffect(() => {
    const syncRouteFromBrowser = () => {
      const matched = resolveRouteFromLocation(
        window.location.pathname,
        window.location.search,
        window.location.hash
      );
      setView(matched.view);
    };
    window.addEventListener('popstate', syncRouteFromBrowser);
    window.addEventListener('hashchange', syncRouteFromBrowser);
    return () => {
      window.removeEventListener('popstate', syncRouteFromBrowser);
      window.removeEventListener('hashchange', syncRouteFromBrowser);
    };
  }, []);

  const changeView = (next: AppView) => {
    setView(next);
    if (typeof window !== 'undefined') {
      const path = pathForView(next);
      if (window.location.pathname !== path || window.location.hash) {
        window.history.pushState({}, '', path);
      }
    }
  };
  const [settings, setSettings] = useState<ScannerSettings>(DEFAULT_SCANNER_SETTINGS);
  const [usageStats, setUsageStats] = useState<UsageStats>(DEFAULT_USAGE_STATS);
  const [history, setHistory] = useState<PracticeResultRecord[]>([]);
  const [selectedHistoryId, setSelectedHistoryId] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  // Live Scanner + Result Panel state (hydrated synchronously across browser refreshes)
  const [initialQuestionSession] = useState(() => loadQuestionSessionState());
  const [pipelineStatus, setPipelineStatus] = useState<ScannerPipelineStatus>(() =>
    initialQuestionSession.activeEntry ? 'locked-waiting-next' : 'idle'
  );
  const [statusDetail, setStatusDetail] = useState<string>(() =>
    initialQuestionSession.activeEntry
      ? 'Completed question restored — move to next question when ready'
      : 'Ready to scan'
  );
  const [parsedQuestion, setParsedQuestion] = useState<ParsedMcqQuestion | null>(() =>
    initialQuestionSession.activeEntry
      ? buildParsedQuestionFromResult(initialQuestionSession.activeEntry.result)
      : null
  );
  const [activeResult, setActiveResult] = useState<PracticeResultRecord | null>(
    () => initialQuestionSession.activeEntry?.result ?? null
  );
  const [resultSource, setResultSource] = useState<'live-ai' | 'cached' | null>(() =>
    initialQuestionSession.activeEntry ? 'cached' : null
  );
  const [historySaveStatus, setHistorySaveStatus] = useState<'saved' | 'error' | null>(() =>
    initialQuestionSession.activeEntry ? 'saved' : null
  );
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [initialAudioGateDone, setInitialAudioGateDone] = useState<boolean>(false);
  const lockedScrollYRef = useRef<number>(0);
  const [diagnostics, setDiagnostics] = useState<PipelineDiagnostics>(INITIAL_DIAGNOSTICS);
  const [lastSubmittedPayload, setLastSubmittedPayload] = useState<{
    question: string;
    options: string[];
    recognizedText: string;
  } | null>(null);

  // Authorized Companion Study Session state (no unattended background relay)
  const [activeStudySession, setActiveStudySession] = useState<StudySessionRecord | null>(() =>
    loadCachedHostStudySession()
  );
  const [hostSessionLoading, setHostSessionLoading] = useState(true);
  const [hostSessionOutcome, setHostSessionOutcome] = useState<'none' | 'revoked' | 'expired'>(
    'none'
  );
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true
  );
  const [hostRealtimeConnected, setHostRealtimeConnected] = useState(false);
  const [hostRealtimeStatus, setHostRealtimeStatus] = useState<
    'connecting' | 'connected' | 'error' | 'closed'
  >('closed');
  const [hostReconnectNonce, setHostReconnectNonce] = useState(0);
  const [pairedDevices, setPairedDevices] = useState<PairedDeviceRecord[]>([]);
  const [companionSessionBusy, setCompanionSessionBusy] = useState(false);
  const [companionSessionError, setCompanionSessionError] = useState<string | null>(null);
  const [companionNeedsAuth, setCompanionNeedsAuth] = useState(false);
  const [liveSessionSyncEnabled, setLiveSessionSyncEnabled] = useState<boolean>(() => {
    try {
      if (typeof localStorage !== 'undefined') {
        const saved = localStorage.getItem('study_foreground_sync_enabled_v1');
        if (saved === 'false') return false;
      }
    } catch {
      // Ignore storage errors
    }
    return true;
  });
  const [pendingSyncCount, setPendingSyncCount] = useState(0);
  const [scannerCancelEpoch, setScannerCancelEpoch] = useState(0);
  const [scannerPreviewStatusVisible, setScannerPreviewStatusVisible] = useState<boolean>(() => {
    try {
      if (typeof localStorage !== 'undefined') {
        return localStorage.getItem('study_preview_status_overlay_v1') !== 'false';
      }
    } catch {
      // Ignore storage errors
    }
    return true;
  });

  const historySeqRef = useRef(0);
  const manualAnalysisEpochRef = useRef(0);
  const manualAnalysisInFlightRef = useRef(false);
  const inFlightManualFingerprintRef = useRef('');
  const manualAbortRef = useRef<AbortController | null>(null);
  const lastSyncedFingerprintRef = useRef<string>(
    initialQuestionSession.activeEntry?.fingerprint ?? ''
  );
  const hostSessionLoadSeqRef = useRef(0);
  const activeStudySessionRef = useRef<StudySessionRecord | null>(activeStudySession);
  activeStudySessionRef.current = activeStudySession;
  const scannerPreviewStatusVisibleRef = useRef<boolean>(scannerPreviewStatusVisible);
  scannerPreviewStatusVisibleRef.current = scannerPreviewStatusVisible;
  const lastPublishedLiveStatusRef = useRef<ScannerLiveStatusState | null>(null);
  const hostReconnectAttemptRef = useRef(0);
  const hostReconnectTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return subscribeCompanionSyncPendingCount(setPendingSyncCount);
  }, []);

  const updateLiveSessionSyncEnabled = useCallback((enabled: boolean) => {
    setLiveSessionSyncEnabled(enabled);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem('study_foreground_sync_enabled_v1', enabled ? 'true' : 'false');
      }
    } catch {
      // Ignore storage errors
    }
  }, []);

  const pushToast = useCallback((tone: ToastMessage['tone'], text: string) => {
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => {
      const filtered = prev.filter((t) => t.text !== text);
      return [...filtered.slice(-2), { id, tone, text }];
    });
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const refreshHealthDiagnostics = useCallback(() => {
    if (!import.meta.env.DEV) return;
    void checkApiHealth().then((health) => {
      setDiagnostics((prev) => ({
        ...prev,
        apiHealthOk: health.ok,
        apiConfigured: health.aiConfigured,
      }));
    });
  }, []);

  // Load IndexedDB settings & history on mount
  useEffect(() => {
    let active = true;
    const loadSeq = ++historySeqRef.current;
    void (async () => {
      try {
        const [loadedSettings, loadedHistory] = await Promise.all([
          studyIndexedDb.getSettings(),
          studyIndexedDb.getHistory(),
        ]);
        if (!active) return;
        setSettings(loadedSettings);
        if (loadSeq === historySeqRef.current) {
          setHistory(loadedHistory);
        }
      } catch (err: unknown) {
        if (!active) return;
        pushToast(
          'error',
          err instanceof Error
            ? err.message
            : 'IndexedDB storage is unavailable in this browser session.'
        );
      }
    })();
    return () => {
      active = false;
    };
  }, [pushToast]);

  // Check backend health once when entering scanner in DEV
  useEffect(() => {
    if (import.meta.env.DEV && view === 'scanner') {
      refreshHealthDiagnostics();
    }
  }, [refreshHealthDiagnostics, view]);

  useEffect(() => {
    if (initialQuestionSession.activeEntry?.result) {
      voiceAnswerService.syncPreviewOnly(initialQuestionSession.activeEntry.result);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (view !== 'scanner') {
      manualAbortRef.current?.abort();
      manualAbortRef.current = null;
      manualAnalysisInFlightRef.current = false;
      voiceAnswerService.stop();
    }
  }, [view]);

  useEffect(() => {
    return () => {
      manualAbortRef.current?.abort();
      manualAbortRef.current = null;
      voiceAnswerService.stop();
    };
  }, []);

  // Keyboard shortcuts for desktop accessibility
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (e.key === 'Escape' && view === 'scanner') {
        e.preventDefault();
        changeView('home');
        return;
      }
      if (isTyping || !e.altKey) return;
      if (e.key === '1') changeView('home');
      else if (e.key === '2') changeView('scanner');
      else if (e.key === '3') changeView('history');
      else if (e.key === '4') changeView('settings');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [view]);

  const handleStartScanning = () => {
    setAnalysisError(null);
    changeView('scanner');
  };

  // Auto-scroll to the large Play Audio button and lock scrolling until clicked
  useEffect(() => {
    if (view !== 'scanner' || initialAudioGateDone || typeof window === 'undefined') {
      return;
    }

    let active = true;
    const html = document.documentElement;
    const body = document.body;
    const prevHtmlOverflow = html.style.overflow;
    const prevBodyOverflow = body.style.overflow;
    const prevHtmlOverscroll = html.style.overscrollBehavior;
    const prevBodyOverscroll = body.style.overscrollBehavior;

    const scrollTargetIntoView = () => {
      if (!active) return;
      const playSection = document.querySelector<HTMLElement>('[data-testid="initial-audio-play-section"]');
      if (playSection) {
        const rect = playSection.getBoundingClientRect();
        const targetY = Math.max(
          0,
          Math.round(window.scrollY + rect.top - Math.max(24, (window.innerHeight - rect.height) * 0.5))
        );
        lockedScrollYRef.current = targetY;
        window.scrollTo({ top: targetY, behavior: 'auto' });
      }
    };

    const rafId = window.requestAnimationFrame(scrollTargetIntoView);
    const settleTimerId = window.setTimeout(scrollTargetIntoView, 80);

    html.style.overflow = 'hidden';
    body.style.overflow = 'hidden';
    html.style.overscrollBehavior = 'none';
    body.style.overscrollBehavior = 'none';

    const preventWheel = (e: WheelEvent) => {
      e.preventDefault();
    };
    const preventTouchMove = (e: TouchEvent) => {
      e.preventDefault();
    };
    const preventScrollKeys = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'PageUp' ||
        e.key === 'PageDown' ||
        e.key === ' ' ||
        e.key === 'Home' ||
        e.key === 'End'
      ) {
        e.preventDefault();
      }
    };
    const keepScrollPinned = () => {
      if (active && Math.abs(window.scrollY - lockedScrollYRef.current) > 2) {
        window.scrollTo(0, lockedScrollYRef.current);
      }
    };

    window.addEventListener('wheel', preventWheel, { passive: false });
    window.addEventListener('touchmove', preventTouchMove, { passive: false });
    window.addEventListener('keydown', preventScrollKeys, { passive: false });
    window.addEventListener('scroll', keepScrollPinned, { passive: true });

    return () => {
      active = false;
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(settleTimerId);
      window.removeEventListener('wheel', preventWheel);
      window.removeEventListener('touchmove', preventTouchMove);
      window.removeEventListener('keydown', preventScrollKeys);
      window.removeEventListener('scroll', keepScrollPinned);
      html.style.overflow = prevHtmlOverflow;
      body.style.overflow = prevBodyOverflow;
      html.style.overscrollBehavior = prevHtmlOverscroll;
      body.style.overscrollBehavior = prevBodyOverscroll;
    };
  }, [view, initialAudioGateDone]);

  const handleInitialAudioPlayClick = useCallback(() => {
    voiceAnswerService.unlockWithShortPhrase('Answer is A');
    setInitialAudioGateDone(true);

    if (typeof window !== 'undefined') {
      document.documentElement.style.overflow = '';
      document.body.style.overflow = '';
      document.documentElement.style.overscrollBehavior = '';
      document.body.style.overscrollBehavior = '';

      window.requestAnimationFrame(() => {
        const preview = document.querySelector<HTMLElement>('[data-testid="camera-preview-viewport"]');
        if (preview) {
          preview.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    }
  }, []);

  const handleScanRegionChange = useCallback((nextRegion: ScanRegion) => {
    setSettings((prev) => {
      const updated = { ...prev, scanRegion: nextRegion };
      void studyIndexedDb.saveSettings(updated).catch(() => undefined);
      return updated;
    });
  }, []);

  const loadActiveStudySession = useCallback(async () => {
    const seq = ++hostSessionLoadSeqRef.current;
    setHostSessionLoading(true);
    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return;
      }
      const cached = loadCachedHostStudySession();
      const activeSession = await getHostActiveStudySession();
      if (seq !== hostSessionLoadSeqRef.current) return;

      if (activeSession) {
        setActiveStudySession(activeSession);
        setHostSessionOutcome('none');
        setCompanionNeedsAuth(false);
        const devices = await listPairedDevicesForSession(activeSession.id).catch(() => null);
        if (seq !== hostSessionLoadSeqRef.current) return;
        if (devices) {
          setPairedDevices(devices);
        }
        return;
      }

      if (cached) {
        const prevRecord = await getHostStudySessionRecordById(cached.id).catch(() => null);
        if (seq !== hostSessionLoadSeqRef.current) return;

        if (prevRecord && (prevRecord.status === 'revoked' || prevRecord.revokedAt)) {
          setHostSessionOutcome('revoked');
          clearCompanionSyncQueue(cached.id);
          saveCachedHostStudySession(null);
        } else if (prevRecord && prevRecord.status === 'paused') {
          setActiveStudySession(prevRecord);
          saveCachedHostStudySession(prevRecord);
          return;
        } else if (prevRecord === null) {
          // Transient network failure — keep cached session
          return;
        } else {
          if (prevRecord.status === 'expired') {
            setHostSessionOutcome('expired');
          }
          clearCompanionSyncQueue(cached.id);
          saveCachedHostStudySession(null);
        }
      }

      setActiveStudySession(null);
      setPairedDevices([]);
    } catch (err: unknown) {
      if (seq !== hostSessionLoadSeqRef.current) return;
      if (err instanceof SupabaseSyncError && err.needsAuth) {
        setCompanionNeedsAuth(true);
      }
      // Preserve cached session across transient boot/network failures
    } finally {
      if (seq === hostSessionLoadSeqRef.current) {
        setHostSessionLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (view !== 'companion') {
      void loadActiveStudySession();
    }
  }, [loadActiveStudySession, view]);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      hostReconnectAttemptRef.current = 0;
      if (hostReconnectTimerRef.current !== null) {
        window.clearTimeout(hostReconnectTimerRef.current);
        hostReconnectTimerRef.current = null;
      }
      if (view !== 'companion') {
        void loadActiveStudySession().then(() => {
          setHostReconnectNonce((n) => n + 1);
          void flushCompanionSyncQueue();
        });
      }
    };
    const handleOffline = () => {
      setIsOnline(false);
      setHostRealtimeConnected(false);
      setHostRealtimeStatus('closed');
      if (hostReconnectTimerRef.current !== null) {
        window.clearTimeout(hostReconnectTimerRef.current);
        hostReconnectTimerRef.current = null;
      }
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [loadActiveStudySession, view]);

  const isHostViewActive = view !== 'companion';

  useEffect(() => {
    if (
      !isHostViewActive ||
      !activeStudySession?.id ||
      activeStudySession.status !== 'active' ||
      !isOnline
    ) {
      setHostRealtimeConnected(false);
      setHostRealtimeStatus('closed');
      if (hostReconnectTimerRef.current !== null) {
        window.clearTimeout(hostReconnectTimerRef.current);
        hostReconnectTimerRef.current = null;
      }
      if (!activeStudySession?.id) {
        setPairedDevices([]);
      }
      return;
    }

    let active = true;
    const sessionId = activeStudySession.id;

    const refreshHostSessionAndDevices = (reason?: 'devices' | 'session' | 'subscribed') => {
      void listPairedDevicesForSession(sessionId)
        .then((devices) => {
          if (active) {
            setPairedDevices(devices);
          }
        })
        .catch(() => undefined);

      if (reason === 'session' || reason === 'subscribed') {
        void getHostStudySessionRecordById(sessionId)
          .then((latestRecord) => {
            if (!active || !latestRecord) return;
            if (latestRecord.status === 'revoked' || latestRecord.revokedAt) {
              clearCompanionSyncQueue(sessionId);
              saveCachedHostStudySession(null);
              setActiveStudySession(null);
              setHostSessionOutcome('revoked');
              setPairedDevices([]);
            } else {
              saveCachedHostStudySession(latestRecord);
              setActiveStudySession(latestRecord);
            }
          })
          .catch(() => undefined);
      }
    };

    const scheduleHostReconnect = () => {
      if (!active || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
      const attempt = hostReconnectAttemptRef.current + 1;
      hostReconnectAttemptRef.current = attempt;
      const delayMs = Math.min(30_000, 1500 * Math.pow(2, Math.min(attempt - 1, 4)));
      if (hostReconnectTimerRef.current !== null) {
        window.clearTimeout(hostReconnectTimerRef.current);
      }
      hostReconnectTimerRef.current = window.setTimeout(() => {
        hostReconnectTimerRef.current = null;
        if (active && activeStudySessionRef.current?.id === sessionId) {
          setHostReconnectNonce((n) => n + 1);
        }
      }, delayMs);
    };

    refreshHostSessionAndDevices('devices');
    const unsubscribe = subscribeToHostSessionDevices(
      sessionId,
      refreshHostSessionAndDevices,
      (connected, status) => {
        if (!active) return;
        setHostRealtimeConnected(connected);
        if (status) {
          setHostRealtimeStatus(status);
        }
        if (connected && status === 'connected') {
          hostReconnectAttemptRef.current = 0;
          if (hostReconnectTimerRef.current !== null) {
            window.clearTimeout(hostReconnectTimerRef.current);
            hostReconnectTimerRef.current = null;
          }
          void flushCompanionSyncQueue();
        } else if (status === 'error' || status === 'closed') {
          scheduleHostReconnect();
        }
      }
    );

    return () => {
      active = false;
      if (hostReconnectTimerRef.current !== null) {
        window.clearTimeout(hostReconnectTimerRef.current);
        hostReconnectTimerRef.current = null;
      }
      unsubscribe();
    };
  }, [
    isHostViewActive,
    activeStudySession?.id,
    activeStudySession?.status,
    isOnline,
    hostReconnectNonce,
  ]);

  // Prevent unattended relay & recover host state smoothly when returning to foreground
  useEffect(() => {
    const onVisibilityChange = () => {
      if (
        document.visibilityState === 'hidden' &&
        liveSessionSyncEnabled &&
        activeStudySession?.status === 'active'
      ) {
        pushToast('info', 'Live companion sync paused while tab is in the background.');
      } else if (document.visibilityState === 'visible' && view !== 'companion') {
        void loadActiveStudySession().then(() => {
          void flushCompanionSyncQueue();
        });
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [activeStudySession?.status, liveSessionSyncEnabled, loadActiveStudySession, pushToast, view]);

  // Real-time bidirectional sync for Scanner preview status toggle (Companion <-> Host)
  useEffect(() => {
    if (!isHostViewActive) return;
    if (!activeStudySession?.id || activeStudySession.status !== 'active') return;
    if (!liveSessionSyncEnabled) return;

    const sessionId = activeStudySession.id;
    const applyRemoteToggle = (remoteVisible: boolean) => {
      if (remoteVisible === scannerPreviewStatusVisibleRef.current) return;
      scannerPreviewStatusVisibleRef.current = remoteVisible;
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem('study_preview_status_overlay_v1', remoteVisible ? 'true' : 'false');
        }
      } catch {
        // Ignore storage errors
      }
      setScannerPreviewStatusVisible(remoteVisible);
    };

    const unsubBroadcast = subscribeLiveStatusChannel(sessionId, {
      onToggleChange: (visible) => applyRemoteToggle(visible),
    });
    const unsubHostToggle = subscribeHostStatusToggleUpdates(sessionId, applyRemoteToggle);

    return () => {
      unsubHostToggle();
      unsubBroadcast();
    };
  }, [
    isHostViewActive,
    activeStudySession?.id,
    activeStudySession?.status,
    liveSessionSyncEnabled,
  ]);

  // Stream live scanner status updates (Scanning / Reading / Solving / Answered) to Companion in real time
  useEffect(() => {
    if (!isHostViewActive) return;
    if (
      !liveSessionSyncEnabled ||
      !activeStudySession?.id ||
      activeStudySession.status !== 'active' ||
      !activeStudySession.syncAuthorized
    ) {
      lastPublishedLiveStatusRef.current = null;
      return;
    }

    const nextLiveStatus = buildScannerLiveStatusState({
      pipelineStatus: view === 'scanner' ? pipelineStatus : 'idle',
      latestResult: activeResult,
      isOffline: !isOnline,
      visible: scannerPreviewStatusVisible,
    });

    if (!hasScannerLiveStatusChanged(lastPublishedLiveStatusRef.current, nextLiveStatus)) {
      return;
    }

    lastPublishedLiveStatusRef.current = nextLiveStatus;
    void syncLiveScannerStatus(activeStudySession.id, nextLiveStatus);
  }, [
    isHostViewActive,
    liveSessionSyncEnabled,
    activeStudySession?.id,
    activeStudySession?.status,
    activeStudySession?.syncAuthorized,
    view,
    pipelineStatus,
    activeResult,
    isOnline,
    scannerPreviewStatusVisible,
  ]);

  const handlePreviewStatusVisibleChange = useCallback(
    (nextVisible: boolean) => {
      scannerPreviewStatusVisibleRef.current = nextVisible;
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem('study_preview_status_overlay_v1', nextVisible ? 'true' : 'false');
        }
      } catch {
        // Ignore storage errors
      }
      setScannerPreviewStatusVisible(nextVisible);
      const sess = activeStudySessionRef.current;
      if (liveSessionSyncEnabled && sess?.id && sess.status === 'active' && sess.syncAuthorized) {
        void syncLiveStatusToggleBidirectional({
          sessionId: sess.id,
          visible: nextVisible,
        });
      }
    },
    [liveSessionSyncEnabled]
  );

  const handleStartStudySession = async () => {
    hostSessionLoadSeqRef.current += 1;
    setCompanionSessionBusy(true);
    setCompanionSessionError(null);
    setCompanionNeedsAuth(false);
    try {
      const prevId = activeStudySessionRef.current?.id;
      const created = await createAuthorizedStudySession();
      if (prevId && prevId !== created.id) {
        clearCompanionSyncQueue(prevId);
      }
      setActiveStudySession(created);
      setHostSessionOutcome('none');
      const devices = await listPairedDevicesForSession(created.id).catch(() => []);
      setPairedDevices(devices);
      pushToast('success', `Authorized session active (${created.pairingCode}).`);
    } catch (err: unknown) {
      if (err instanceof SupabaseSyncError && err.needsAuth) {
        setCompanionNeedsAuth(true);
      }
      setCompanionSessionError(
        err instanceof Error ? err.message : 'Unable to start authorized study session.'
      );
    } finally {
      setCompanionSessionBusy(false);
    }
  };

  const handleRevokeStudySession = async () => {
    if (!activeStudySession) return;
    hostSessionLoadSeqRef.current += 1;
    const sessionId = activeStudySession.id;
    setCompanionSessionBusy(true);
    setCompanionSessionError(null);
    try {
      clearCompanionSyncQueue(sessionId);
      await revokeStudySession(sessionId);
      setActiveStudySession(null);
      setHostSessionOutcome('revoked');
      setPairedDevices([]);
      pushToast('info', 'Companion study session ended and revoked.');
    } catch (err: unknown) {
      setCompanionSessionError(
        err instanceof Error ? err.message : 'Unable to revoke study session.'
      );
    } finally {
      setCompanionSessionBusy(false);
    }
  };

  const handleRevokePairedDevice = async (deviceId: string) => {
    if (!activeStudySession) return;
    try {
      await revokePairedDevice(activeStudySession.id, deviceId);
      setPairedDevices((prev) => prev.filter((d) => d.id !== deviceId));
      pushToast('info', 'Companion device access revoked.');
    } catch (err: unknown) {
      pushToast('error', err instanceof Error ? err.message : 'Failed to revoke companion device.');
    }
  };

  const syncRecordToCompanion = useCallback(
    async (record: PracticeResultRecord, options?: { silent?: boolean }) => {
      if (!activeStudySession || activeStudySession.status !== 'active' || !activeStudySession.syncAuthorized) {
        return;
      }

      const payload = buildCompanionStudyPayload(record);

      try {
        await syncStudyContentToAuthorizedSession(activeStudySession.id, payload);
        if (!options?.silent) {
          pushToast('success', 'Sent study item to paired companion.');
        }
      } catch (err: unknown) {
        pushToast(
          'error',
          err instanceof Error ? err.message : 'Failed to sync item to companion.'
        );
      }
    },
    [activeStudySession, pushToast]
  );

  const maybeSyncForegroundSession = useCallback(
    (record: PracticeResultRecord, options?: { force?: boolean }) => {
      const fp =
        record.fingerprint || computeContentFingerprint(record.question, record.options ?? []);
      if (!options?.force && fp && fp === lastSyncedFingerprintRef.current) {
        return;
      }
      if (
        liveSessionSyncEnabled &&
        activeStudySession &&
        activeStudySession.status === 'active' &&
        activeStudySession.syncAuthorized &&
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible'
      ) {
        if (fp) {
          lastSyncedFingerprintRef.current = fp;
        }
        const payload = buildCompanionStudyPayload(record);
        enqueueStudyContentToAuthorizedSession(activeStudySession.id, payload, {
          silent: true,
          onError: (err) => {
            pushToast(
              'error',
              err instanceof Error ? err.message : 'Failed to sync item to companion.'
            );
          },
        });
      }
    },
    [activeStudySession, liveSessionSyncEnabled, pushToast]
  );

  const maybeSyncCompanionAlert = useCallback(
    (alert: ReceivedStudyContent) => {
      if (
        liveSessionSyncEnabled &&
        activeStudySession &&
        activeStudySession.status === 'active' &&
        activeStudySession.syncAuthorized &&
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible'
      ) {
        enqueueStudyContentToAuthorizedSession(activeStudySession.id, alert, {
          silent: true,
        });
      }
    },
    [activeStudySession, liveSessionSyncEnabled]
  );

  const handleResultReady = useCallback(
    (
      record: PracticeResultRecord,
      source: 'live-ai' | 'cached',
      saveStatus: 'saved' | 'error',
      isNewFromScanner?: boolean
    ) => {
      // Do not allow an auto-scan finishing concurrently to overwrite an active manual submission
      if (manualAnalysisInFlightRef.current) {
        return;
      }
      const outcome = completeQuestionSession(loadQuestionSessionState(), record);
      saveQuestionSessionState(outcome.state);
      const preserved = outcome.preservedResult;
      const isNewQuestion = Boolean(outcome.isNewQuestion || isNewFromScanner);

      setActiveResult(preserved);
      setResultSource(isNewQuestion ? source : 'cached');
      setHistorySaveStatus(saveStatus);
      setAnalysisError(null);
      if (isNewQuestion) {
        speakPracticeAnswer(preserved, {
          trigger: 'auto',
          submissionKey: `${preserved.id}::${preserved.fingerprint}`,
        });
      }
      if (isNewQuestion || preserved.fingerprint !== lastSyncedFingerprintRef.current) {
        maybeSyncForegroundSession(preserved);
      }

      if (isNewQuestion && source === 'live-ai' && saveStatus === 'saved') {
        const readSeq = ++historySeqRef.current;
        void studyIndexedDb
          .getHistory()
          .then((items) => {
            if (readSeq === historySeqRef.current) {
              setHistory(items);
            }
          })
          .catch(() => undefined);
      }
    },
    [maybeSyncForegroundSession]
  );

  const submitQuestionForAnalysis = useCallback(
    async (payload: { question: string; options: string[]; recognizedText: string }) => {
      const validation = validatePracticeTextSubmission(payload);
      if (!validation.valid) {
        setPipelineStatus('no-question-in-view');
        setStatusDetail(validation.reason);
        setAnalysisError(validation.reason);
        return;
      }

      voiceAnswerService.unlock();
      const fingerprint = computeContentFingerprint(payload.question, payload.options);

      // Prevent rapid repeated clicks on the same submission from aborting the active call or queuing duplicates
      if (
        manualAnalysisInFlightRef.current &&
        inFlightManualFingerprintRef.current === fingerprint
      ) {
        return;
      }

      // 1. Check persisted completed session first (ignores minor OCR/formatting edits, preserves timer & result)
      const currentSession = loadQuestionSessionState();
      const completedMatch = findCompletedQuestion(currentSession, {
        fingerprint,
        question: payload.question,
        options: payload.options,
      });
      if (completedMatch) {
        const wasAlreadyActive =
          currentSession.activeFingerprint === completedMatch.entry.fingerprint;
        const outcome = completeQuestionSession(currentSession, completedMatch.entry.result);
        saveQuestionSessionState(outcome.state);
        const preserved = outcome.preservedResult;

        setAnalysisError(null);
        setActiveResult(preserved);
        setParsedQuestion(buildParsedQuestionFromResult(preserved));
        setResultSource('cached');
        setHistorySaveStatus('saved');
        setPipelineStatus('locked-waiting-next');
        setStatusDetail(
          wasAlreadyActive
            ? 'Already completed — question unchanged, timer preserved'
            : 'Loaded completed question (0 AI tokens)'
        );
        if (!wasAlreadyActive) {
          speakPracticeAnswer(preserved, {
            trigger: 'auto',
            submissionKey: `${preserved.id}::${preserved.fingerprint}`,
          });
          maybeSyncForegroundSession(preserved);
        }
        return;
      }

      const epoch = ++manualAnalysisEpochRef.current;
      manualAbortRef.current?.abort();
      const manualController = new AbortController();
      manualAbortRef.current = manualController;
      manualAnalysisInFlightRef.current = true;
      inFlightManualFingerprintRef.current = fingerprint;
      setScannerCancelEpoch((n) => n + 1);
      setLastSubmittedPayload(payload);
      setAnalysisError(null);

      // 2. Check IndexedDB deduplication cache for older previously solved questions
      try {
        const cached = await studyIndexedDb.getCachedResult(fingerprint);
        if (epoch !== manualAnalysisEpochRef.current) return;
        if (cached) {
          manualAnalysisInFlightRef.current = false;
          inFlightManualFingerprintRef.current = '';
          setUsageStats((prev) => ({
            ...prev,
            totalCachedHits: prev.totalCachedHits + 1,
          }));
          const outcome = completeQuestionSession(loadQuestionSessionState(), cached);
          saveQuestionSessionState(outcome.state);
          const preserved = outcome.preservedResult;

          setActiveResult(preserved);
          setParsedQuestion(buildParsedQuestionFromResult(preserved));
          setResultSource('cached');
          setHistorySaveStatus('saved');
          setPipelineStatus('locked-waiting-next');
          setStatusDetail('Loaded cached answer (0 tokens)');
          speakPracticeAnswer(preserved, {
            trigger: 'auto',
            submissionKey: `${preserved.id}::${preserved.fingerprint}`,
          });
          maybeSyncForegroundSession(preserved);
          return;
        }
      } catch {
        // Proceed to live request if cache lookup fails
      }

      if (epoch !== manualAnalysisEpochRef.current) return;

      // Instant (<1ms) verified deterministic fast-path for manually entered/edited deterministic questions
      const instantStart = performance.now();
      const instantSolved = trySolveDeterministicFastPath({
        question: payload.question,
        options: payload.options,
        recognizedText: payload.recognizedText,
        ocrConfidence: 1,
        hasImage: false,
      });
      if (instantSolved) {
        const instantDurationMs = Math.max(1, Math.round(performance.now() - instantStart));
        const rawRecord: PracticeResultRecord = {
          id:
            typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
              ? crypto.randomUUID()
              : `manual_${Date.now()}`,
          fingerprint,
          question: instantSolved.question,
          recognizedText: payload.recognizedText,
          sourceMode: 'manual',
          options: instantSolved.options.length > 0 ? instantSolved.options : payload.options,
          correctOption: instantSolved.correctOption,
          answer: instantSolved.answer,
          explanation: instantSolved.explanation,
          confidence: instantSolved.confidence,
          ambiguity: undefined,
          isIncomplete: false,
          verification: instantSolved.verification,
          provider: 'local-fast-path',
          routingTier: 'instant-local',
          apiKeyLabel: 'local',
          processingDurationMs: instantDurationMs,
          timestamp: new Date().toISOString(),
        };

        const outcome = completeQuestionSession(loadQuestionSessionState(), rawRecord);
        saveQuestionSessionState(outcome.state);
        const record = outcome.preservedResult;

        let saveStatus: 'saved' | 'error' = 'saved';
        if (outcome.isNewQuestion) {
          try {
            await studyIndexedDb.cacheResult(record);
            const updated = await studyIndexedDb.saveHistoryItem(record);
            if (epoch === manualAnalysisEpochRef.current) {
              historySeqRef.current += 1;
              setHistory(updated);
            }
          } catch {
            saveStatus = 'error';
          }
        }

        if (epoch !== manualAnalysisEpochRef.current) return;
        manualAnalysisInFlightRef.current = false;
        inFlightManualFingerprintRef.current = '';
        setDiagnostics((prev) => ({
          ...prev,
          lastApiDurationMs: instantDurationMs,
          lastApiStatus: 'INSTANT VERIFIED',
        }));
        setActiveResult(record);
        setParsedQuestion(buildParsedQuestionFromResult(record));
        setResultSource(outcome.isNewQuestion ? 'live-ai' : 'cached');
        setHistorySaveStatus(saveStatus);
        setPipelineStatus('locked-waiting-next');
        setStatusDetail('Verified instantly (0 AI tokens)');
        speakPracticeAnswer(record, {
          trigger: 'auto',
          submissionKey: `${record.id}::${record.fingerprint}`,
        });
        maybeSyncForegroundSession(record);
        return;
      }

      setPipelineStatus('processing-question');
      setStatusDetail('Solving question with AI...');

      try {
        const isMultiManual = /\bQ2[.:]/i.test(payload.question);
        const manualTier = classifyAiRoutingTier({
          question: payload.question,
          options: payload.options,
          hasImage: false,
          looksMultiQuestion: isMultiManual,
        });
        const isMathComplexManual = isMathOrSymbolicComplex(
          payload.question,
          payload.options
        );
        const inputChars =
          payload.question.length + (payload.options?.join(' ').length ?? 0);
        const minNeededForInput = Math.ceil(inputChars / 2.2) + 140;
        const requestedManualTokens = isMultiManual
          ? Math.max(settings.maxOutputTokens, minNeededForInput, 560)
          : manualTier === 'fast-easy' && inputChars <= 160
            ? Math.min(settings.maxOutputTokens, 150)
            : manualTier === 'deep-math' && isMathComplexManual
              ? Math.max(settings.maxOutputTokens, minNeededForInput, 520)
              : Math.max(settings.maxOutputTokens, minNeededForInput, 260);

        const res = await analyzePracticeQuestionRequest(
          {
            ...payload,
            maxOutputTokens: requestedManualTokens,
          },
          { signal: manualController.signal }
        );
        if (epoch !== manualAnalysisEpochRef.current) return;
        setPipelineStatus('preparing-explanation');
        setStatusDetail('Preparing answer...');

        const rawRecord: PracticeResultRecord = {
          id:
            typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
              ? crypto.randomUUID()
              : `manual_${Date.now()}`,
          fingerprint: res.fingerprint,
          question: res.data.question,
          recognizedText: payload.recognizedText,
          sourceMode: 'manual',
          options: res.data.options.length > 0 ? res.data.options : payload.options,
          correctOption: res.data.correctOption,
          answer: res.data.answer,
          explanation: res.data.explanation,
          confidence: res.data.confidence,
          ambiguity: res.data.ambiguity,
          isIncomplete: res.data.isIncomplete,
          items: res.data.items,
          verification: res.data.verification,
          provider: res.data.provider,
          routingTier: res.data.routingTier,
          apiKeyId: res.data.apiKeyId,
          apiKeyLabel: res.data.apiKeyLabel,
          modelUsed: res.data.modelUsed,
          usage: res.data.usage,
          processingDurationMs: res.durationMs,
          timestamp: new Date().toISOString(),
        };

        const outcome = completeQuestionSession(loadQuestionSessionState(), rawRecord);
        saveQuestionSessionState(outcome.state);
        const record = outcome.preservedResult;

        let saveStatus: 'saved' | 'error' = 'saved';
        if (outcome.isNewQuestion) {
          try {
            await studyIndexedDb.cacheResult(record);
            const updated = await studyIndexedDb.saveHistoryItem(record);
            if (epoch === manualAnalysisEpochRef.current) {
              historySeqRef.current += 1;
              setHistory(updated);
            }
          } catch {
            saveStatus = 'error';
          }
        }

        if (epoch !== manualAnalysisEpochRef.current) return;

        setUsageStats((prev) => ({
          ...prev,
          sessionRequests: prev.sessionRequests + 1,
          lastRequestTimestamp: Date.now(),
        }));
        setDiagnostics((prev) => ({
          ...prev,
          lastApiDurationMs: res.durationMs,
          lastApiStatus: res.data.routingTier ? `200 OK · ${res.data.routingTier}` : '200 OK',
        }));

        setActiveResult(record);
        setParsedQuestion(buildParsedQuestionFromResult(record));
        setResultSource(outcome.isNewQuestion ? 'live-ai' : 'cached');
        setHistorySaveStatus(saveStatus);
        setPipelineStatus('locked-waiting-next');
        setStatusDetail('Completed — answer ready');
        speakPracticeAnswer(record, {
          trigger: 'auto',
          submissionKey: `${record.id}::${record.fingerprint}`,
        });
        maybeSyncForegroundSession(record);
      } catch (err: unknown) {
        if (epoch !== manualAnalysisEpochRef.current) return;
        if (err instanceof DOMException && err.name === 'AbortError') {
          setPipelineStatus('paused');
          setStatusDetail('Analysis cancelled');
          return;
        }
        if (err instanceof PracticeApiError) {
          setDiagnostics((prev) => ({
            ...prev,
            lastApiStatus: `${err.code}${err.status ? ` (${err.status})` : ''}`,
          }));
          if (err.code === 'QUOTA_EXCEEDED') {
            setPipelineStatus('quota-exceeded');
            setStatusDetail('AI tokens over · Scanning and site stay active');
            setAnalysisError(null);
            voiceAnswerService.announceTokensOver();
            return;
          }
          if (err.code === 'RATE_LIMITED') {
            setPipelineStatus('throttled');
          } else if (err.code === 'NETWORK_ERROR') {
            setPipelineStatus('network-error');
          } else {
            setPipelineStatus('error');
          }
          setStatusDetail(err.message);
          setAnalysisError(err.message);
          maybeSyncCompanionAlert(
            buildCompanionVisibilityAlert({
              category: 'network-or-api',
              title:
                err.code === 'RATE_LIMITED'
                  ? 'Request Rate Limit Reached (30 RPM)'
                  : err.code === 'PROVIDER_UNAVAILABLE'
                    ? 'NaraRouter Provider Temporarily Unavailable (503)'
                    : err.code === 'MODEL_UNAVAILABLE'
                      ? 'Configured AI Model Unavailable'
                      : err.code === 'AUTH_ERROR'
                        ? 'API Authentication Failed (401)'
                        : err.code === 'TIMEOUT'
                          ? 'AI Request Timed Out'
                          : 'Temporary AI / Network Issue',
              message: err.message,
              guidance:
                err.code === 'RATE_LIMITED'
                  ? 'Wait briefly before retrying. API keys are not rotated for 30/min rate limits.'
                  : err.code === 'PROVIDER_UNAVAILABLE'
                    ? 'Upstream NaraRouter service returned HTTP 503. Wait briefly and retry.'
                    : err.code === 'TIMEOUT'
                      ? 'Tap Retry Analysis or review question text below.'
                      : 'Scanning stays active and will retry automatically.',
            })
          );
        } else {
          const msg = err instanceof Error ? err.message : 'Submission failed.';
          setPipelineStatus('error');
          setStatusDetail(msg);
          setAnalysisError(msg);
        }
      } finally {
        if (epoch === manualAnalysisEpochRef.current) {
          manualAnalysisInFlightRef.current = false;
          inFlightManualFingerprintRef.current = '';
          if (manualAbortRef.current === manualController) {
            manualAbortRef.current = null;
          }
        }
      }
    },
    [maybeSyncCompanionAlert, maybeSyncForegroundSession, settings.maxOutputTokens]
  );

  const handleRetryAnalyze = async () => {
    const payload =
      lastSubmittedPayload ??
      (parsedQuestion?.isValidPracticeQuestion
        ? {
            question: parsedQuestion.question,
            options: parsedQuestion.options,
            recognizedText: parsedQuestion.rawText,
          }
        : null);
    if (!payload) return;
    await submitQuestionForAnalysis(payload);
  };

  const handleUpdateSettings = async (next: ScannerSettings) => {
    setSettings(next);
    try {
      await studyIndexedDb.saveSettings(next);
      pushToast('success', 'Settings saved.');
    } catch {
      pushToast('error', 'Failed to persist settings to IndexedDB.');
    }
  };

  const handleDeleteHistoryItem = async (id: string) => {
    try {
      const updated = await studyIndexedDb.deleteHistoryItem(id);
      historySeqRef.current += 1;
      setHistory(updated);
      pushToast('info', 'Removed from history.');
    } catch {
      pushToast('error', 'Could not delete item from IndexedDB.');
    }
  };

  const handleClearHistory = async () => {
    try {
      await studyIndexedDb.clearHistory();
      historySeqRef.current += 1;
      setHistory([]);
      pushToast('info', 'History cleared.');
    } catch {
      pushToast('error', 'Could not clear IndexedDB history.');
    }
  };

  const handleClearCache = async () => {
    try {
      clearQuestionSessionState();
      lastSyncedFingerprintRef.current = '';
      await studyIndexedDb.clearCache();
      pushToast('info', 'Deduplication cache cleared.');
    } catch {
      pushToast('error', 'Could not clear deduplication cache.');
    }
  };

  const navItems: Array<{ id: AppView; label: string; icon: typeof Home }> = [
    { id: 'home', label: 'Home', icon: Home },
    { id: 'scanner', label: 'Scanner', icon: Camera },
    { id: 'history', label: 'History', icon: History },
    { id: 'settings', label: 'Settings', icon: SettingsIcon },
    { id: 'companion', label: 'Companion', icon: Monitor },
  ];

  if (view === 'companion') {
    return (
      <>
        <ToastStack toasts={toasts} onDismiss={dismissToast} />
        <CompanionPage onReturnHome={() => changeView('home')} />
      </>
    );
  }

  return (
    <div className="min-h-screen bg-white text-[#171717] flex flex-col">
      <ToastStack toasts={toasts} onDismiss={dismissToast} />

      {/* Top Bar: 3-zone contract (Hidden in scanning preview) */}
      {view !== 'scanner' && (
        <header className="sticky top-0 z-30 h-14 border-b border-[#E5E7EB] bg-white/95 backdrop-blur-md pt-safe">
          <div className="max-w-[1360px] mx-auto h-full px-3 sm:px-6 flex items-center justify-between gap-2 sm:gap-6 md:gap-8">
            <button
              type="button"
              onClick={() => changeView('home')}
              className="flex items-center gap-2 sm:gap-2.5 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-[#6D5DFB] rounded-lg min-w-0 shrink"
            >
              <span className="w-8 h-8 rounded-lg bg-[#6D5DFB] text-white flex items-center justify-center shrink-0">
                <ScanLine className="w-4 h-4" aria-hidden="true" />
              </span>
              <span className="font-display text-sm sm:text-base font-semibold tracking-tight text-[#171717] truncate">
                Practice Scanner
              </span>
            </button>

            <nav aria-label="Main navigation" className="hidden md:flex items-center gap-6">
              {navItems.map((item) => {
                const active = view === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      if (item.id === 'scanner') {
                        handleStartScanning();
                      } else {
                        changeView(item.id);
                      }
                    }}
                    className={`text-sm font-medium whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors ${
                      active
                        ? 'text-[#171717] border-[#6D5DFB]'
                        : 'text-[#52525B] border-transparent hover:text-[#171717]'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </nav>

            <button
              type="button"
              onClick={handleStartScanning}
              className="min-h-[38px] sm:min-h-[40px] px-3 sm:px-4 py-1.5 sm:py-2 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] text-white text-[11px] sm:text-sm font-medium whitespace-nowrap shrink-0 transition-colors"
            >
              START SCANNING
            </button>
          </div>
        </header>
      )}

      {/* Main Content */}
      <main className={`flex-1 ${view === 'scanner' ? 'pb-0' : 'pb-20 md:pb-8'}`}>
        {view === 'scanner' && (
          <div
            className="w-full space-y-6"
            data-scroll-locked={!initialAudioGateDone ? 'true' : 'false'}
          >
            {/* 1. Full-Width & Tall Full-Screen Camera Preview */}
            <ContinuousScanner
              settings={settings}
              usageStats={usageStats}
              pipelineStatus={pipelineStatus}
              latestResult={activeResult}
              previewStatusVisible={scannerPreviewStatusVisible}
              onPreviewStatusVisibleChange={handlePreviewStatusVisibleChange}
              showInitialAudioPlayButton={!initialAudioGateDone}
              onInitialAudioPlayClick={handleInitialAudioPlayClick}
              autoStartCamera
              externalCancelEpoch={scannerCancelEpoch}
              onStatusChange={(status, detail) => {
                setPipelineStatus(status);
                setStatusDetail(detail);
              }}
              onParsedQuestionChange={setParsedQuestion}
              onResultReady={handleResultReady}
              onCompanionAlert={maybeSyncCompanionAlert}
              onAnalysisError={setAnalysisError}
              onUsageUpdate={setUsageStats}
              onScanRegionChange={handleScanRegionChange}
              onDiagnosticsChange={(patch) =>
                setDiagnostics((prev) => ({ ...prev, ...patch }))
              }
              onExit={() => changeView('home')}
            />

            <div className="max-w-5xl mx-auto px-3 sm:px-6 space-y-6">
              {/* Live Visibility / Problem Banner (Always visible immediately without scrolling) */}
              {(pipelineStatus === 'no-question-in-view' ||
                pipelineStatus === 'offline' ||
                pipelineStatus === 'network-error' ||
                pipelineStatus === 'throttled' ||
                pipelineStatus === 'quota-exceeded') && (
                <div
                  role="status"
                  aria-live="polite"
                  className={`rounded-2xl border p-4 sm:p-5 flex items-start gap-3 shadow-sm ${
                    pipelineStatus === 'quota-exceeded'
                      ? 'border-rose-300 bg-rose-50 text-rose-950'
                      : 'border-amber-300 bg-amber-50 text-amber-950'
                  }`}
                >
                  <AlertTriangle
                    className={`w-5 h-5 shrink-0 mt-0.5 ${
                      pipelineStatus === 'quota-exceeded' ? 'text-rose-700' : 'text-amber-700'
                    }`}
                    aria-hidden="true"
                  />
                  <div className="min-w-0 space-y-1">
                    <p className="text-xs sm:text-sm font-semibold">
                      {pipelineStatus === 'no-question-in-view'
                        ? 'Question Not Visible — Adjust Camera / Box or Move to Next'
                        : pipelineStatus === 'offline'
                          ? 'Offline — Reconnect to Resume AI Answers'
                          : pipelineStatus === 'throttled'
                            ? 'Rate Limit Reached (30 Requests / Min) — Waiting Briefly'
                            : pipelineStatus === 'quota-exceeded'
                              ? 'AI Token Quota Exhausted Across Configured Keys'
                              : 'Temporary Network Delay — Auto-Retrying'}
                    </p>
                    <p
                      className={`text-xs sm:text-sm leading-relaxed ${
                        pipelineStatus === 'quota-exceeded' ? 'text-rose-900' : 'text-amber-900'
                      }`}
                    >
                      {statusDetail}
                    </p>
                  </div>
                </div>
              )}

              {/* 2. AI Answer Display (Directly below camera preview) */}
              {activeResult && (() => {
                const isPartialResult =
                  Boolean(activeResult.isIncomplete) ||
                  Boolean(activeResult.ambiguity) ||
                  activeResult.confidence <= 0.55;
                return (
                <div
                  className={`rounded-2xl border bg-white p-5 sm:p-6 shadow-sm space-y-4 ${
                    isPartialResult ? 'border-amber-300' : 'border-[#16A34A]/30'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 pb-3 border-b border-[#E5E7EB]">
                    <div
                      className={`flex items-center gap-2 text-xs font-semibold ${
                        isPartialResult ? 'text-amber-800' : 'text-[#16A34A]'
                      }`}
                    >
                      <span
                        className={`w-2 h-2 rounded-full animate-pulse ${
                          isPartialResult ? 'bg-amber-500' : 'bg-[#16A34A]'
                        }`}
                        aria-hidden="true"
                      />
                      <span>
                        {isPartialResult
                          ? 'Possible Calculated Answer (Incomplete / Blurry)'
                          : 'AI Answer Ready'}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 text-xs text-[#52525B] font-mono-tabular">
                      {activeResult.apiKeyLabel && (
                        <span
                          className="px-1.5 py-0.5 rounded border border-[#E5E7EB] bg-[#F7F8FA] text-[10px] font-semibold uppercase tracking-wide text-[#171717]"
                          title={activeResult.modelUsed ? `Model: ${activeResult.modelUsed}` : undefined}
                        >
                          {activeResult.apiKeyLabel}
                        </span>
                      )}
                      <span>
                        {activeResult.processingDurationMs} ms · {Math.round(activeResult.confidence * 100)}% confidence
                      </span>
                    </div>
                  </div>

                  {isPartialResult && (
                    <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 space-y-1 text-amber-950">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-900">
                        <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" aria-hidden="true" />
                        <span>Incomplete or Blurry Scan — Calculated Possibility</span>
                      </div>
                      <p className="text-xs text-amber-800 leading-relaxed">
                        {formatIncompleteBannerSummary({
                          ocrConfidence: activeResult.ocrConfidence,
                          confidence: activeResult.confidence,
                          ambiguity: activeResult.ambiguity,
                        })}
                      </p>
                    </div>
                  )}

                  <SolvingTimer
                    questionText={activeResult.question}
                    optionsCount={activeResult.options?.length ?? 4}
                    questionFingerprint={
                      activeResult.fingerprint ||
                      computeContentFingerprint(activeResult.question, activeResult.options)
                    }
                    initialDurationSeconds={activeResult.estimatedDurationSeconds}
                    countdownStartedAt={activeResult.countdownStartedAt}
                  />

                  {activeResult.items && activeResult.items.length >= 2 ? (
                    <div className="space-y-4">
                      <p className="text-xs font-semibold text-[#6D5DFB]">
                        {activeResult.items.length} Complete Questions Solved Together
                      </p>
                      {activeResult.items.map((item, qIdx) => (
                        <div
                          key={qIdx}
                          className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA]/60 p-4 space-y-3"
                        >
                          <p className="text-sm sm:text-base font-semibold text-[#171717] leading-relaxed whitespace-pre-line break-words [overflow-wrap:anywhere]">
                            <span className="text-[#6D5DFB] mr-1.5">Q{qIdx + 1}.</span>
                            {item.question}
                          </p>
                          {item.options.length > 0 && (
                            <McqOptionsGrid
                              options={item.options}
                              correctOption={item.correctOption}
                              answer={item.answer}
                              preferredLayout={settings.optionDisplayLayout ?? 'horizontal-pairs'}
                              onLayoutChange={(nextLayout: OptionDisplayLayout) =>
                                void handleUpdateSettings({
                                  ...settings,
                                  optionDisplayLayout: nextLayout,
                                })
                              }
                              ariaLabel={`Question ${qIdx + 1} options`}
                              variant="scanner"
                              showCorrectBadge
                              uncertainBadge={isPartialResult}
                            />
                          )}
                          <div className="flex items-start gap-3 pt-1">
                            {(() => {
                              const resolvedItemCode = resolveAlignedCorrectOption(
                                item.options,
                                item.correctOption,
                                item.answer
                              );
                              return resolvedItemCode && resolvedItemCode !== 'N/A' ? (
                                <div className={`w-9 h-9 rounded-lg border font-display font-bold text-sm flex items-center justify-center shrink-0 ${
                                  isPartialResult
                                    ? 'border-amber-300 bg-amber-50 text-amber-800'
                                    : 'border-[#16A34A]/30 bg-[#16A34A]/10 text-[#16A34A]'
                                }`}>
                                  {resolvedItemCode}
                                </div>
                              ) : null;
                            })()}
                            <div className="min-w-0 space-y-0.5">
                              <p className="text-[11px] font-medium text-[#16A34A]">
                                Answer {qIdx + 1}
                              </p>
                              <p className="text-base font-semibold text-[#171717] leading-snug whitespace-pre-line break-words [overflow-wrap:anywhere]">
                                {item.answer}
                              </p>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <>
                      <div className="space-y-2.5">
                        <p className="text-sm sm:text-base font-semibold text-[#171717] leading-relaxed whitespace-pre-line break-words [overflow-wrap:anywhere]">
                          {activeResult.question}
                        </p>
                        {activeResult.options.length > 0 && (
                          <McqOptionsGrid
                            options={activeResult.options}
                            correctOption={activeResult.correctOption}
                            answer={activeResult.answer}
                            preferredLayout={settings.optionDisplayLayout ?? 'horizontal-pairs'}
                            onLayoutChange={(nextLayout: OptionDisplayLayout) =>
                              void handleUpdateSettings({
                                ...settings,
                                optionDisplayLayout: nextLayout,
                              })
                            }
                            ariaLabel="Answer options"
                            variant="scanner"
                            showCorrectBadge
                            uncertainBadge={isPartialResult}
                          />
                        )}
                      </div>

                      <hr className="border-[#E5E7EB]" />

                      <div className="flex items-start gap-3.5">
                        {(() => {
                          const resolvedCode = resolveAlignedCorrectOption(
                            activeResult.options,
                            activeResult.correctOption,
                            activeResult.answer
                          );
                          return resolvedCode && resolvedCode !== 'N/A' ? (
                            <div
                              className={`w-11 h-11 rounded-xl border font-display font-bold text-base flex items-center justify-center shrink-0 ${
                                isPartialResult
                                  ? 'bg-amber-50 border-amber-300 text-amber-800'
                                  : 'bg-[#16A34A]/10 border-[#16A34A]/30 text-[#16A34A]'
                              }`}
                            >
                              {resolvedCode}
                            </div>
                          ) : null;
                        })()}
                        <div className="min-w-0 space-y-1">
                          <p
                            className={`text-xs font-medium ${
                              isPartialResult ? 'text-amber-800' : 'text-[#16A34A]'
                            }`}
                          >
                            {isPartialResult ? 'Possible Calculated Answer (Verify)' : 'Correct Answer'}
                          </p>
                          <p className="text-lg sm:text-xl font-semibold text-[#171717] leading-snug whitespace-pre-line break-words [overflow-wrap:anywhere]">
                            {activeResult.answer}
                          </p>
                        </div>
                      </div>
                    </>
                  )}

                  <VoiceAnswerPanel result={activeResult} />

                  {activeStudySession && (
                    <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#E5E7EB]">
                      <p className="text-xs text-[#52525B]">
                        Authorized session <span className="font-mono font-medium text-[#171717]">{activeStudySession.pairingCode}</span> ({pairedDevices.length} paired)
                      </p>
                      <button
                        type="button"
                        disabled={pendingSyncCount > 0}
                        onClick={() => void syncRecordToCompanion(activeResult)}
                        className="min-h-[38px] inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] disabled:opacity-50 text-white text-xs font-semibold transition-colors"
                      >
                        {pendingSyncCount > 0 && (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                        )}
                        <Monitor className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Send to Companion</span>
                      </button>
                    </div>
                  )}
                </div>
                );
              })()}

              {/* 3. Status & Review / Edit Panel (Below Answer Panel) */}
              <CompactResultPanel
                status={pipelineStatus}
                statusDetail={statusDetail}
                parsedQuestion={parsedQuestion}
                result={null}
                resultSource={resultSource}
                historySaveStatus={historySaveStatus}
                error={analysisError}
                onSubmitQuestion={(payload) => void submitQuestionForAnalysis(payload)}
                onRetryAnalyze={() => void handleRetryAnalyze()}
              />

              {activeStudySession && activeStudySession.status === 'active' && (
                <div className="rounded-xl border border-[#E5E7EB] bg-[#F7F8FA] px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs">
                  <div className="flex items-center gap-2 text-[#52525B]">
                    <Monitor className="w-4 h-4 text-[#6D5DFB] shrink-0" aria-hidden="true" />
                    <span>
                      Session{' '}
                      <span className="font-mono font-semibold text-[#171717]">
                        {activeStudySession.pairingCode}
                      </span>{' '}
                      · {pairedDevices.length} paired
                    </span>
                  </div>
                  <label className="inline-flex items-center gap-2 font-medium text-[#171717] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={liveSessionSyncEnabled}
                      onChange={(e) => updateLiveSessionSyncEnabled(e.target.checked)}
                      className="w-4 h-4 accent-[#6D5DFB] rounded"
                    />
                    <span>Auto-Sync Foreground Questions</span>
                  </label>
                </div>
              )}

              {import.meta.env.DEV && (
                <DevDiagnosticsPanel
                  pipelineStatus={pipelineStatus}
                  diagnostics={diagnostics}
                  onRefreshHealth={refreshHealthDiagnostics}
                />
              )}
            </div>

            {/* Scroll-Revealed Footer Navigation (Only visible when scrolling below preview) */}
            <footer className="border-t border-[#E5E7EB] bg-white pb-safe">
              <nav aria-label="Scanner footer navigation" className="max-w-5xl mx-auto">
                <div className="grid grid-cols-5 h-16 items-center">
                  {navItems.map((item) => {
                    const Icon = item.icon;
                    const active = view === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => {
                          if (item.id === 'scanner') handleStartScanning();
                          else changeView(item.id);
                        }}
                        className={`min-h-[48px] flex flex-col items-center justify-center gap-1 text-[11px] font-medium transition-colors ${
                          active
                            ? 'text-[#6D5DFB]'
                            : 'text-[#52525B] hover:text-[#171717]'
                        }`}
                      >
                        <Icon className="w-5 h-5" aria-hidden="true" />
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              </nav>
            </footer>
          </div>
        )}

        {view !== 'scanner' && (
          <div className="max-w-[1360px] mx-auto px-3 sm:px-6 py-4 sm:py-6">
            {view === 'home' && (
              <HomeView
                recentItems={history}
                activeStudySession={activeStudySession}
                pairedDevices={pairedDevices}
                hostSessionLoading={hostSessionLoading}
                hostSessionOutcome={hostSessionOutcome}
                isOnline={isOnline}
                hostRealtimeConnected={hostRealtimeConnected}
                hostRealtimeStatus={hostRealtimeStatus}
                companionSessionBusy={companionSessionBusy}
                companionSessionError={companionSessionError}
                companionNeedsAuth={companionNeedsAuth}
                onStartStudySession={handleStartStudySession}
                onRevokeStudySession={handleRevokeStudySession}
                onRevokePairedDevice={handleRevokePairedDevice}
                onRetryCompanionSession={() => void handleStartStudySession()}
                onRefreshSession={loadActiveStudySession}
                onStartScanning={handleStartScanning}
                onSelectHistoryItem={(item) => {
                  setSelectedHistoryId(item.id);
                  changeView('history');
                }}
                onViewAllHistory={() => {
                  setSelectedHistoryId(null);
                  changeView('history');
                }}
                onOpenCompanion={() => changeView('companion')}
              />
            )}

          {view === 'history' && (
            <Suspense
              fallback={
                <div className="flex items-center gap-2 text-sm text-[#52525B] py-8">
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  Loading history...
                </div>
              }
            >
              <HistoryView
                items={history}
                initialExpandedId={selectedHistoryId}
                onDeleteItem={(id) => void handleDeleteHistoryItem(id)}
                onClearAll={() => void handleClearHistory()}
                onStartScanning={handleStartScanning}
              />
            </Suspense>
          )}

          {view === 'settings' && (
            <Suspense
              fallback={
                <div className="flex items-center gap-2 text-sm text-[#52525B] py-8">
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  Loading settings...
                </div>
              }
            >
              <SettingsView
                settings={settings}
                usageStats={usageStats}
                historyCount={history.length}
                activeStudySession={activeStudySession}
                pairedDevices={pairedDevices}
                companionSessionBusy={companionSessionBusy}
                companionSessionError={companionSessionError}
                companionNeedsAuth={companionNeedsAuth}
                liveSessionSyncEnabled={liveSessionSyncEnabled}
                onToggleLiveSessionSync={updateLiveSessionSyncEnabled}
                onStartStudySession={handleStartStudySession}
                onRevokeStudySession={handleRevokeStudySession}
                onRevokePairedDevice={handleRevokePairedDevice}
                onRetryCompanionSession={() => void handleStartStudySession()}
                onUpdateSettings={(next) => void handleUpdateSettings(next)}
                onResetUsageCounter={() => {
                  setUsageStats(DEFAULT_USAGE_STATS);
                  pushToast('info', 'Session usage counter reset.');
                }}
                onClearHistory={() => void handleClearHistory()}
                onClearCache={() => void handleClearCache()}
              />
            </Suspense>
          )}

          {view === 'not-found' && (
            <section className="max-w-md mx-auto my-10 rounded-2xl border border-[#E5E7EB] bg-[#F7F8FA] p-8 text-center space-y-4">
              <h1 className="text-xl font-semibold text-[#171717]">Page Not Found</h1>
              <p className="text-xs sm:text-sm text-[#52525B] leading-relaxed">
                The requested route does not exist. Choose a page below to continue.
              </p>
              <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => changeView('home')}
                  className="min-h-[42px] w-full sm:w-auto px-5 py-2.5 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] text-white text-xs font-semibold transition-colors"
                >
                  Go to Home
                </button>
                <button
                  type="button"
                  onClick={() => changeView('companion')}
                  className="min-h-[42px] w-full sm:w-auto px-5 py-2.5 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-xs font-medium text-[#171717] transition-colors"
                >
                  Open Companion (/companion)
                </button>
              </div>
            </section>
          )}
          </div>
        )}
      </main>

      {/* Mobile Bottom Navigation (Hidden as fixed overlay on scanner preview) */}
      {view !== 'scanner' && (
        <nav
          aria-label="Mobile navigation"
          className="md:hidden fixed bottom-0 left-0 right-0 z-40 border-t border-[#E5E7EB] bg-white/95 backdrop-blur-md pb-safe"
        >
          <div className="grid grid-cols-5 h-16 items-center">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = view === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    if (item.id === 'scanner') handleStartScanning();
                    else changeView(item.id);
                  }}
                  className={`min-h-[48px] flex flex-col items-center justify-center gap-1 text-[11px] font-medium ${
                    active ? 'text-[#6D5DFB]' : 'text-[#52525B]'
                  }`}
                >
                  <Icon className="w-5 h-5" aria-hidden="true" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        </nav>
      )}
    </div>
  );
}
