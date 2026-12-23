import type { RealtimeChannel } from '@supabase/supabase-js';
import type { CompanionConnectionState, ReceivedStudyContent } from '../../types/companion';
import {
  normalizeScannerLivePhase,
  type ScannerLiveStatusState,
} from '../../utils/scannerLiveStatus';
import { syncDiagnostics } from '../companion/syncDiagnostics';
import { SessionSyncQueue } from '../companion/syncSequencer';
import { getSupabaseClient } from './supabaseClient';
import {
  mapSyncedStudyItemRow,
  normalizePairingCode,
  publishStudySessionLiveStatus,
  publishSyncedStudyItem,
  toReceivedStudyContent,
  updateCompanionLiveStatusToggle,
} from './studySyncRepository';

export { normalizePairingCode };

export function getChannelNameForPairingCode(code: string): string {
  const normalized = normalizePairingCode(code);
  return `study_companion_${normalized.toLowerCase()}`;
}

export function getChannelNameForSession(sessionId: string): string {
  return `study_session_${sessionId}`;
}

export function getLiveStatusChannelName(sessionId: string): string {
  return `study_live_status_${sessionId}`;
}

export interface CompanionSubscriptionCallbacks {
  onContent: (content: ReceivedStudyContent) => void;
  onStatusChange: (state: CompanionConnectionState, detail?: string) => void;
  onLiveStatusChange?: (liveStatus: ScannerLiveStatusState) => void;
  onSubscribed?: () => void;
  onResumed?: () => void;
  onRevoked?: (reason?: string) => void;
  onExpired?: () => void;
  onPaused?: () => void;
}

let activeReceiverChannel: RealtimeChannel | null = null;
let receiverSubscriptionSeq = 0;
let receiverLifecycleChain: Promise<void> = Promise.resolve();

let activeHostChannel: RealtimeChannel | null = null;
let hostSubscriptionSeq = 0;
let hostLifecycleChain: Promise<void> = Promise.resolve();

const hostSyncQueue = new SessionSyncQueue({
  publishFn: (sessionId, content) => publishSyncedStudyItem(sessionId, content),
});

function serializeReceiverLifecycle(task: () => Promise<void>): Promise<void> {
  const next = receiverLifecycleChain.then(task, task);
  receiverLifecycleChain = next.catch(() => undefined);
  return next;
}

function serializeHostLifecycle(task: () => Promise<void>): Promise<void> {
  const next = hostLifecycleChain.then(task, task);
  hostLifecycleChain = next.catch(() => undefined);
  return next;
}

/**
 * Subscribes an authenticated, paired companion device to RLS-enforced Postgres Changes
 * for its authorized study session with serialized channel lifecycle cleanup.
 */
