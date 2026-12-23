import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  LogOut,
  Moon,
  RefreshCw,
  ScanLine,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import type {
  CompanionConnectionState,
  PairedDeviceSession,
  ReceivedStudyContent,
} from '../../types/companion';
import { pairingService } from '../../services/companion/pairingService';
import { companionStorage } from '../../services/companion/companionStorage';
import {
  FONT_SCALE_ORDER,
  FONT_SCALE_SPECS,
  loadCompanionPreferences,
  saveCompanionFontScale,
  saveCompanionTheme,
  stepFontScale,
  type CompanionFontScale,
  type CompanionTheme,
} from '../../services/companion/companionPreferences';
import { syncDiagnostics } from '../../services/companion/syncDiagnostics';
import {
  ensureAuthenticatedSession,
  getSupabaseConfigStatus,
  initializeSupabaseClient,
} from '../../services/supabase/supabaseClient';
import {
  fetchSyncedStudyItemsSince,
  SupabaseSyncError,
  toReceivedStudyContent,
} from '../../services/supabase/studySyncRepository';
import {
  subscribeLiveStatusChannel,
  subscribeToAuthorizedStudySession,
  syncLiveStatusToggleBidirectional,
} from '../../services/supabase/realtimeCompanionService';
import {
  compareStudyItemsChronologically,
  shouldAcceptIncomingContent,
} from '../../services/companion/syncSequencer';
import { PairingForm } from './PairingForm';
import { ReceivedContentCard } from './ReceivedContentCard';
import { ConnectionStatusBadge } from './ConnectionStatusBadge';
import { LiveScannerStatusBanner } from './LiveScannerStatusBanner';
import { SupabaseAuthPanel } from './SupabaseAuthPanel';
import { DevSupabaseConnectionPanel } from './DevSupabaseConnectionPanel';
import { SolvingTimer } from '../SolvingTimer';
import {
  formatConcisePreviewAnswer,
  shouldApplyIncomingLiveStatus,
  type ScannerLiveStatusState,
} from '../../utils/scannerLiveStatus';
import {
  parseCompanionContentMeta,
  sortOptionsChronologically,
} from '../../utils/companionAlerts';
import { computeContentFingerprint } from '../../utils/mcqParser';

interface CompanionPageProps {
  onReturnHome: () => void;
}

const TERMINAL_VALIDATION_REASONS = new Set([
  'session_revoked',
  'device_revoked',
  'session_expired',
  'credential_mismatch',
  'credential_missing',
  'session_not_found',
  'missing_session',
  'missing_identifiers',
]);

const RECONNECT_BASE_DELAY_MS = 1500;
const RECONNECT_MAX_DELAY_MS = 30000;
const VALIDATION_HEARTBEAT_MS = 45000;

