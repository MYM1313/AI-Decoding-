import { useSyncExternalStore } from 'react';

export interface SyncDiagnosticEvent {
  timestamp: string;
  stage: 'write' | 'subscription' | 'receive' | 'ui' | 'reconnect';
  status: 'ok' | 'info' | 'warn' | 'error';
  message: string;
}

export interface CompanionSyncDiagnosticsSnapshot {
  writeState: 'idle' | 'writing' | 'succeeded' | 'failed';
  writeDetail: string;
  writeCount: number;
  lastWriteAt: string | null;

  subscriptionState: 'idle' | 'subscribing' | 'established' | 'closed' | 'error';
  subscriptionRole: 'host' | 'companion' | null;
  subscriptionChannel: string | null;
  subscriptionDetail: string;
  lastSubscribedAt: string | null;

  updateReceivedState: 'none' | 'received';
  receivedCount: number;
  lastReceivedItemId: string | null;
  lastReceivedSource: 'realtime' | 'fetch' | null;
  lastReceivedAt: string | null;

  uiUpdateState: 'idle' | 'updated';
  uiUpdateCount: number;
  lastUiItemId: string | null;
  lastUiUpdatedAt: string | null;

  reconnectionState: 'stable' | 'offline' | 'reconnecting' | 'recovered' | 'failed';
  reconnectAttempt: number;
  reconnectionDetail: string;
  lastReconnectAt: string | null;

  recentEvents: SyncDiagnosticEvent[];
}

const INITIAL_SNAPSHOT: CompanionSyncDiagnosticsSnapshot = {
  writeState: 'idle',
  writeDetail: 'No sync write attempted yet.',
  writeCount: 0,
  lastWriteAt: null,

  subscriptionState: 'idle',
  subscriptionRole: null,
  subscriptionChannel: null,
  subscriptionDetail: 'Not subscribed yet.',
  lastSubscribedAt: null,

  updateReceivedState: 'none',
  receivedCount: 0,
  lastReceivedItemId: null,
  lastReceivedSource: null,
  lastReceivedAt: null,

  uiUpdateState: 'idle',
  uiUpdateCount: 0,
  lastUiItemId: null,
  lastUiUpdatedAt: null,

  reconnectionState: 'stable',
  reconnectAttempt: 0,
  reconnectionDetail: 'Connection nominal.',
  lastReconnectAt: null,

  recentEvents: [],
};

let snapshot: CompanionSyncDiagnosticsSnapshot = { ...INITIAL_SNAPSHOT };
const listeners = new Set<() => void>();

function isDevEnabled(): boolean {
  try {
    return Boolean(typeof import.meta !== 'undefined' && import.meta.env?.DEV);
  } catch {
    return false;
  }
}

function appendEvent(
  prev: SyncDiagnosticEvent[],
  event: Omit<SyncDiagnosticEvent, 'timestamp'>
): SyncDiagnosticEvent[] {
  const entry: SyncDiagnosticEvent = {
    ...event,
    timestamp: new Date().toISOString(),
  };
  return [entry, ...prev].slice(0, 12);
}

function updateSnapshot(
  updater: (prev: CompanionSyncDiagnosticsSnapshot) => CompanionSyncDiagnosticsSnapshot
): void {
  snapshot = updater(snapshot);
  listeners.forEach((listener) => listener());
}

