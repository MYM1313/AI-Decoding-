import type {
  PairedDeviceSession,
  PairingService,
  SessionValidationOutcome,
} from '../../types/companion';
import { companionStorage } from './companionStorage';
import {
  pairCompanionViaRpc,
  revokePairedDevice,
  validateCompanionViaRpc,
} from '../supabase/studySyncRepository';

class SupabasePairingService implements PairingService {
  async pairDevice(
    pairingCode: string,
    deviceName?: string,
    clientDeviceKey?: string
  ): Promise<PairedDeviceSession> {
    const credential = companionStorage.generateDeviceCredential();
    const resolvedClientKey =
      clientDeviceKey?.trim() || companionStorage.getOrCreateClientDeviceKey();
    return pairCompanionViaRpc(pairingCode, deviceName, credential, resolvedClientKey);
  }

  async revokeSession(sessionId: string, deviceId: string): Promise<void> {
    if (!sessionId || !deviceId) return;
    await revokePairedDevice(sessionId, deviceId);
  }

  async validateSession(session: PairedDeviceSession | null): Promise<SessionValidationOutcome> {
    if (
      !session ||
      !session.sessionId ||
      !session.deviceId ||
      !session.pairedAt ||
      !session.pairingCode ||
      !session.deviceCredential ||
      session.deviceCredential.length < 32
    ) {
      return { valid: false, reason: 'missing_session' };
    }
    return validateCompanionViaRpc(
      session.sessionId,
      session.deviceId,
      session.deviceCredential
    );
  }
}

export const pairingService: PairingService = new SupabasePairingService();
