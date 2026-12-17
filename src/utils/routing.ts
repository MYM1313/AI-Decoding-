import type { AppView } from '../types/study';

export type ResolvedRouteView = AppView | 'not-found';

export interface RouteMatch {
  view: ResolvedRouteView;
  canonicalPath: string;
  isUnknown: boolean;
}

export function normalizePathname(pathname: string): string {
  const trimmed = pathname.trim();
  if (!trimmed || trimmed === '/') {
    return '/';
  }
  const withoutTrailingSlashes = trimmed.replace(/\/+$/, '');
  return withoutTrailingSlashes ? withoutTrailingSlashes.toLowerCase() : '/';
}

export function resolveRouteFromLocation(
  pathname: string,
  search = '',
  hash = ''
): RouteMatch {
  let effectivePath = normalizePathname(pathname);

  // Support hash-based SPA fallback routes such as #/companion
  if (effectivePath === '/' && hash.startsWith('#/')) {
    const hashPath = hash.slice(1).split('?')[0] ?? '/';
    effectivePath = normalizePathname(hashPath);
  }

  if (effectivePath === '/companion' || effectivePath.startsWith('/companion/')) {
    return { view: 'companion', canonicalPath: '/companion', isUnknown: false };
  }

  if (effectivePath === '/scanner' || effectivePath.startsWith('/scanner/')) {
    return { view: 'scanner', canonicalPath: '/scanner', isUnknown: false };
  }

  if (effectivePath === '/history' || effectivePath.startsWith('/history/')) {
    return { view: 'history', canonicalPath: '/history', isUnknown: false };
  }

  if (effectivePath === '/settings' || effectivePath.startsWith('/settings/')) {
    return { view: 'settings', canonicalPath: '/settings', isUnknown: false };
  }

  if (effectivePath === '/') {
    const params = new URLSearchParams(search);
    if (params.get('autostart') === '1') {
      return { view: 'scanner', canonicalPath: '/scanner', isUnknown: false };
    }
    return { view: 'home', canonicalPath: '/', isUnknown: false };
  }

  return { view: 'not-found', canonicalPath: effectivePath, isUnknown: true };
}

export function pathForView(view: AppView): string {
  switch (view) {
    case 'companion':
      return '/companion';
    case 'scanner':
      return '/scanner';
    case 'history':
      return '/history';
    case 'settings':
      return '/settings';
    case 'home':
    default:
      return '/';
  }
}