export function subscribeToAuthorizedStudySession(
  params: { sessionId: string; deviceId: string },
  callbacks: CompanionSubscriptionCallbacks
): () => void {
  const supabase = getSupabaseClient();
  const seq = ++receiverSubscriptionSeq;

  let disposed = false;
  const seenItemKeys = new Set<string>();
  let channel: RealtimeChannel | null = null;
  const baseChannelName = getChannelNameForSession(params.sessionId);

  callbacks.onStatusChange('pairing');
  syncDiagnostics.recordSubscriptionStatus('companion', 'subscribing', baseChannelName);

  const setup = () =>
    serializeReceiverLifecycle(async () => {
      if (activeReceiverChannel) {
        const stale = activeReceiverChannel;
        activeReceiverChannel = null;
        await supabase.removeChannel(stale).catch(() => undefined);
      }
      if (disposed || seq !== receiverSubscriptionSeq) return;

      const { data } = await supabase.auth.getSession();
      if (disposed || seq !== receiverSubscriptionSeq) return;

      if (data.session?.access_token) {
        await supabase.realtime.setAuth(data.session.access_token);
      }
      if (disposed || seq !== receiverSubscriptionSeq) return;

      const channelName = `${baseChannelName}_${seq}`;
      const nextChannel = supabase.channel(channelName);
      channel = nextChannel;
      activeReceiverChannel = nextChannel;

      nextChannel
        .on(
          'postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'synced_study_items',
            filter: `session_id=eq.${params.sessionId}`,
          },
          (payload) => {
            if (disposed || seq !== receiverSubscriptionSeq) return;
            if (!payload?.new || typeof payload.new !== 'object') return;
            if (payload.eventType !== 'INSERT' && payload.eventType !== 'UPDATE') return;

            const mapped = mapSyncedStudyItemRow(
              payload.new as Parameters<typeof mapSyncedStudyItemRow>[0]
            );
            const dedupKey = `${payload.eventType}:${mapped.id}:${mapped.clientItemId}:${mapped.createdAt}:${mapped.question}:${mapped.answer ?? ''}:${mapped.correctOption ?? ''}:${mapped.status}`;
            if (seenItemKeys.has(dedupKey)) return;
            seenItemKeys.add(dedupKey);
            if (seenItemKeys.size > 150) {
              const first = seenItemKeys.values().next().value;
              if (first) seenItemKeys.delete(first);
            }

            const content = toReceivedStudyContent(mapped);
            syncDiagnostics.recordUpdateReceived(mapped.id, 'realtime');
            callbacks.onContent(content);
          }
        )
        .on(
          'postgres_changes',
          {
            event: 'UPDATE',
            schema: 'public',
            table: 'study_sessions',
            filter: `id=eq.${params.sessionId}`,
          },
          (payload) => {
            if (disposed || seq !== receiverSubscriptionSeq) return;
            const updated = payload?.new as
              | {
                  status?: string;
                  sync_authorized?: boolean;
                  revoked_at?: string | null;
                  scanner_live_status?: string | null;
                  scanner_live_detail?: string | null;
                  scanner_live_visible?: boolean | null;
                  scanner_live_updated_at?: string | null;
                }
              | undefined;
            if (!updated) return;

            if (updated.status === 'expired') {
              callbacks.onExpired?.();
              callbacks.onStatusChange('expired');
            } else if (updated.revoked_at || updated.status === 'revoked') {
              callbacks.onRevoked?.('Host ended the study session.');
              callbacks.onStatusChange('revoked');
            } else if (updated.status === 'paused' || updated.sync_authorized === false) {
              callbacks.onPaused?.();
            } else if (updated.status === 'active' && updated.sync_authorized === true) {
              callbacks.onResumed?.();
              callbacks.onStatusChange(
                typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'connected'
              );
            }

            if (
              typeof updated.scanner_live_status === 'string' ||
              typeof updated.scanner_live_detail === 'string' ||
              typeof updated.scanner_live_visible === 'boolean'
            ) {
              callbacks.onLiveStatusChange?.({
                phase: normalizeScannerLivePhase(updated.scanner_live_status),
                detail: (updated.scanner_live_detail || '').trim() || 'Ready · Scanning',
                visible:
                  typeof updated.scanner_live_visible === 'boolean'
                    ? updated.scanner_live_visible
                    : true,
                updatedAt: updated.scanner_live_updated_at || new Date().toISOString(),
              });
            }
          }
        )
        .on(
          'broadcast',
          { event: 'scanner_status' },
          (msg) => {
            if (disposed || seq !== receiverSubscriptionSeq) return;
            const p = msg?.payload as Partial<ScannerLiveStatusState> | undefined;
            if (!p || typeof p.detail !== 'string') return;
            callbacks.onLiveStatusChange?.({
              phase: normalizeScannerLivePhase(p.phase),
              detail: p.detail,
              visible: typeof p.visible === 'boolean' ? p.visible : true,
              updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : new Date().toISOString(),
              conciseAnswer: typeof p.conciseAnswer === 'string' ? p.conciseAnswer : undefined,
              isUncertain: typeof p.isUncertain === 'boolean' ? p.isUncertain : undefined,
            });
          }
        )
        .on(
          'broadcast',
          { event: 'status_toggle' },
          (msg) => {
            if (disposed || seq !== receiverSubscriptionSeq) return;
            const p = msg?.payload as { visible?: boolean; updatedAt?: string } | undefined;
            if (!p || typeof p.visible !== 'boolean') return;
            callbacks.onLiveStatusChange?.({
              phase: 'idle',
              detail: '',
              visible: p.visible,
              updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : new Date().toISOString(),
            });
          }
        )
        .on(
          'postgres_changes',
          {
            event: 'UPDATE',
            schema: 'public',
            table: 'paired_devices',
            filter: `id=eq.${params.deviceId}`,
          },
          (payload) => {
            if (disposed || seq !== receiverSubscriptionSeq) return;
            const updated = payload?.new as { revoked_at?: string | null } | undefined;
            if (updated?.revoked_at) {
              callbacks.onRevoked?.('This device pairing was revoked by the host.');
              callbacks.onStatusChange('revoked');
            }
          }
        )
        .subscribe((status, err) => {
          if (disposed || seq !== receiverSubscriptionSeq) return;
          if (status === 'SUBSCRIBED') {
            const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
            syncDiagnostics.recordSubscriptionStatus('companion', 'established', baseChannelName);
            callbacks.onStatusChange(isOffline ? 'offline' : 'connected');
            callbacks.onSubscribed?.();
          } else if (status === 'TIMED_OUT' || status === 'CHANNEL_ERROR') {
            const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
            const msg = err?.message || 'Realtime subscription error.';
            syncDiagnostics.recordSubscriptionStatus('companion', 'error', baseChannelName, msg);
            callbacks.onStatusChange(isOffline ? 'offline' : 'error', msg);
          } else if (status === 'CLOSED') {
            const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
            syncDiagnostics.recordSubscriptionStatus('companion', 'closed', baseChannelName);
            callbacks.onStatusChange(isOffline ? 'offline' : 'disconnected');
          }
        });
    });

  void setup();

  return () => {
    disposed = true;
    void serializeReceiverLifecycle(async () => {
      if (channel) {
        const toRemove = channel;
        channel = null;
        if (activeReceiverChannel === toRemove) {
          activeReceiverChannel = null;
        }
        await supabase.removeChannel(toRemove).catch(() => undefined);
      }
    });
  };
}

