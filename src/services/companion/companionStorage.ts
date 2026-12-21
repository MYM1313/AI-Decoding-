import type { PairedDeviceSession } from '../../types/companion';

const COMPANION_STORAGE_KEY = 'study_companion_device_session_v1';
const LEGACY_SESSION_STORAGE_KEY = 'study_companion_session_v2';

export function generateCryptographicDeviceCredential(): string {
  const bytes = new Uint8Array(32);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    throw new Error('Cryptographic random generator is unavailable in this environment.');
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function generatePersistentClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  throw new Error('Cryptographic random generator is unavailable in this environment.');
}

function getPersistentStorage(): Storage | null {
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage;
    }
  } catch {
    // Storage access blocked (e.g., strict privacy mode)
  }
  return null;
}

export const companionStorage = {
  generateDeviceCredential(): string {
    return generateCryptographicDeviceCredential();
  },

  loadSession(): PairedDeviceSession | null {
    const storage = getPersistentStorage();
    if (!storage) return null;
    try {
      const raw = storage.getItem(COMPANION_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object') return null;
      const item = parsed as Record<string, unknown>;
      if (
        typeof item.sessionId !== 'string' ||
        !item.sessionId ||
        typeof item.deviceId !== 'string' ||
        !item.deviceId ||
        typeof item.pairedAt !== 'string' ||
        !item.pairedAt ||
        typeof item.pairingCode !== 'string' ||
        !item.pairingCode ||
        typeof item.deviceCredential !== 'string' ||
        item.deviceCredential.length < 32
      ) {
        return null;
      }
      return {
        sessionId: item.sessionId,
        deviceId: item.deviceId,
        deviceName: typeof item.deviceName === 'string' ? item.deviceName : 'Companion Screen',
        pairingCode: item.pairingCode,
        deviceCredential: item.deviceCredential,
        pairedAt: item.pairedAt,
        expiresAt: typeof item.expiresAt === 'string' ? item.expiresAt : undefined,
        authUserId: typeof item.authUserId === 'string' ? item.authUserId : undefined,
      };
    } catch {
      return null;
    }
  },

  saveSession(session: PairedDeviceSession): void {
    const storage = getPersistentStorage();
    if (!storage) return;
    try {
      storage.setItem(COMPANION_STORAGE_KEY, JSON.stringify(session));
    } catch {
      // Ignore storage quota errors
    }
  },

  clearSession(): void {
    const storage = getPersistentStorage();
    if (storage) {
      try {
        storage.removeItem(COMPANION_STORAGE_KEY);
      } catch {
        // Ignore
      }
    }
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem(LEGACY_SESSION_STORAGE_KEY);
      }
    } catch {
      // Ignore
    }
  },
};