export function CompanionPage({ onReturnHome }: CompanionPageProps) {
  const [session, setSession] = useState<PairedDeviceSession | null>(null);
  const [connectionState, setConnectionState] =
    useState<CompanionConnectionState>('initializing');
  const [initError, setInitError] = useState<string | null>(null);
  const [needsAuth, setNeedsAuth] = useState(false);
  const [authReason, setAuthReason] = useState<string | null>(null);
  const [isPairing, setIsPairing] = useState(false);
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [pairingNotice, setPairingNotice] = useState<string | null>(null);
  const [receivedContent, setReceivedContent] = useState<ReceivedStudyContent | null>(null);
  const [lastQuestionContent, setLastQuestionContent] = useState<ReceivedStudyContent | null>(null);
  const [scannerLiveStatus, setScannerLiveStatus] = useState<ScannerLiveStatusState | null>(null);
  const [syncPausedByHost, setSyncPausedByHost] = useState(false);
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [theme, setTheme] = useState<CompanionTheme>(
    () => loadCompanionPreferences().theme
  );
  const [fontScale, setFontScale] = useState<CompanionFontScale>(
    () => loadCompanionPreferences().fontScale
  );

  const handleToggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next: CompanionTheme = prev === 'light' ? 'dark' : 'light';
      saveCompanionTheme(next);
      return next;
    });
  }, []);

  const handleStepFontScale = useCallback((direction: -1 | 1) => {
    setFontScale((prev) => {
      const next = stepFontScale(prev, direction);
      saveCompanionFontScale(next);
      return next;
    });
  }, []);

  const lastAcceptedContentRef = useRef<ReceivedStudyContent | null>(null);
  const lastServerCreatedAtRef = useRef<string | null>(null);
  const sessionRef = useRef<PairedDeviceSession | null>(null);
  const connectionStateRef = useRef<CompanionConnectionState>('initializing');
  const initSeqRef = useRef(0);
  const catchUpSeqRef = useRef(0);
  const validationInFlightRef = useRef<Promise<boolean> | null>(null);
  const mountedRef = useRef(true);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<number | null>(null);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    connectionStateRef.current = connectionState;
  }, [connectionState]);

  const clearScheduledReconnect = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearScheduledReconnect();
    };
  }, [clearScheduledReconnect]);

  useEffect(() => {
    if (receivedContent) {
      syncDiagnostics.recordUiUpdated(receivedContent.id);
    }
  }, [receivedContent]);

  const clearActiveSessionState = useCallback(
    (nextState: CompanionConnectionState, errorMessage?: string) => {
      clearScheduledReconnect();
      reconnectAttemptRef.current = 0;
      companionStorage.clearSession();
      setSession(null);
      setReceivedContent(null);
      setLastQuestionContent(null);
      setScannerLiveStatus(null);
      lastAcceptedContentRef.current = null;
      lastServerCreatedAtRef.current = null;
      setSyncPausedByHost(false);
      setPairingNotice(null);
      setConnectionState(nextState);
      if (errorMessage) {
        setPairingError(errorMessage);
      }
    },
    [clearScheduledReconnect]
  );

  const applyIncomingLiveStatus = useCallback((incoming: ScannerLiveStatusState) => {
    setScannerLiveStatus((prev) => {
      // Preserve current phase & detail if event only toggles visibility ('status_toggle')
      const normalized: ScannerLiveStatusState =
        incoming.phase === 'idle' && !incoming.detail && prev
          ? {
              ...prev,
              visible: incoming.visible,
              updatedAt: incoming.updatedAt,
            }
          : {
              ...incoming,
              phase: incoming.phase === 'idle' && !incoming.detail && prev ? prev.phase : incoming.phase,
              detail: incoming.detail || prev?.detail || 'Ready · Scanning',
            };
      return shouldApplyIncomingLiveStatus(prev, normalized) ? normalized : prev;
    });
  }, []);

  const advanceWatermark = useCallback((serverCreatedAt?: string) => {
    if (!serverCreatedAt) return;
    const nextMs = Date.parse(serverCreatedAt);
    if (!Number.isFinite(nextMs)) return;
    const prevMs = lastServerCreatedAtRef.current ? Date.parse(lastServerCreatedAtRef.current) : NaN;
    if (!Number.isFinite(prevMs) || nextMs > prevMs) {
      lastServerCreatedAtRef.current = serverCreatedAt;
    }
  }, []);

  const applyReceivedContent = useCallback(
    (incoming: ReceivedStudyContent) => {
      if (!shouldAcceptIncomingContent(lastAcceptedContentRef.current, incoming)) {
        return;
      }
      lastAcceptedContentRef.current = incoming;
      advanceWatermark(incoming.serverCreatedAt);
      if (incoming.status === 'active') {
        setSyncPausedByHost(false);
      }
      const meta = parseCompanionContentMeta(incoming);
      if (meta.kind !== 'visibility-alert') {
        setLastQuestionContent(incoming);
        const { conciseAnswer, isUncertain } = formatConcisePreviewAnswer({
          id: incoming.id,
          fingerprint: '',
          question: incoming.question,
          options: incoming.options,
          correctOption: incoming.correctOption ?? 'N/A',
          answer: incoming.answer ?? '',
          explanation: incoming.explanation ?? '',
          confidence: incoming.confidence ?? 0,
          ambiguity: incoming.ambiguity,
          isIncomplete: incoming.isIncomplete || meta.kind === 'incomplete-answer',
          processingDurationMs: 0,
          timestamp: incoming.timestamp,
        });
        if (conciseAnswer) {
          applyIncomingLiveStatus({
            phase: 'answered',
            detail: `${isUncertain ? 'Possible: ' : 'Ans: '}${conciseAnswer}`.slice(0, 140),
            conciseAnswer,
            isUncertain,
            visible: true,
            updatedAt: incoming.serverCreatedAt || incoming.timestamp || new Date().toISOString(),
          });
        }
      }
      setReceivedContent(incoming);
    },
    [advanceWatermark, applyIncomingLiveStatus]
  );

  const runSessionCatchUp = useCallback(
    async (sessionId: string) => {
      const catchSeq = ++catchUpSeqRef.current;
      try {
        const records = await fetchSyncedStudyItemsSince(
          sessionId,
          lastServerCreatedAtRef.current,
          30
        );
        if (!mountedRef.current || catchSeq !== catchUpSeqRef.current) return;
        if (sessionRef.current?.sessionId !== sessionId || records.length === 0) return;

        const ordered = [...records].sort(compareStudyItemsChronologically);
        let latestWinner: ReceivedStudyContent | null = null;
        let latestQuestionWinner: ReceivedStudyContent | null = null;
        for (const rec of ordered) {
          const content = toReceivedStudyContent(rec);
          advanceWatermark(rec.createdAt);
          if (shouldAcceptIncomingContent(lastAcceptedContentRef.current, content)) {
            lastAcceptedContentRef.current = content;
            latestWinner = content;
            if (parseCompanionContentMeta(content).kind !== 'visibility-alert') {
              latestQuestionWinner = content;
            }
            syncDiagnostics.recordUpdateReceived(rec.id, 'fetch');
          }
        }
        if (latestQuestionWinner) {
          setLastQuestionContent(latestQuestionWinner);
        }
        if (latestWinner) {
          if (latestWinner.status === 'active') {
            setSyncPausedByHost(false);
          }
          setReceivedContent(latestWinner);
        }
      } catch {
        // Realtime subscription / validation handles auth or transient fetch failures
      }
    },
    [advanceWatermark]
  );

  const validateAndMaintainSession = useCallback(
    async (target: PairedDeviceSession): Promise<boolean> => {
      if (validationInFlightRef.current) {
        return validationInFlightRef.current;
      }

      const promise = (async () => {
        try {
          const validation = await pairingService.validateSession(target);
          if (!mountedRef.current || sessionRef.current?.deviceId !== target.deviceId) {
            return false;
          }

          if (validation.valid) {
            setSyncPausedByHost(
              validation.syncAuthorized === false || validation.sessionStatus === 'paused'
            );
            setInitError(null);
            if (
              validation.scannerLiveStatus ||
              typeof validation.scannerLiveVisible === 'boolean'
            ) {
              applyIncomingLiveStatus({
                phase: validation.scannerLiveStatus ?? 'scanning',
                detail: validation.scannerLiveDetail || 'Ready · Scanning',
                visible:
                  typeof validation.scannerLiveVisible === 'boolean'
                    ? validation.scannerLiveVisible
                    : true,
                updatedAt: validation.scannerLiveUpdatedAt || new Date().toISOString(),
              });
            }
            if (validation.expiresAt && validation.expiresAt !== target.expiresAt) {
              const refreshed: PairedDeviceSession = { ...target, expiresAt: validation.expiresAt };
              companionStorage.saveSession(refreshed);
              setSession(refreshed);
            }
            return true;
          }

          if (validation.reason === 'auth_required' || validation.reason === 'unauthenticated') {
            setNeedsAuth(true);
            setAuthReason('Authentication is required to restore your paired device session.');
            setConnectionState('auth-required');
            return false;
          }

          if (!validation.reason || TERMINAL_VALIDATION_REASONS.has(validation.reason)) {
            if (validation.reason === 'session_expired') {
              clearActiveSessionState(
                'expired',
                'Your paired study session expired. Enter a new pairing code.'
              );
            } else if (validation.reason === 'credential_mismatch') {
              clearActiveSessionState(
                'revoked',
                'Device credential verification failed. Please re-pair this browser.'
              );
            } else {
              clearActiveSessionState(
                'revoked',
                'This companion pairing was revoked. Generate and enter a new pairing code to reconnect.'
              );
            }
            return false;
          }

          return false;
        } catch (err: unknown) {
          if (!mountedRef.current) return false;
          if (err instanceof SupabaseSyncError && err.needsAuth) {
            setNeedsAuth(true);
            setAuthReason(err.message);
            setConnectionState('auth-required');
          } else {
            setInitError(
              err instanceof Error ? err.message : 'Unable to verify saved pairing session.'
            );
          }
          return false;
        }
      })().finally(() => {
        validationInFlightRef.current = null;
      });

      validationInFlightRef.current = promise;
      return promise;
    },
    [applyIncomingLiveStatus, clearActiveSessionState]
  );

  const initializeCompanion = useCallback(async () => {
    const seq = ++initSeqRef.current;
    const isStale = () => !mountedRef.current || seq !== initSeqRef.current;

    setConnectionState('initializing');
    setInitError(null);
    setNeedsAuth(false);
    setAuthReason(null);

    const config = getSupabaseConfigStatus();
    if (!config.configured) {
      if (isStale()) return;
      setInitError(config.error || 'Supabase client is not configured.');
      setConnectionState('error');
      return;
    }

    try {
      initializeSupabaseClient();
    } catch (err: unknown) {
      if (isStale()) return;
      setInitError(err instanceof Error ? err.message : 'Failed to initialize Supabase client.');
      setConnectionState('error');
      return;
    }

    const stored = companionStorage.loadSession();

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (isStale()) return;
      if (stored) {
        setSession(stored);
      }
      setConnectionState('offline');
      syncDiagnostics.recordReconnectionStatus('offline', 'Browser is offline.');
      return;
    }

    const auth = await ensureAuthenticatedSession();
    if (isStale()) return;

    if (!auth.userId) {
      if (stored) {
        setSession(stored);
      }
      if (auth.needsManualSignIn) {
        setNeedsAuth(true);
        setAuthReason(auth.error);
        setConnectionState('auth-required');
      } else {
        setInitError(auth.error || 'Unable to establish Supabase session.');
        setConnectionState('error');
      }
      return;
    }

    if (!stored) {
      setSession(null);
      setConnectionState('disconnected');
      return;
    }

    try {
      const validation = await pairingService.validateSession(stored);
      if (isStale()) return;

      if (validation.valid) {
        const syncedSession =
          validation.expiresAt && validation.expiresAt !== stored.expiresAt
            ? { ...stored, expiresAt: validation.expiresAt }
            : stored;
        if (syncedSession !== stored) {
          companionStorage.saveSession(syncedSession);
        }
        setSession(syncedSession);
        setSyncPausedByHost(
          validation.syncAuthorized === false || validation.sessionStatus === 'paused'
        );
        if (
          validation.scannerLiveStatus ||
          typeof validation.scannerLiveVisible === 'boolean'
        ) {
          applyIncomingLiveStatus({
            phase: validation.scannerLiveStatus ?? 'scanning',
            detail: validation.scannerLiveDetail || 'Ready · Scanning',
            visible:
              typeof validation.scannerLiveVisible === 'boolean'
                ? validation.scannerLiveVisible
                : true,
            updatedAt: validation.scannerLiveUpdatedAt || new Date().toISOString(),
          });
        }
        setConnectionState('pairing');
      } else if (validation.reason === 'auth_required' || validation.reason === 'unauthenticated') {
        setSession(stored);
        setNeedsAuth(true);
        setAuthReason('Authentication is required to restore your paired device session.');
        setConnectionState('auth-required');
      } else if (!validation.reason || TERMINAL_VALIDATION_REASONS.has(validation.reason)) {
        if (validation.reason === 'session_expired') {
          clearActiveSessionState(
            'expired',
            'Your previous paired study session expired. Enter a new pairing code.'
          );
        } else if (
          validation.reason === 'session_revoked' ||
          validation.reason === 'device_revoked'
        ) {
          clearActiveSessionState(
            'revoked',
            'This companion pairing was revoked. Generate and enter a new pairing code to reconnect.'
          );
        } else if (validation.reason === 'credential_mismatch') {
          clearActiveSessionState(
            'revoked',
            'Device credential verification failed. Please re-pair this browser.'
          );
        } else {
          clearActiveSessionState('disconnected');
        }
      } else {
        setSession(stored);
        setInitError('Unable to verify saved pairing session. Retrying automatically...');
        setConnectionState('error');
      }
    } catch (err: unknown) {
      if (isStale()) return;
      setSession(stored);
      if (err instanceof SupabaseSyncError && err.needsAuth) {
        setNeedsAuth(true);
        setAuthReason(err.message);
        setConnectionState('auth-required');
      } else {
        setInitError(err instanceof Error ? err.message : 'Failed to verify saved pairing session.');
        setConnectionState('error');
        // Retry automatically if there is a saved session after transient network interruption
        if (stored && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
          clearScheduledReconnect();
          reconnectTimerRef.current = window.setTimeout(() => {
            reconnectTimerRef.current = null;
            if (mountedRef.current) {
              void initializeCompanion();
            }
          }, RECONNECT_BASE_DELAY_MS * 2);
        }
      }
    }
  }, [clearActiveSessionState, clearScheduledReconnect]);

  useEffect(() => {
    void initializeCompanion();
  }, [initializeCompanion]);

  useEffect(() => {
    const triggerSessionRecovery = (reason: string) => {
      const active = sessionRef.current;
      if (!active) {
        if (connectionStateRef.current === 'offline' || connectionStateRef.current === 'error') {
          void initializeCompanion();
        }
        return;
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setConnectionState('offline');
        return;
      }

      reconnectAttemptRef.current = 0;
      clearScheduledReconnect();
      setConnectionState((prev) => (prev === 'connected' ? prev : 'pairing'));
      syncDiagnostics.recordReconnectionStatus('reconnecting', reason, 1);

      void validateAndMaintainSession(active).then((stillValid) => {
        if (!mountedRef.current || !stillValid) return;
        if (connectionStateRef.current !== 'connected') {
          setReconnectNonce((n) => n + 1);
        } else {
          void runSessionCatchUp(active.sessionId);
        }
      });
    };

    const handleOnline = () => {
      triggerSessionRecovery('Network restored; validating session...');
    };

    const handleOffline = () => {
      clearScheduledReconnect();
      setConnectionState('offline');
      syncDiagnostics.recordReconnectionStatus('offline', 'Network disconnected.');
    };

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        const state = connectionStateRef.current;
        if (state !== 'initializing' && state !== 'revoked' && state !== 'expired') {
          triggerSessionRecovery('Tab resumed; verifying pairing & catching up...');
        }
      }
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, [
    clearScheduledReconnect,
    initializeCompanion,
    runSessionCatchUp,
    validateAndMaintainSession,
  ]);

  // Do not wipe stored pairing locally on expiresAt clock elapsed: Supabase auto-renews
  // non-revoked sessions across extended inactivity and offline periods during validation.

  useEffect(() => {
    if (!session?.sessionId || !session?.deviceId) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setConnectionState('offline');
      syncDiagnostics.recordReconnectionStatus('offline', 'Waiting for network before subscribing.');
      return;
    }

    let active = true;
    const activeSession = session;

    // Kick off initial catch-up without blocking Realtime; chronological comparator prevents stale overwrites
    void runSessionCatchUp(activeSession.sessionId);

    const scheduleResilientReconnect = (reason: string) => {
      if (!active || !sessionRef.current) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setConnectionState('offline');
        return;
      }

      const nextAttempt = reconnectAttemptRef.current + 1;
      reconnectAttemptRef.current = nextAttempt;
      const exp = Math.min(nextAttempt - 1, 5);
      const delayMs = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * Math.pow(2, exp));

      syncDiagnostics.recordReconnectionStatus(
        'reconnecting',
        `Scheduling reconnect attempt ${nextAttempt} in ${Math.round(delayMs / 1000)}s (${reason})...`,
        nextAttempt
      );

      clearScheduledReconnect();
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        if (!active || !sessionRef.current) return;
        const current = sessionRef.current;
        void validateAndMaintainSession(current).then((valid) => {
          if (!active || !valid) return;
          setReconnectNonce((n) => n + 1);
        });
      }, delayMs);
    };

    const heartbeatTimer = window.setInterval(() => {
      if (!active || !sessionRef.current) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      void validateAndMaintainSession(sessionRef.current);
    }, VALIDATION_HEARTBEAT_MS);

    const unsubscribe = subscribeToAuthorizedStudySession(
      { sessionId: activeSession.sessionId, deviceId: activeSession.deviceId },
      {
        onContent: (content) => {
          if (!active) return;
          applyReceivedContent(content);
        },
        onLiveStatusChange: (live) => {
          if (!active) return;
          applyIncomingLiveStatus(live);
        },
        onSubscribed: () => {
          if (!active) return;
          // Catch up any items inserted during channel handshake or brief reconnect gap
          void runSessionCatchUp(activeSession.sessionId);
        },
        onResumed: () => {
          if (!active) return;
          setSyncPausedByHost(false);
          void runSessionCatchUp(activeSession.sessionId);
        },
        onStatusChange: (status, detail) => {
          if (!active) return;
          setConnectionState(status);
          if (status === 'connected') {
            const wasReconnecting = reconnectAttemptRef.current > 0;
            reconnectAttemptRef.current = 0;
            clearScheduledReconnect();
            syncDiagnostics.recordReconnectionStatus(
              wasReconnecting ? 'recovered' : 'stable',
              wasReconnecting ? 'Realtime subscription recovered.' : 'Realtime connection active.'
            );
            setInitError(null);
          } else if (status === 'error') {
            if (detail) setInitError(detail);
            scheduleResilientReconnect(detail || 'channel error');
          } else if (status === 'disconnected') {
            scheduleResilientReconnect('channel closed');
          }
        },
        onPaused: () => {
          if (active) setSyncPausedByHost(true);
        },
        onExpired: () => {
          if (!active) return;
          clearActiveSessionState('expired', 'This paired study session has expired.');
        },
        onRevoked: (reason) => {
          if (!active) return;
          clearActiveSessionState('revoked', reason || 'This companion pairing was revoked.');
        },
      }
    );

    const unsubscribeBroadcast = subscribeLiveStatusChannel(activeSession.sessionId, {
      onScannerStatus: (live) => {
        if (!active) return;
        applyIncomingLiveStatus(live);
      },
      onToggleChange: (visible, updatedAt) => {
        if (!active) return;
        applyIncomingLiveStatus({
          phase: 'idle',
          detail: '',
          visible,
          updatedAt,
        });
      },
    });

    return () => {
      active = false;
      window.clearInterval(heartbeatTimer);
      clearScheduledReconnect();
      unsubscribeBroadcast();
      unsubscribe();
    };
  }, [
    session?.sessionId,
    session?.deviceId,
    reconnectNonce,
    applyIncomingLiveStatus,
    applyReceivedContent,
    clearActiveSessionState,
    clearScheduledReconnect,
    runSessionCatchUp,
    validateAndMaintainSession,
  ]);

  const handlePair = async (code: string, deviceName?: string) => {
    setIsPairing(true);
    setPairingError(null);
    setPairingNotice(null);
    setInitError(null);
    setConnectionState('pairing');
    reconnectAttemptRef.current = 0;
    clearScheduledReconnect();

    try {
      const newSession = await pairingService.pairDevice(code, deviceName);
      companionStorage.saveSession(newSession);
      lastAcceptedContentRef.current = null;
      lastServerCreatedAtRef.current = null;
      setReceivedContent(null);
      setLastQuestionContent(null);
      setSyncPausedByHost(false);
      setSession(newSession);
      setPairingNotice(
        `Pairing confirmed for ${newSession.deviceName}. Connecting to real-time sync...`
      );
    } catch (err: unknown) {
      if (err instanceof SupabaseSyncError && err.needsAuth) {
        setNeedsAuth(true);
        setAuthReason(err.message);
        setConnectionState('auth-required');
      } else {
        setPairingError(
          err instanceof Error ? err.message : 'Pairing failed. Please check the pairing code.'
        );
        setConnectionState('error');
      }
    } finally {
      setIsPairing(false);
    }
  };

  const handleDisconnect = async () => {
    const activeSession = session;
    clearActiveSessionState('disconnected');

    if (activeSession) {
      await pairingService
        .revokeSession(activeSession.sessionId, activeSession.deviceId)
        .catch(() => undefined);
    }
  };

  const handleToggleLiveStatus = useCallback(
    (nextVisible: boolean) => {
      const updatedAt = new Date().toISOString();
      setScannerLiveStatus((prev) => ({
        phase: prev?.phase ?? 'scanning',
        detail: prev?.detail || 'Ready · Scanning',
        visible: nextVisible,
        conciseAnswer: prev?.conciseAnswer,
        isUncertain: prev?.isUncertain,
        updatedAt,
      }));
      if (session?.sessionId) {
        void syncLiveStatusToggleBidirectional({
          sessionId: session.sessionId,
          visible: nextVisible,
          deviceId: session.deviceId,
          deviceCredential: session.deviceCredential,
        });
      }
    },
    [session?.deviceCredential, session?.deviceId, session?.sessionId]
  );

  const scaleSpec = FONT_SCALE_SPECS[fontScale];
  const scaleIndex = FONT_SCALE_ORDER.indexOf(fontScale);
  const isMinScale = scaleIndex <= 0;
  const isMaxScale = scaleIndex >= FONT_SCALE_ORDER.length - 1;

  return (
    <div
      data-companion-theme={theme}
      className={`${
        theme === 'dark' ? 'dark bg-[#09090B] text-[#FAFAFA]' : 'bg-white text-[#09090B]'
      } min-h-screen flex flex-col overflow-x-clip`}
    >
      <main className="flex-1 max-w-3xl w-full mx-auto px-2.5 sm:px-6 lg:px-8 py-2.5 sm:py-5 space-y-2.5 sm:space-y-4 pb-safe">
        {/* Reader Display Controls: Theme & Adjustable Font Size */}
        <section
          aria-label="Display preferences"
          className="rounded-xl border border-[#CBD5E1] dark:border-[#3F3F46] bg-[#F8FAFC] dark:bg-[#141417] px-2.5 py-1.5 flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="hidden sm:inline text-xs font-semibold text-[#09090B] dark:text-[#FAFAFA] mr-1">
              Text Size
            </span>
            <div
              role="group"
              aria-label="Adjust text size"
              className="inline-flex items-center rounded-lg border border-[#94A3B8] dark:border-[#52525B] bg-white dark:bg-[#09090B] overflow-hidden"
            >
              <button
                type="button"
                onClick={() => handleStepFontScale(-1)}
                disabled={isMinScale}
                aria-label="Decrease text size"
                className="min-h-[38px] min-w-[38px] px-2 inline-flex items-center justify-center text-xs font-bold text-[#09090B] dark:text-[#FAFAFA] hover:bg-[#F1F5F9] dark:hover:bg-[#27272A] disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#3730A3] dark:focus-visible:ring-[#A5B4FC]"
              >
                A−
              </button>
              <span
                aria-live="polite"
                className="px-2 text-xs font-semibold text-[#27272A] dark:text-[#E4E4E7] border-x border-[#CBD5E1] dark:border-[#3F3F46] tabular-nums whitespace-nowrap"
              >
                {scaleSpec.label}
              </span>
              <button
                type="button"
                onClick={() => handleStepFontScale(1)}
                disabled={isMaxScale}
                aria-label="Increase text size"
                className="min-h-[38px] min-w-[38px] px-2 inline-flex items-center justify-center text-xs font-bold text-[#09090B] dark:text-[#FAFAFA] hover:bg-[#F1F5F9] dark:hover:bg-[#27272A] disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#3730A3] dark:focus-visible:ring-[#A5B4FC]"
              >
                A+
              </button>
            </div>
          </div>

          <button
            type="button"
            aria-pressed={theme === 'dark'}
            aria-label={
              theme === 'dark'
                ? 'Switch to high-contrast light theme'
                : 'Switch to high-contrast dark theme'
            }
            onClick={handleToggleTheme}
            className="min-h-[38px] inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-[#94A3B8] dark:border-[#52525B] bg-white dark:bg-[#09090B] hover:bg-[#F1F5F9] dark:hover:bg-[#27272A] text-xs font-semibold text-[#09090B] dark:text-[#FAFAFA] transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3730A3] dark:focus-visible:ring-[#A5B4FC]"
          >
            {theme === 'dark' ? (
              <>
                <Sun className="w-3.5 h-3.5 text-[#FCD34D] shrink-0" aria-hidden="true" />
                <span>Light</span>
              </>
            ) : (
              <>
                <Moon className="w-3.5 h-3.5 text-[#3730A3] shrink-0" aria-hidden="true" />
                <span>Dark</span>
              </>
            )}
          </button>
        </section>

        {connectionState === 'initializing' && (
          <section
            aria-live="polite"
            className="rounded-xl border border-[#CBD5E1] dark:border-[#3F3F46] bg-[#F8FAFC] dark:bg-[#141417] p-5 text-center space-y-2"
          >
            <Loader2
              className="w-5 h-5 animate-spin text-[#3730A3] dark:text-[#A5B4FC] mx-auto"
              aria-hidden="true"
            />
            <div className="space-y-1">
              <h1 className="font-display text-sm sm:text-base font-bold text-[#09090B] dark:text-[#FAFAFA]">
                Initializing Study Companion
              </h1>
              <p className="text-xs text-[#27272A] dark:text-[#D4D4D8]">
                Checking saved device credentials...
              </p>
            </div>
          </section>
        )}

        {initError && connectionState !== 'initializing' && (
          <div
            role="alert"
            className="rounded-xl border border-[#E11D48] dark:border-[#FB7185] bg-[#FFF1F2] dark:bg-[#2C0B14] p-3 flex flex-wrap items-center justify-between gap-2.5"
          >
            <div className="flex items-start gap-2 text-xs font-medium text-[#881337] dark:text-[#FECDD3] leading-relaxed min-w-0 flex-1">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span className="break-words">{initError}</span>
            </div>
            <button
              type="button"
              onClick={() => void initializeCompanion()}
              className="min-h-[38px] shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#E11D48] dark:border-[#FB7185] bg-white dark:bg-[#09090B] hover:bg-[#FFE4E6] dark:hover:bg-[#3F121D] text-xs font-semibold text-[#881337] dark:text-[#FECDD3] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E11D48]"
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Retry</span>
            </button>
          </div>
        )}

        {connectionState !== 'initializing' && needsAuth && (
          <SupabaseAuthPanel
            reason={authReason}
            onAuthenticated={() => void initializeCompanion()}
          />
        )}

        {connectionState !== 'initializing' && !needsAuth && !session && (
          <PairingForm
            onPair={handlePair}
            isPairing={isPairing}
            disabled={Boolean(initError)}
            error={pairingError}
            fontScale={fontScale}
          />
        )}

        {connectionState !== 'initializing' && session && (
          <div className="space-y-2.5 sm:space-y-4">
            {pairingNotice && connectionState === 'connected' && (
              <div
                role="status"
                className="rounded-lg border border-[#059669] dark:border-[#10B981] bg-[#ECFDF5] dark:bg-[#052E16] px-3 py-2 flex items-center gap-2 text-xs font-medium text-[#065F46] dark:text-[#A7F3D0]"
              >
                <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words">
                  Paired (<span className="font-mono font-bold">{session.pairingCode}</span>) · Auto-reconnect enabled
                </span>
              </div>
            )}

            <section
              aria-label="Paired device information"
              className="rounded-xl border border-[#CBD5E1] dark:border-[#3F3F46] bg-[#F8FAFC] dark:bg-[#141417] px-3 py-2 flex items-center justify-between gap-2"
            >
              <div className="flex items-center gap-2 min-w-0">
                <div className="w-8 h-8 rounded-lg bg-white dark:bg-[#09090B] border border-[#CBD5E1] dark:border-[#3F3F46] flex items-center justify-center text-[#065F46] dark:text-[#6EE7B7] shrink-0">
                  <ShieldCheck className="w-4 h-4" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <h1 className="font-display text-xs sm:text-sm font-bold text-[#09090B] dark:text-[#FAFAFA] truncate">
                    {session.deviceName}
                  </h1>
                  <p className="text-[11px] text-[#27272A] dark:text-[#D4D4D8] font-mono-tabular truncate">
                    Code {session.pairingCode} · Device ID {session.deviceId.slice(0, 8)}
                  </p>
                </div>
              </div>
              <div className="text-right shrink-0">
                <p className="text-[10px] font-medium text-[#3F3F46] dark:text-[#D4D4D8]">Paired</p>
                <p className="text-xs font-semibold text-[#09090B] dark:text-[#FAFAFA] tabular-nums">
                  {new Date(session.pairedAt).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </p>
              </div>
            </section>

            <LiveScannerStatusBanner
              liveStatus={scannerLiveStatus}
              connectionState={connectionState}
              onToggleVisible={handleToggleLiveStatus}
            />

            {(() => {
              const meta = receivedContent ? parseCompanionContentMeta(receivedContent) : null;
              const timerItem =
                receivedContent && meta?.kind !== 'visibility-alert'
                  ? receivedContent
                  : lastQuestionContent;
              const sortedOpts = timerItem ? sortOptionsChronologically(timerItem.options) : [];
              const fp = timerItem
                ? computeContentFingerprint(
                    timerItem.question,
                    sortedOpts.length > 0 ? sortedOpts : timerItem.options
                  )
                : '';
              return (
                <SolvingTimer
                  compact
                  questionText={timerItem?.question ?? ''}
                  optionsCount={sortedOpts.length || timerItem?.options.length || 4}
                  questionFingerprint={fp}
                  initialDurationSeconds={timerItem?.estimatedDurationSeconds}
                  countdownStartedAt={timerItem?.countdownStartedAt}
                />
              );
            })()}

            {syncPausedByHost && (
              <div
                role="status"
                className="rounded-lg border border-[#D97706] dark:border-[#F59E0B] bg-[#FFFBEB] dark:bg-[#291A03] px-3 py-2 text-xs font-medium text-[#78350F] dark:text-[#FDE68A]"
              >
                Study synchronization is currently paused by the host session.
              </div>
            )}

            <ReceivedContentCard
              content={receivedContent}
              connectionState={connectionState}
              fontScale={fontScale}
              hideSolvingTimer
            />
          </div>
        )}

        <DevSupabaseConnectionPanel />
      </main>

      <footer className="border-t border-[#CBD5E1] dark:border-[#3F3F46] bg-white/95 dark:bg-[#09090B]/95 backdrop-blur-md">
        <div className="max-w-3xl mx-auto px-2.5 sm:px-6 lg:px-8 py-2 flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={onReturnHome}
            aria-label="Study Companion, return to main scanner"
            className="min-h-[38px] inline-flex items-center gap-2 text-left rounded-lg px-1.5 -ml-1.5 hover:bg-[#F8FAFC] dark:hover:bg-[#18181B] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3730A3] dark:focus-visible:ring-[#A5B4FC] shrink-0"
          >
            <span className="w-7 h-7 rounded-md bg-[#3730A3] dark:bg-[#A5B4FC] text-white dark:text-[#09090B] flex items-center justify-center shrink-0">
              <ScanLine className="w-3.5 h-3.5" aria-hidden="true" />
            </span>
            <span className="font-display text-xs sm:text-sm font-bold tracking-tight text-[#09090B] dark:text-[#FAFAFA] whitespace-nowrap">
              Study Companion
            </span>
          </button>

          <div className="flex items-center gap-2 min-w-0">
            <ConnectionStatusBadge state={connectionState} />

            {session && (
              <button
                type="button"
                onClick={() => void handleDisconnect()}
                className="min-h-[38px] inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-[#94A3B8] dark:border-[#52525B] bg-white dark:bg-[#141417] hover:bg-[#F1F5F9] dark:hover:bg-[#27272A] text-xs font-semibold text-[#09090B] dark:text-[#FAFAFA] transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3730A3] dark:focus-visible:ring-[#A5B4FC]"
              >
                <LogOut className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>Disconnect</span>
              </button>
            )}
          </div>
        </div>
      </footer>
    </div>
  );
}
