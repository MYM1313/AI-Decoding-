export type CompanionTheme = 'light' | 'dark';

export type CompanionFontScale = 'standard' | 'comfortable' | 'large' | 'xlarge';

export interface CompanionReadingPreferences {
  theme: CompanionTheme;
  fontScale: CompanionFontScale;
}

export interface FontScaleSpec {
  id: CompanionFontScale;
  label: string;
  shortLabel: string;
  questionClass: string;
  answerClass: string;
  bodyClass: string;
  optionClass: string;
  metaClass: string;
}

export const FONT_SCALE_ORDER: readonly CompanionFontScale[] = [
  'standard',
  'comfortable',
  'large',
  'xlarge',
];

export const FONT_SCALE_SPECS: Record<CompanionFontScale, FontScaleSpec> = {
  standard: {
    id: 'standard',
    label: 'Small (13px)',
    shortLabel: '85%',
    questionClass: 'text-[0.875rem] sm:text-[0.9375rem] leading-[1.42]',
    answerClass: 'text-[0.875rem] sm:text-[0.9375rem] leading-[1.38]',
    bodyClass: 'text-[0.8125rem] sm:text-[0.875rem] leading-[1.52]',
    optionClass: 'text-[0.8125rem] sm:text-[0.875rem] leading-[1.38]',
    metaClass: 'text-[0.75rem] leading-[1.35]',
  },
  comfortable: {
    id: 'comfortable',
    label: 'Medium (15px)',
    shortLabel: '100%',
    questionClass: 'text-[1rem] sm:text-[1.0625rem] leading-[1.45]',
    answerClass: 'text-[1rem] sm:text-[1.0625rem] leading-[1.42]',
    bodyClass: 'text-[0.9375rem] sm:text-[1rem] leading-[1.58]',
    optionClass: 'text-[0.9375rem] sm:text-[1rem] leading-[1.45]',
    metaClass: 'text-[0.8125rem] leading-[1.4]',
  },
  large: {
    id: 'large',
    label: 'Large (18px)',
    shortLabel: '120%',
    questionClass: 'text-[1.125rem] sm:text-[1.25rem] leading-[1.45]',
    answerClass: 'text-[1.125rem] sm:text-[1.25rem] leading-[1.42]',
    bodyClass: 'text-[1.0625rem] sm:text-[1.125rem] leading-[1.6]',
    optionClass: 'text-[1.0625rem] sm:text-[1.125rem] leading-[1.5]',
    metaClass: 'text-[0.875rem] leading-[1.42]',
  },
  xlarge: {
    id: 'xlarge',
    label: 'Extra Large (21px)',
    shortLabel: '140%',
    questionClass: 'text-[1.3125rem] sm:text-[1.5rem] leading-[1.42]',
    answerClass: 'text-[1.25rem] sm:text-[1.4375rem] leading-[1.4]',
    bodyClass: 'text-[1.25rem] leading-[1.65]',
    optionClass: 'text-[1.1875rem] leading-[1.52]',
    metaClass: 'text-[0.9375rem] leading-[1.45]',
  },
};

const THEME_STORAGE_KEY = 'study_companion_theme_v1';
const FONT_SCALE_STORAGE_KEY = 'study_companion_font_scale_v1';

export const DEFAULT_COMPANION_PREFERENCES: CompanionReadingPreferences = {
  theme: 'light',
  fontScale: 'standard',
};

function getSafeLocalStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore storage access errors in restricted environments
  }
  return null;
}

export function loadCompanionPreferences(): CompanionReadingPreferences {
  const storage = getSafeLocalStorage();
  if (!storage) {
    return { ...DEFAULT_COMPANION_PREFERENCES };
  }

  let theme: CompanionTheme = DEFAULT_COMPANION_PREFERENCES.theme;
  let fontScale: CompanionFontScale = DEFAULT_COMPANION_PREFERENCES.fontScale;

  try {
    const rawTheme = storage.getItem(THEME_STORAGE_KEY);
    if (rawTheme === 'light' || rawTheme === 'dark') {
      theme = rawTheme;
    }
    const rawScale = storage.getItem(FONT_SCALE_STORAGE_KEY);
    if (
      rawScale === 'standard' ||
      rawScale === 'comfortable' ||
      rawScale === 'large' ||
      rawScale === 'xlarge'
    ) {
      fontScale = rawScale;
    }
  } catch {
    return { ...DEFAULT_COMPANION_PREFERENCES };
  }

  return { theme, fontScale };
}

export function saveCompanionTheme(theme: CompanionTheme): void {
  const storage = getSafeLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore quota/storage errors
  }
}

export function saveCompanionFontScale(scale: CompanionFontScale): void {
  const storage = getSafeLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(FONT_SCALE_STORAGE_KEY, scale);
  } catch {
    // Ignore quota/storage errors
  }
}

export function stepFontScale(
  current: CompanionFontScale,
  direction: -1 | 1
): CompanionFontScale {
  const index = FONT_SCALE_ORDER.indexOf(current);
  const safeIndex = index === -1 ? 1 : index;
  const nextIndex = Math.max(0, Math.min(FONT_SCALE_ORDER.length - 1, safeIndex + direction));
  return FONT_SCALE_ORDER[nextIndex];
}