/**
 * Subscribes the host scanner to live paired_devices and study_sessions changes
 * for its active study session with serialized channel cleanup.
 */
export function subscribeToHostSessionDevices(
  sessionId: string,
  onDevicesChanged: (reason?: 'devices' | 'session' | 'subscribed') => void,
  onConnectionChange?: (connected: boolean, status?: 'connecting' | 'connected' | 'error' | 'closed') => void
): () => void {
  const supabase = getSupabaseClient();
  const seq = ++hostSubscriptionSeq;

  let disposed = false;
  let channel: RealtimeChannel | null = null;
  const hostChannelBase = `host_devices_${sessionId}`;

  syncDiagnostics.recordSubscriptionStatus('host', 'subscribing', hostChannelBase);
  onConnectionChange?.(false, 'connecting');

  const setup = () =>
    serializeHostLifecycle(async () => {
      if (activeHostChannel) {
        const stale = activeHostChannel;
        activeHostChannel = null;
        await supabase.removeChannel(stale).catch(() => undefined);
      }
      if (disposed || seq !== hostSubscriptionSeq) return;

      const { data } = await supabase.auth.getSession();
      if (disposed || seq !== hostSubscriptionSeq) return;
      if (data.session?.access_token) {
        await supabase.realtime.setAuth(data.session.access_token);
      }
      if (disposed || seq !== hostSubscriptionSeq) return;

      const nextChannel = supabase
        .channel(`${hostChannelBase}_${seq}`)
        .on(
          'postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'paired_devices',
            filter: `session_id=eq.${sessionId}`,
          },
          () => {
            if (!disposed && seq === hostSubscriptionSeq) {
              onDevicesChanged('devices');
            }
          }
        )
        .on(
          'postgres_changes',
          {
            event: 'UPDATE',
            schema: 'public',
            table: 'study_sessions',
            filter: `id=eq.${sessionId}`,
          },
          (payload) => {
            if (!disposed && seq === hostSubscriptionSeq) {
              onDevicesChanged('session');
              const updated = payload?.new as { scanner_live_visible?: boolean | null } | undefined;
              if (typeof updated?.scanner_live_visible === 'boolean') {
                notifyHostToggleListeners(sessionId, updated.scanner_live_visible);
              }
            }
          }
        )
        .on(
          'broadcast',
          { event: 'status_toggle' },
          (msg) => {
            if (disposed || seq !== hostSubscriptionSeq) return;
            const p = msg?.payload as { visible?: boolean } | undefined;
            if (typeof p?.visible === 'boolean') {
              notifyHostToggleListeners(sessionId, p.visible);
            }
          }
        )
        .subscribe((status, err) => {
          if (disposed || seq !== hostSubscriptionSeq) return;
          if (status === 'SUBSCRIBED') {
            const isOnline = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
            syncDiagnostics.recordSubscriptionStatus('host', 'established', hostChannelBase);
            onConnectionChange?.(isOnline, 'connected');
            onDevicesChanged('subscribed');
            void hostSyncQueue.flush();
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            syncDiagnostics.recordSubscriptionStatus(
              'host',
              'error',
              hostChannelBase,
              err?.message || 'Host channel error'
            );
            onConnectionChange?.(false, 'error');
          } else if (status === 'CLOSED') {
            syncDiagnostics.recordSubscriptionStatus('host', 'closed', hostChannelBase);
            onConnectionChange?.(false, 'closed');
          }
        });

      channel = nextChannel;
      activeHostChannel = nextChannel;
    });

  void setup();

  return () => {
    disposed = true;
    void serializeHostLifecycle(async () => {
      if (channel) {
        const toRemove = channel;
        channel = null;
        if (activeHostChannel === toRemove) {
          activeHostChannel = null;
        }
        await supabase.removeChannel(toRemove).catch(() => undefined);
      }
    });
  };
}

