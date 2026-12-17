import test from 'node:test';
import assert from 'node:assert/strict';
import {
  arrangeOptionsForLayout,
  extractSuppliedOptionLabel,
  hasExplicitOptionLabels,
  resolveEffectiveOptionLayout,
} from './optionLayout';

test('Layout 1 (vertical-pairs) places A top-left, B below A, C right of A, D below C while preserving text', () => {
  const options = ['A. Alpha', 'B. Beta', 'C. Gamma', 'D. Delta'];
  const slots = arrangeOptionsForLayout(options, 'vertical-pairs');

  assert.equal(slots.length, 4);
  assert.deepEqual(
    slots.map((s) => ({ text: s.rawText, label: s.sourceLabel, row: s.row, col: s.col, slot: s.slotId })),
    [
      { text: 'A. Alpha', label: 'A', row: 1, col: 1, slot: 'r1c1' },
      { text: 'B. Beta', label: 'B', row: 2, col: 1, slot: 'r2c1' },
      { text: 'C. Gamma', label: 'C', row: 1, col: 2, slot: 'r1c2' },
      { text: 'D. Delta', label: 'D', row: 2, col: 2, slot: 'r2c2' },
    ]
  );
});

test('Layout 2 (horizontal-pairs) places A top-left, B right of A, C below A, D below B while preserving text', () => {
  const options = ['A. Alpha', 'B. Beta', 'C. Gamma', 'D. Delta'];
  const slots = arrangeOptionsForLayout(options, 'horizontal-pairs');

  assert.equal(slots.length, 4);
  assert.deepEqual(
    slots.map((s) => ({ text: s.rawText, label: s.sourceLabel, row: s.row, col: s.col, slot: s.slotId })),
    [
      { text: 'A. Alpha', label: 'A', row: 1, col: 1, slot: 'r1c1' },
      { text: 'B. Beta', label: 'B', row: 1, col: 2, slot: 'r1c2' },
      { text: 'C. Gamma', label: 'C', row: 2, col: 1, slot: 'r2c1' },
      { text: 'D. Delta', label: 'D', row: 2, col: 2, slot: 'r2c2' },
    ]
  );
});

test('arrangeOptionsForLayout preserves association between labels and text verbatim without swapping or reordering', () => {
  const customOrder = ['D. Fourth', 'B. Second', 'A. First', 'C. Third'];
  const vertical = arrangeOptionsForLayout(customOrder, 'vertical-pairs');
  assert.deepEqual(
    vertical.map((s) => [s.sourceLabel, s.rawText]),
    [
      ['D', 'D. Fourth'],
      ['B', 'B. Second'],
      ['A', 'A. First'],
      ['C', 'C. Third'],
    ]
  );
});

test('unlabeled practice material defaults automatically to Layout 1 (vertical-pairs) and adds no synthetic labels', () => {
  const unlabeled = ['Oxygen', 'Nitrogen', 'Argon', 'Neon'];
  assert.equal(hasExplicitOptionLabels(unlabeled), false);
  assert.equal(extractSuppliedOptionLabel('Nitrogen'), null);

  // Even if preferredLayout is horizontal-pairs, unlabeled options default to vertical-pairs (Layout 1)
  assert.equal(
    resolveEffectiveOptionLayout({
      options: unlabeled,
      preferredLayout: 'horizontal-pairs',
      cardOverrideLayout: null,
    }),
    'vertical-pairs'
  );

  const slots = arrangeOptionsForLayout(unlabeled, 'vertical-pairs');
  assert.deepEqual(
    slots.map((s) => ({ text: s.rawText, sourceLabel: s.sourceLabel, slot: s.slotId })),
    [
      { text: 'Oxygen', sourceLabel: null, slot: 'r1c1' },
      { text: 'Nitrogen', sourceLabel: null, slot: 'r2c1' },
      { text: 'Argon', sourceLabel: null, slot: 'r1c2' },
      { text: 'Neon', sourceLabel: null, slot: 'r2c2' },
    ]
  );
});

test('explicitly labeled options respect user preference and per-card toggle between Layout 1 and Layout 2', () => {
  const labeled = ['(A) -5', '(B) 3/4', '(C) √16', '(D) 2²'];
  assert.equal(hasExplicitOptionLabels(labeled), true);
  assert.equal(
    resolveEffectiveOptionLayout({ options: labeled, preferredLayout: 'horizontal-pairs' }),
    'horizontal-pairs'
  );
  assert.equal(
    resolveEffectiveOptionLayout({
      options: labeled,
      preferredLayout: 'horizontal-pairs',
      cardOverrideLayout: 'vertical-pairs',
    }),
    'vertical-pairs'
  );
});
