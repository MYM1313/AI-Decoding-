import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePathname, pathForView, resolveRouteFromLocation } from './routing';

test('normalizePathname strips trailing slashes and normalizes case', () => {
  assert.equal(normalizePathname('/'), '/');
  assert.equal(normalizePathname(''), '/');
  assert.equal(normalizePathname('/companion'), '/companion');
  assert.equal(normalizePathname('/companion/'), '/companion');
  assert.equal(normalizePathname('/COMPANION///'), '/companion');
});

test('resolveRouteFromLocation keeps /companion accessible on direct load and refresh', () => {
  assert.deepEqual(resolveRouteFromLocation('/companion'), {
    view: 'companion',
    canonicalPath: '/companion',
    isUnknown: false,
  });
  assert.deepEqual(resolveRouteFromLocation('/companion/'), {
    view: 'companion',
    canonicalPath: '/companion',
    isUnknown: false,
  });
  assert.deepEqual(resolveRouteFromLocation('/companion/session', '?ref=tab'), {
    view: 'companion',
    canonicalPath: '/companion',
    isUnknown: false,
  });
  assert.deepEqual(resolveRouteFromLocation('/', '', '#/companion'), {
    view: 'companion',
    canonicalPath: '/companion',
    isUnknown: false,
  });
});

test('resolveRouteFromLocation resolves primary app routes and unknown fallback cleanly', () => {
  assert.equal(resolveRouteFromLocation('/').view, 'home');
  assert.equal(resolveRouteFromLocation('/', '?autostart=1').view, 'scanner');
  assert.equal(resolveRouteFromLocation('/scanner/').view, 'scanner');
  assert.equal(resolveRouteFromLocation('/history').view, 'history');
  assert.equal(resolveRouteFromLocation('/settings').view, 'settings');

  const unknown = resolveRouteFromLocation('/unknown-route');
  assert.equal(unknown.view, 'not-found');
  assert.equal(unknown.isUnknown, true);
});

test('pathForView maps all views to canonical paths', () => {
  assert.equal(pathForView('home'), '/');
  assert.equal(pathForView('companion'), '/companion');
  assert.equal(pathForView('scanner'), '/scanner');
  assert.equal(pathForView('history'), '/history');
  assert.equal(pathForView('settings'), '/settings');
});
