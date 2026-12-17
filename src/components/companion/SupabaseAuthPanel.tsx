import { useState, type FormEvent } from 'react';
import { Loader2, Lock } from 'lucide-react';

interface SupabaseAuthPanelProps {
  reason?: string | null;
  onAuthenticated: () => void;
}

export function SupabaseAuthPanel({ reason, onAuthenticated }: SupabaseAuthPanelProps) {
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [isError, setIsError] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setFeedback(null);
    setIsError(false);

    try {
      const { signInWithSupabaseEmail, signUpWithSupabaseEmail } = await import(
        '../../services/supabase/supabaseClient'
      );
      const outcome =
        mode === 'signin'
          ? await signInWithSupabaseEmail(email, password)
          : await signUpWithSupabaseEmail(email, password);

      if (outcome.userId) {
        onAuthenticated();
        return;
      }

      setIsError(!('confirmationRequired' in outcome && outcome.confirmationRequired));
      setFeedback(outcome.error || 'Unable to authenticate.');
    } catch (err: unknown) {
      setIsError(true);
      setFeedback(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      aria-labelledby="supabase-auth-heading"
      className="rounded-2xl border border-[#CBD5E1] dark:border-[#3F3F46] bg-white dark:bg-[#141417] p-5 sm:p-6 space-y-5"
    >
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 rounded-xl bg-[#EEF2FF] dark:bg-[#1E1B4B] border border-[#C7D2FE] dark:border-[#4338CA] text-[#3730A3] dark:text-[#C7D2FE] flex items-center justify-center shrink-0">
          <Lock className="w-5 h-5" aria-hidden="true" />
        </div>
        <div className="space-y-1 min-w-0">
          <h2
            id="supabase-auth-heading"
            className="text-base font-semibold text-[#09090B] dark:text-[#FAFAFA]"
          >
            Sign In Required
          </h2>
          <p className="text-sm text-[#27272A] dark:text-[#D4D4D8] leading-relaxed break-words">
            {reason ||
              'Study-session synchronization is protected by Row Level Security. Sign in with your Supabase account to continue.'}
          </p>
        </div>
      </div>

      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label
              htmlFor="companion-auth-email"
              className="block text-sm font-medium text-[#09090B] dark:text-[#FAFAFA]"
            >
              Email Address
            </label>
            <input
              id="companion-auth-email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="name@example.com"
              disabled={submitting}
              className="w-full min-h-[46px] rounded-xl border border-[#94A3B8] dark:border-[#52525B] bg-[#F8FAFC] dark:bg-[#09090B] px-3.5 py-2.5 text-base text-[#09090B] dark:text-[#FAFAFA] placeholder:text-[#52525B] dark:placeholder:text-[#A1A1AA] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3730A3] dark:focus-visible:ring-[#A5B4FC]"
            />
          </div>
          <div className="space-y-1.5">
            <label
              htmlFor="companion-auth-password"
              className="block text-sm font-medium text-[#09090B] dark:text-[#FAFAFA]"
            >
              Password
            </label>
            <input
              id="companion-auth-password"
              type="password"
              required
              minLength={6}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="At least 6 characters"
              disabled={submitting}
              className="w-full min-h-[46px] rounded-xl border border-[#94A3B8] dark:border-[#52525B] bg-[#F8FAFC] dark:bg-[#09090B] px-3.5 py-2.5 text-base text-[#09090B] dark:text-[#FAFAFA] placeholder:text-[#52525B] dark:placeholder:text-[#A1A1AA] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#3730A3] dark:focus-visible:ring-[#A5B4FC]"
            />
          </div>
        </div>

        {feedback && (
          <div
            role={isError ? 'alert' : 'status'}
            className={`rounded-xl border p-3.5 text-sm font-medium leading-relaxed break-words ${
              isError
                ? 'border-[#E11D48] dark:border-[#FB7185] bg-[#FFF1F2] dark:bg-[#2C0B14] text-[#881337] dark:text-[#FECDD3]'
                : 'border-[#059669] dark:border-[#10B981] bg-[#ECFDF5] dark:bg-[#052E16] text-[#065F46] dark:text-[#A7F3D0]'
            }`}
          >
            {feedback}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => {
              setMode((m) => (m === 'signin' ? 'signup' : 'signin'));
              setFeedback(null);
            }}
            className="min-h-[44px] px-2 text-sm font-semibold text-[#3730A3] dark:text-[#A5B4FC] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3730A3] dark:focus-visible:ring-[#A5B4FC] rounded-lg"
          >
            {mode === 'signin' ? 'Need an account? Create one' : 'Already have an account? Sign in'}
          </button>

          <button
            type="submit"
            disabled={submitting}
            className="min-h-[46px] inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-[#3730A3] hover:bg-[#312E81] dark:bg-[#A5B4FC] dark:hover:bg-[#C7D2FE] disabled:opacity-50 text-white dark:text-[#09090B] text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[#3730A3] dark:focus-visible:ring-[#A5B4FC]"
          >
            {submitting && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
            <span>{mode === 'signin' ? 'Sign In' : 'Create Account'}</span>
          </button>
        </div>
      </form>
    </section>
  );
}
