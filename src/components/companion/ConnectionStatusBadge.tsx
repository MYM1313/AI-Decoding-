import { AlertCircle, Loader2, Lock, RefreshCw, ShieldAlert, Wifi, WifiOff } from 'lucide-react';
import type { CompanionConnectionState } from '../../types/companion';

interface ConnectionStatusBadgeProps {
  state: CompanionConnectionState;
}

export function ConnectionStatusBadge({ state }: ConnectionStatusBadgeProps) {
  const baseClass =
    'inline-flex items-center gap-1.5 text-sm font-semibold whitespace-nowrap shrink-0';

  if (state === 'initializing') {
    return (
      <div
        role="status"
        className={`${baseClass} text-[#27272A] dark:text-[#E4E4E7]`}
      >
        <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
        <span>Initializing</span>
      </div>
    );
  }

  if (state === 'connected') {
    return (
      <div
        role="status"
        className={`${baseClass} text-[#065F46] dark:text-[#6EE7B7]`}
      >
        <Wifi className="w-4 h-4 shrink-0" aria-hidden="true" />
        <span>Connected</span>
      </div>
    );
  }

  if (state === 'auth-required') {
    return (
      <div
        role="status"
        className={`${baseClass} text-[#92400E] dark:text-[#FCD34D]`}
      >
        <Lock className="w-4 h-4 shrink-0" aria-hidden="true" />
        <span>Sign-In Required</span>
      </div>
    );
  }

  if (state === 'offline') {
    return (
      <div
        role="status"
        className={`${baseClass} text-[#92400E] dark:text-[#FCD34D]`}
      >
        <WifiOff className="w-4 h-4 shrink-0" aria-hidden="true" />
        <span>Offline</span>
      </div>
    );
  }

  if (state === 'pairing') {
    return (
      <div
        role="status"
        className={`${baseClass} text-[#3730A3] dark:text-[#A5B4FC]`}
      >
        <RefreshCw className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
        <span>Connecting</span>
      </div>
    );
  }

  if (state === 'expired') {
    return (
      <div
        role="status"
        className={`${baseClass} text-[#92400E] dark:text-[#FCD34D]`}
      >
        <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
        <span>Expired</span>
      </div>
    );
  }

  if (state === 'revoked') {
    return (
      <div
        role="status"
        className={`${baseClass} text-[#9F1239] dark:text-[#FDA4AF]`}
      >
        <ShieldAlert className="w-4 h-4 shrink-0" aria-hidden="true" />
        <span>Revoked</span>
      </div>
    );
  }

  if (state === 'error') {
    return (
      <div
        role="status"
        className={`${baseClass} text-[#9F1239] dark:text-[#FDA4AF]`}
      >
        <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
        <span>Connection Error</span>
      </div>
    );
  }

  return (
    <div
      role="status"
      className={`${baseClass} text-[#27272A] dark:text-[#E4E4E7]`}
    >
      <WifiOff className="w-4 h-4 shrink-0" aria-hidden="true" />
      <span>Disconnected</span>
    </div>
  );
}