export const syncDiagnostics = {
  getSnapshot(): CompanionSyncDiagnosticsSnapshot {
    return snapshot;
  },

  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  recordWriteAttempt(itemId: string): void {
    if (!isDevEnabled()) return;
    const shortId = itemId.slice(0, 8);
    updateSnapshot((prev) => ({
      ...prev,
      writeState: 'writing',
      writeDetail: `Writing item ${shortId} to Supabase...`,
      recentEvents: appendEvent(prev.recentEvents, {
        stage: 'write',
        status: 'info',
        message: `Write started (item ${shortId})`,
      }),
    }));
  },

  recordWriteSuccess(rowId: string, clientItemId?: string): void {
    if (!isDevEnabled()) return;
    const now = new Date().toISOString();
    const shortId = (clientItemId || rowId).slice(0, 8);
    updateSnapshot((prev) => ({
      ...prev,
      writeState: 'succeeded',
      writeDetail: `Write succeeded (row ${rowId.slice(0, 8)}, item ${shortId})`,
      writeCount: prev.writeCount + 1,
      lastWriteAt: now,
      recentEvents: appendEvent(prev.recentEvents, {
        stage: 'write',
        status: 'ok',
        message: `Write succeeded (row ${rowId.slice(0, 8)})`,
      }),
    }));
  },

  recordWriteFailure(errorMessage: string): void {
    if (!isDevEnabled()) return;
    const now = new Date().toISOString();
    updateSnapshot((prev) => ({
      ...prev,
      writeState: 'failed',
      writeDetail: `Write failed: ${errorMessage}`,
      lastWriteAt: now,
      recentEvents: appendEvent(prev.recentEvents, {
        stage: 'write',
        status: 'error',
        message: `Write failed: ${errorMessage}`,
      }),
    }));
  },

  recordSubscriptionStatus(
    role: 'host' | 'companion',
    status: 'subscribing' | 'established' | 'closed' | 'error',
    channelName: string,
    detail?: string
  ): void {
    if (!isDevEnabled()) return;
    const now = new Date().toISOString();
    const statusText =
      status === 'established'
        ? `Subscription established (${channelName})`
        : status === 'subscribing'
          ? `Subscribing to ${channelName}...`
          : status === 'closed'
            ? `Subscription closed (${channelName})`
            : `Subscription error: ${detail || 'Unknown error'}`;

    updateSnapshot((prev) => ({
      ...prev,
      subscriptionState: status,
      subscriptionRole: role,
      subscriptionChannel: channelName,
      subscriptionDetail: statusText,
      lastSubscribedAt: status === 'established' ? now : prev.lastSubscribedAt,
      recentEvents: appendEvent(prev.recentEvents, {
        stage: 'subscription',
        status: status === 'established' ? 'ok' : status === 'error' ? 'error' : 'info',
        message: `${role}: ${statusText}`,
      }),
    }));
  },

  recordUpdateReceived(itemId: string, source: 'realtime' | 'fetch'): void {
    if (!isDevEnabled()) return;
    const now = new Date().toISOString();
    const shortId = itemId.slice(0, 8);
    updateSnapshot((prev) => ({
      ...prev,
      updateReceivedState: 'received',
      receivedCount: prev.receivedCount + 1,
      lastReceivedItemId: itemId,
      lastReceivedSource: source,
      lastReceivedAt: now,
      recentEvents: appendEvent(prev.recentEvents, {
        stage: 'receive',
        status: 'ok',
        message: `Update received via ${source} (item ${shortId})`,
      }),
    }));
  },

  recordUiUpdated(itemId: string): void {
    if (!isDevEnabled()) return;
    const now = new Date().toISOString();
    const shortId = itemId.slice(0, 8);
    updateSnapshot((prev) => ({
      ...prev,
      uiUpdateState: 'updated',
      uiUpdateCount: prev.uiUpdateCount + 1,
      lastUiItemId: itemId,
      lastUiUpdatedAt: now,
      recentEvents: appendEvent(prev.recentEvents, {
        stage: 'ui',
        status: 'ok',
        message: `Companion UI updated (item ${shortId})`,
      }),
    }));
  },

  recordReconnectionStatus(
    state: 'stable' | 'offline' | 'reconnecting' | 'recovered' | 'failed',
    detail: string,
    attempt = 0
  ): void {
    if (!isDevEnabled()) return;
    const now = new Date().toISOString();
    updateSnapshot((prev) => ({
      ...prev,
      reconnectionState: state,
      reconnectAttempt: attempt,
      reconnectionDetail: detail,
      lastReconnectAt: state === 'recovered' || state === 'reconnecting' ? now : prev.lastReconnectAt,
      recentEvents: appendEvent(prev.recentEvents, {
        stage: 'reconnect',
        status:
          state === 'recovered' || state === 'stable'
            ? 'ok'
            : state === 'failed'
              ? 'error'
              : 'warn',
        message: detail,
      }),
    }));
  },

  reset(): void {
    snapshot = { ...INITIAL_SNAPSHOT };
    listeners.forEach((listener) => listener());
  },
};

export function useSyncDiagnostics(): CompanionSyncDiagnosticsSnapshot {
  return useSyncExternalStore(
    syncDiagnostics.subscribe,
    syncDiagnostics.getSnapshot,
    syncDiagnostics.getSnapshot
  );
}