/**
 * Enqueues a study item or visibility alert into the serialized FIFO sync queue
 * so all Host -> Supabase writes arrive in exact chronological order without races.
 */
export function enqueueStudyContentToAuthorizedSession(
  sessionId: string,
  content: ReceivedStudyContent,
  options?: {
    silent?: boolean;
    onSuccess?: () => void;
    onError?: (err: unknown) => void;
  }
): number {
  return hostSyncQueue.enqueue({
    sessionId,
    content,
    silent: options?.silent,
    onSuccess: options?.onSuccess,
    onError: options?.onError,
  });
}

export function flushCompanionSyncQueue(): Promise<void> {
  return hostSyncQueue.flush();
}

export function clearCompanionSyncQueue(sessionId?: string): void {
  hostSyncQueue.clearSession(sessionId);
}

export function subscribeCompanionSyncPendingCount(
  listener: (pendingCount: number) => void
): () => void {
  return hostSyncQueue.subscribePendingCount(listener);
}

/**
 * Persists and broadcasts an authorized study item to paired companion devices
 * in strict FIFO chronological order through RLS-protected Supabase table insertion.
 */
export async function syncStudyContentToAuthorizedSession(
  sessionId: string,
  content: ReceivedStudyContent
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    hostSyncQueue.enqueue({
      sessionId,
      content,
      onSuccess: resolve,
      onError: reject,
    });
  });
}

// Shared fixed-topic Realtime Broadcast channels for sub-50ms live scanner status + toggle sync
const liveBroadcastChannels = new Map<string, { channel: RealtimeChannel; ready: boolean }>();
const pendingBroadcastStatus = new Map<string, ScannerLiveStatusState>();
const hostToggleListeners = new Map<string, Set<(visible: boolean) => void>>();

function notifyHostToggleListeners(sessionId: string, visible: boolean): void {
  const listeners = hostToggleListeners.get(sessionId);
  if (!listeners) return;
  for (const fn of listeners) {
    try {
      fn(visible);
    } catch {
      // Ignore UI callback errors
    }
  }
}

