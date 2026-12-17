import type { RealtimeChannel } from '@supabase/supabase-js';
import type { CompanionConnectionState, ReceivedStudyContent } from '../../types/companion';
import { syncDiagnostics } from '../companion/syncDiagnostics';
import { SessionSyncQueue } from '../companion/syncSequencer';
import { getSupabaseClient } from './supabaseClient';
import {
  mapSyncedStudyItemRow,
  normalizePairingCode,
  publishSyncedStudyItem,
  toReceivedStudyContent,
} from './studySyncRepository';

export { normalizePairingCode };

export function getChannelNameForPairingCode(code: string): string {
  const normalized = normalizePairingCode(code);
  return `study_companion_${normalized.toLowerCase()}`;
}

export function getChannelNameForSession(sessionId: string): string {
  return `study_session_${sessionId}`;
}

export interface CompanionSubscriptionCallbacks {
  onContent: (content: ReceivedStudyContent) => void;
  onStatusChange: (state: CompanionConnectionState, detail?: string) => void;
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
              | { status?: string; sync_authorized?: boolean; revoked_at?: string | null }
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
          () => {
            if (!disposed && seq === hostSubscriptionSeq) {
              onDevicesChanged('session');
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
