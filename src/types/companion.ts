import type { SolvedQuestionItem } from './study';
import type { ScannerLivePhase } from '../utils/scannerLiveStatus';

export type CompanionConnectionState =
  | 'initializing'
  | 'disconnected'
  | 'auth-required'
  | 'pairing'
  | 'connected'
  | 'offline'
  | 'error'
  | 'revoked'
  | 'expired';

export interface SupabaseConfigStatus {
  configured: boolean;
  source: 'env' | 'fallback' | 'missing';
  urlHost: string | null;
  hasPublishableKey: boolean;
  error: string | null;
}

export interface SupabaseConnectionTestResult {
  checkedAt: string;
  configOk: boolean;
  configSource: SupabaseConfigStatus['source'];
  urlHost: string | null;
  authStatus: 'authenticated' | 'anonymous' | 'unauthenticated' | 'error';
  authDetail: string;
  schemaStatus: 'ready' | 'migration-required' | 'blocked' | 'error';
  schemaDetail: string;
  realtimeStatus: 'ready' | 'error';
  overallOk: boolean;
}

export interface PairedDeviceSession {
  sessionId: string;
  deviceId: string;
  deviceName: string;
  pairingCode: string;
  deviceCredential: string;
  pairedAt: string;
  expiresAt?: string;
  authUserId?: string;
}

export interface StudySessionRecord {
  id: string;
  hostUserId: string;
  pairingCode: string;
  sessionLabel: string;
  status: 'active' | 'paused' | 'revoked' | 'expired';
  syncAuthorized: boolean;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  scannerLiveStatus?: ScannerLivePhase;
  scannerLiveDetail?: string | null;
  scannerLiveVisible?: boolean;
  scannerLiveUpdatedAt?: string | null;
}

export interface PairedDeviceRecord {
  id: string;
  sessionId: string;
  deviceUserId: string;
  deviceName: string;
  pairedAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
}

export interface SyncedStudyItemRecord {
  id: string;
  sessionId: string;
  hostUserId: string;
  clientItemId: string;
  sequence?: number;
  occurredAt?: string;
  question: string;
  options: string[];
  correctOption?: string;
  answer?: string;
  explanation?: string;
  confidence?: number;
  estimatedDurationSeconds?: number;
  countdownStartedAt?: string;
  status: 'active' | 'processing' | 'idle';
  createdAt: string;
}

export interface ReceivedStudyContent {
  id: string;
  clientItemId?: string;
  sequence?: number;
  occurredAt?: string;
  serverCreatedAt?: string;
  question: string;
  options: string[];
  correctOption?: string;
  answer?: string;
  explanation?: string;
  confidence?: number;
  estimatedDurationSeconds?: number;
  countdownStartedAt?: string;
  timestamp: string;
  status: 'active' | 'processing' | 'idle';
  isIncomplete?: boolean;
  ambiguity?: string;
  alertCategory?: string;
  items?: SolvedQuestionItem[];
}

export interface SessionValidationOutcome {
  valid: boolean;
  reason?: string;
  sessionStatus?: string;
  syncAuthorized?: boolean;
  expiresAt?: string;
  scannerLiveStatus?: ScannerLivePhase;
  scannerLiveDetail?: string | null;
  scannerLiveVisible?: boolean;
  scannerLiveUpdatedAt?: string | null;
}

export interface PairingService {
  pairDevice(
    pairingCode: string,
    deviceName?: string
  ): Promise<PairedDeviceSession>;
  revokeSession(sessionId: string, deviceId: string): Promise<void>;
  validateSession(session: PairedDeviceSession | null): Promise<SessionValidationOutcome>;
}