export function subscribeLiveStatusChannel(
  sessionId: string,
  handlers: {
    onScannerStatus?: (state: ScannerLiveStatusState) => void;
    onToggleChange?: (visible: boolean, updatedAt: string) => void;
  }
): () => void {
  const supabase = getSupabaseClient();
  const topic = getLiveStatusChannelName(sessionId);
  let active = true;
  let exactChannel: RealtimeChannel | null = null;

  const setup = async () => {
    const { data } = await supabase.auth.getSession().catch(() => ({ data: { session: null } }));
    if (!active) return;
    if (data.session?.access_token) {
      await supabase.realtime.setAuth(data.session.access_token).catch(() => undefined);
    }
    if (!active) return;

    exactChannel = supabase.channel(topic, {
      config: { broadcast: { self: false } },
    });

    const entry = { channel: exactChannel, ready: false };
    liveBroadcastChannels.set(sessionId, entry);

    exactChannel
      .on('broadcast', { event: 'scanner_status' }, (msg) => {
        if (!active) return;
        const p = msg?.payload as Partial<ScannerLiveStatusState> | undefined;
        if (!p || typeof p.detail !== 'string') return;
        handlers.onScannerStatus?.({
          phase: normalizeScannerLivePhase(p.phase),
          detail: p.detail,
          visible: typeof p.visible === 'boolean' ? p.visible : true,
          updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : new Date().toISOString(),
          conciseAnswer: typeof p.conciseAnswer === 'string' ? p.conciseAnswer : undefined,
          isUncertain: typeof p.isUncertain === 'boolean' ? p.isUncertain : undefined,
        });
      })
      .on('broadcast', { event: 'status_toggle' }, (msg) => {
        if (!active) return;
        const p = msg?.payload as { visible?: boolean; updatedAt?: string } | undefined;
        if (!p || typeof p.visible !== 'boolean') return;
        const updatedAt = typeof p.updatedAt === 'string' ? p.updatedAt : new Date().toISOString();
        handlers.onToggleChange?.(p.visible, updatedAt);
        notifyHostToggleListeners(sessionId, p.visible);
      })
      .subscribe((status) => {
        if (!active) return;
        entry.ready = status === 'SUBSCRIBED';
        if (entry.ready) {
          const pending = pendingBroadcastStatus.get(sessionId);
          if (pending && exactChannel) {
            pendingBroadcastStatus.delete(sessionId);
            void exactChannel
              .send({
                type: 'broadcast',
                event: 'scanner_status',
                payload: pending,
              })
              .catch(() => undefined);
          }
        }
      });
  };

  void setup();

  return () => {
    active = false;
    pendingBroadcastStatus.delete(sessionId);
    if (exactChannel) {
      const toRemove = exactChannel;
      exactChannel = null;
      if (liveBroadcastChannels.get(sessionId)?.channel === toRemove) {
        liveBroadcastChannels.delete(sessionId);
      }
      void supabase.removeChannel(toRemove).catch(() => undefined);
    }
  };
}

export function subscribeHostStatusToggleUpdates(
  sessionId: string,
  listener: (visible: boolean) => void
): () => void {
  let set = hostToggleListeners.get(sessionId);
  if (!set) {
    set = new Set();
    hostToggleListeners.set(sessionId, set);
  }
  set.add(listener);
  return () => {
    const cur = hostToggleListeners.get(sessionId);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) {
      hostToggleListeners.delete(sessionId);
    }
  };
}

/**
 * Publishes live scanner status + toggle visibility in real time via both fast Broadcast
 * and persisted study_sessions update (gracefully falls back to Broadcast if DB migration pending).
 */
export async function syncLiveScannerStatus(
  sessionId: string,
  state: ScannerLiveStatusState
): Promise<void> {
  if (!sessionId) return;

  const existing = liveBroadcastChannels.get(sessionId);
  if (existing?.ready) {
    pendingBroadcastStatus.delete(sessionId);
    void existing.channel
      .send({
        type: 'broadcast',
        event: 'scanner_status',
        payload: state,
      })
      .catch(() => undefined);
  } else {
    pendingBroadcastStatus.set(sessionId, state);
  }

  await publishStudySessionLiveStatus(sessionId, state);
}

/**
 * Sends a toggle visibility update from either Companion or Host in real time.
 */
export async function syncLiveStatusToggleBidirectional(params: {
  sessionId: string;
  visible: boolean;
  deviceId?: string;
  deviceCredential?: string;
}): Promise<void> {
  if (!params.sessionId) return;
  const updatedAt = new Date().toISOString();

  const existing = liveBroadcastChannels.get(params.sessionId);
  if (existing?.ready) {
    void existing.channel
      .send({
        type: 'broadcast',
        event: 'status_toggle',
        payload: { visible: params.visible, updatedAt },
      })
      .catch(() => undefined);
  }

  await updateCompanionLiveStatusToggle(params);
}
