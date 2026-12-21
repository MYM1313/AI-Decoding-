export type AudioDiagnosticEventName =
  | 'audio-request-created'
  | 'audio-text-received'
  | 'audio-voice-loading'
  | 'audio-voice-ready'
  | 'audio-playback-start'
  | 'audio-playback-progress'
  | 'audio-playback-end'
  | 'audio-playback-error'
  | 'audio-playback-cancelled'
  | 'audio-replay-clicked';

export interface AudioErrorDetails {
  errorName: string;
  errorMessage: string;
  playbackState: string;
  voiceAvailable: boolean;
  isTextEmpty: boolean;
  browserSupported: boolean;
}

export interface AudioDiagnosticEntry {
  timestamp: string;
  event: AudioDiagnosticEventName;
  source: 'voice-service' | 'standalone-test';
  details: Record<string, unknown>;
}

const MAX_LOG_ENTRIES = 120;
const logBuffer: AudioDiagnosticEntry[] = [];
const logListeners = new Set<(entries: AudioDiagnosticEntry[]) => void>();

export function recordAudioDiagnostic(
  event: AudioDiagnosticEventName,
  details: Record<string, unknown> = {},
  source: AudioDiagnosticEntry['source'] = 'voice-service'
): AudioDiagnosticEntry {
  const entry: AudioDiagnosticEntry = {
    timestamp: new Date().toISOString(),
    event,
    source,
    details,
  };

  logBuffer.push(entry);
  if (logBuffer.length > MAX_LOG_ENTRIES) {
    logBuffer.splice(0, logBuffer.length - MAX_LOG_ENTRIES);
  }

  try {
    if (event === 'audio-playback-error') {
      console.error(`[audio-diag] ${entry.timestamp} ${event}`, { source, ...details });
    } else if (event === 'audio-playback-cancelled') {
      console.warn(`[audio-diag] ${entry.timestamp} ${event}`, { source, ...details });
    } else {
      console.info(`[audio-diag] ${entry.timestamp} ${event}`, { source, ...details });
    }
  } catch {
    // Ignore console restrictions
  }

  const snapshot = logBuffer.slice();
  for (const listener of logListeners) {
    try {
      listener(snapshot);
    } catch {
      // Ignore subscriber errors
    }
  }

  return entry;
}

export function getAudioDiagnosticLogs(): AudioDiagnosticEntry[] {
  return logBuffer.slice();
}

export function clearAudioDiagnosticLogs(): void {
  logBuffer.length = 0;
  for (const listener of logListeners) {
    try {
      listener([]);
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function subscribeAudioDiagnosticLogs(
  listener: (entries: AudioDiagnosticEntry[]) => void
): () => void {
  logListeners.add(listener);
  listener(logBuffer.slice());
  return () => {
    logListeners.delete(listener);
  };
}
