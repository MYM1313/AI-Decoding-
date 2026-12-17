import { useState, type FormEvent } from 'react';
import { KeyRound, Loader2 } from 'lucide-react';
import {
  FONT_SCALE_SPECS,
  type CompanionFontScale,
} from '../../services/companion/companionPreferences';

interface PairingFormProps {
  onPair: (code: string, deviceName?: string) => Promise<void>;
  isPairing: boolean;
  disabled?: boolean;
  error: string | null;
  fontScale?: CompanionFontScale;
}

export function PairingForm({
  onPair,
  isPairing,
  disabled = false,
  error,
  fontScale = 'standard',
}: PairingFormProps) {
  const [code, setCode] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const scale = FONT_SCALE_SPECS[fontScale];

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const clean = code.trim();
    if (clean.length < 4 || disabled || isPairing) return;
    void onPair(clean, deviceName.trim() || undefined);
  };

  return (
    <section
      aria-labelledby="pairing-heading"
      className="w-full max-w-lg mx-auto rounded-xl border border-[#CBD5E1] dark:border-[#3F3F46] bg-white dark:bg-[#141417] p-3.5 sm:p-6 space-y-4"
    >
      <div className="space-y-1">
        <h1
          id="pairing-heading"
          className="font-display text-lg sm:text-xl font-bold tracking-tight text-[#09090B] dark:text-[#FAFAFA]"
        >
          Pair Study Companion
        </h1>
        <p className={`${scale.bodyClass} text-[#27272A] dark:text-[#E4E4E7]`}>
          Enter the 6-character pairing code shown on your main device to receive study material on this screen.
        </p>
      </div>

      <form onSubmit={handleSubmit} className="space-y-3.5">
        <div className="space-y-1">
          <label
            htmlFor="pairing-code-input"
            className="block text-xs font-semibold text-[#09090B] dark:text-[#FAFAFA]"
          >
            Pairing Code
          </label>
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-[#27272A] dark:text-[#D4D4D8]">
              <KeyRound className="w-4 h-4" aria-hidden="true" />
            </div>
            <input
              id="pairing-code-input"
              type="text"
              value={code}
              onChange={(e) =>
                setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, ''))
              }
              placeholder="e.g. K9M2P4"
              maxLength={16}
              autoCapitalize="characters"
              autoCorrect="off"
              autoComplete="one-time-code"
              spellCheck={false}
              required
              disabled={isPairing || disabled}
              className="w-full min-h-[44px] rounded-lg border-2 border-[#94A3B8] dark:border-[#52525B] bg-[#F8FAFC] dark:bg-[#09090B] pl-9 pr-3 py-2 text-base font-mono font-semibold uppercase tracking-[0.14em] text-[#09090B] dark:text-[#FAFAFA] placeholder:text-[#52525B] dark:placeholder:text-[#A1A1AA] focus:outline-none focus:border-[#3730A3] dark:focus:border-[#A5B4FC] focus-visible:ring-2 focus-visible:ring-[#3730A3] dark:focus-visible:ring-[#A5B4FC] disabled:opacity-60"
            />
          </div>
        </div>

        <div className="space-y-1">
          <label
            htmlFor="device-name-input"
            className="block text-xs font-semibold text-[#09090B] dark:text-[#FAFAFA]"
          >
            Device Name <span className="font-normal text-[#3F3F46] dark:text-[#D4D4D8]">(optional)</span>
          </label>
          <input
            id="device-name-input"
            type="text"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
            placeholder="e.g. Companion Phone"
            maxLength={48}
            disabled={isPairing || disabled}
            className="w-full min-h-[42px] rounded-lg border border-[#94A3B8] dark:border-[#52525B] bg-[#F8FAFC] dark:bg-[#09090B] px-3 py-2 text-sm text-[#09090B] dark:text-[#FAFAFA] placeholder:text-[#52525B] dark:placeholder:text-[#A1A1AA] focus:outline-none focus:border-[#3730A3] dark:focus:border-[#A5B4FC] focus-visible:ring-2 focus-visible:ring-[#3730A3] dark:focus-visible:ring-[#A5B4FC] disabled:opacity-60"
          />
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-lg border border-[#E11D48] dark:border-[#FB7185] bg-[#FFF1F2] dark:bg-[#2C0B14] p-3 text-xs font-medium text-[#881337] dark:text-[#FECDD3] leading-relaxed break-words"
          >
            {error}
          </div>
        )}

        <button
          type="submit"
          disabled={isPairing || disabled || code.trim().length < 4}
          className="w-full min-h-[44px] inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-[#3730A3] hover:bg-[#312E81] dark:bg-[#A5B4FC] dark:hover:bg-[#C7D2FE] disabled:opacity-45 text-white dark:text-[#09090B] text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[#3730A3] dark:focus-visible:ring-[#A5B4FC] dark:focus-visible:ring-offset-[#141417]"
        >
          {isPairing ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              <span>Pairing Device...</span>
            </>
          ) : (
            <span>Pair Device</span>
          )}
        </button>
      </form>

      <p className="pt-3 border-t border-[#CBD5E1] dark:border-[#3F3F46] text-xs text-[#3F3F46] dark:text-[#D4D4D8] leading-relaxed">
        Your browser remembers this paired session automatically on refresh until disconnected or revoked.
      </p>
    </section>
  );
}
