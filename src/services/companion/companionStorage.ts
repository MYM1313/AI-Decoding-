import type { PairedDeviceSession } from '../../types/companion';

const COMPANION_STORAGE_KEY = 'study_companion_device_session_v1';
const COMPANION_DEVICE_KEY_STORAGE = 'study_companion_client_device_key_v1';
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

  /**
   * Returns a persistent unique ID for this companion browser/device stored in localStorage.
   * Preserved across disconnects, refreshes, and reconnects so retries never duplicate device rows.
   */
  getOrCreateClientDeviceKey(): string {
    const storage = getPersistentStorage();
    if (storage) {
      try {
        const existing = storage.getItem(COMPANION_DEVICE_KEY_STORAGE);
        if (existing && existing.trim().length >= 8) {
          return existing.trim();
        }
      } catch {
        // Ignore storage read errors
      }
    }

    const created = generatePersistentClientId();
    if (storage) {
      try {
        storage.setItem(COMPANION_DEVICE_KEY_STORAGE, created);
      } catch {
        // Ignore storage quota errors
      }
    }
    return created;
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
        ...(typeof item.clientDeviceKey === 'string' && item.clientDeviceKey
          ? { clientDeviceKey: item.clientDeviceKey }
          : {}),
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
