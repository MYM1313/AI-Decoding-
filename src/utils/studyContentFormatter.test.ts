import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseStudyBlocks,
  structureStudyExplanation,
} from './studyContentFormatter.ts';

test('parseStudyBlocks identifies headings, lists, examples, and key points accurately', () => {
  const input = [
    'Why It Works:',
    'Photosynthesis converts light energy into chemical energy inside chloroplasts.',
    '',
    '- Light-dependent reactions occur in thylakoids.',
    '- Calvin cycle fixes carbon in the stroma.',
    '',
    'Example: Green leaves absorb red and blue wavelengths.',
    '',
    'Key Point: Oxygen is released as a byproduct of splitting water.',
  ].join('\n');

  const blocks = parseStudyBlocks(input);
  assert.equal(blocks.some((b) => b.kind === 'heading' && b.title === 'Why It Works'), true);
  assert.equal(blocks.some((b) => b.kind === 'list' && b.items?.length === 2), true);
  assert.equal(blocks.some((b) => b.kind === 'example' && b.text?.includes('Green leaves')), true);
  assert.equal(blocks.some((b) => b.kind === 'key-point' && b.text?.includes('Oxygen')), true);
});

test('parseStudyBlocks breaks dense single-block explanations into readable paragraphs without losing text', () => {
  const dense =
    'First sentence explains the core rule clearly. Second sentence gives supporting context for the student. Third sentence compares the formula with an everyday case. Fourth sentence highlights why distractors are wrong. Fifth sentence summarizes the result cleanly.';

  const blocks = parseStudyBlocks(dense);
  assert.ok(blocks.length >= 2);
  const rejoined = blocks.map((b) => b.text).join(' ');
  assert.equal(rejoined, dense);
});

test('structureStudyExplanation separates primary takeaway from expandable additional explanation', () => {
  const input = [
    'The acceleration is proportional to the net force.',
    '',
    '1. Identify the net force acting on the mass.',
    '2. Divide net force by total mass.',
    '',
    'Key Point: Direction matches the net force vector.',
  ].join('\n');

  const structured = structureStudyExplanation(input);
  assert.equal(structured.primaryBlocks.length, 1);
  assert.equal(structured.hasAdditional, true);
  assert.equal(structured.additionalBlocks.length, 2);
});

test('stepFontScale steps cleanly across all four readable scales without out-of-bounds', async () => {
  const { FONT_SCALE_ORDER, stepFontScale } = await import(
    '../services/companion/companionPreferences.ts'
  );
  assert.deepEqual(FONT_SCALE_ORDER, ['standard', 'comfortable', 'large', 'xlarge']);
  assert.equal(stepFontScale('standard', -1), 'standard');
  assert.equal(stepFontScale('standard', 1), 'comfortable');
  assert.equal(stepFontScale('comfortable', 1), 'large');
  assert.equal(stepFontScale('large', 1), 'xlarge');
  assert.equal(stepFontScale('xlarge', 1), 'xlarge');
});
