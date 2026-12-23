import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePracticeText,
  computeContentFingerprint,
  parseMcqFromOcr,
  hasMateriallyChanged,
  hasOptionSequenceGap,
  canTriggerAiAnalysis,
  containsSensitiveBlocklistTerm,
  scrubSensitiveText,
  scrubSensitiveQuestionPayload,
} from './mcqParser';
import type { OcrSpatialLine } from '../types/study';

test('parseMcqFromOcr extracts conventional A-D MCQ questions cleanly', () => {
  const sample = [
    '1. Which planet is closest to the Sun?',
    'A. Venus',
    'B. Mercury',
    'C. Mars',
    'D. Earth',
  ].join('\n');

  const parsed = parseMcqFromOcr(sample, 0.89);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.equal(parsed.isUncertain, false);
  assert.equal(parsed.isIncomplete, false);
  assert.equal(parsed.question, '1. Which planet is closest to the Sun?');
  assert.deepEqual(parsed.options, ['A. Venus', 'B. Mercury', 'C. Mars', 'D. Earth']);
  assert.match(parsed.fingerprint, /^fp_[0-9a-f]{16}$/);
});

test('parseMcqFromOcr extracts inline single-line MCQ options and strips page numbers', () => {
  const sample = [
    'Page 12',
    'What is 2 + 2? A. 3 B. 4 C. 5 D. 6',
    '- 12 -',
  ].join('\n');

  const parsed = parseMcqFromOcr(sample, 0.84);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.equal(parsed.question, 'What is 2 + 2?');
  assert.deepEqual(parsed.options, ['A. 3', 'B. 4', 'C. 5', 'D. 6']);
});

test('parseMcqFromOcr rejects empty text and arbitrary non-question text with validationError', () => {
  const empty = parseMcqFromOcr('   \n  ', 0.5);
  assert.equal(empty.isValidPracticeQuestion, false);
  assert.match(empty.validationError ?? '', /No readable text/i);

  const randomNote = 'Chapter 4\nBiology Department Lab Room 204';
  const parsed = parseMcqFromOcr(randomNote, 0.92);
  assert.equal(parsed.isValidPracticeQuestion, false);
  assert.equal(parsed.fingerprint, '');
  assert.ok(parsed.rawText.includes('Biology Department Lab Room 204'));
  assert.match(parsed.validationError ?? '', /does not look like a complete practice question/i);
});

test('parseMcqFromOcr flags uncertainty and incomplete state when OCR confidence is low or options are missing', () => {
  const incomplete = 'Which of the following elements is a noble gas?\nA. Helium';
  const parsed = parseMcqFromOcr(incomplete, 0.45, 0.6);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.equal(parsed.isUncertain, true);
  assert.equal(parsed.isIncomplete, true);
  assert.equal(parsed.options.length, 1);
  assert.ok(parsed.uncertaintyReasons.some((r) => r.includes('Low OCR confidence')));
  assert.ok(parsed.uncertaintyReasons.some((r) => r.includes('Only one answer option')));
});

test('hasMateriallyChanged ignores minor OCR flicker but detects new questions', () => {
  const q1 = normalizePracticeText('What is the derivative of sin(x)? A. cos(x) B. -cos(x)');
  const q1Flicker = normalizePracticeText('What is the derivative of sin(x)? A. cos(x) B. -cos(x).');
  const q2 = normalizePracticeText('What is the integral of 2x dx? A. x^2 + C B. 2x^2');

  assert.equal(hasMateriallyChanged(q1, q1Flicker), false);
  assert.equal(hasMateriallyChanged(q1, q2), true);
});

test('computeContentFingerprint is stable across whitespace and option prefix variations', () => {
  const fpA = computeContentFingerprint('Solve 2x = 10', ['A. 3', 'B. 5']);
  const fpB = computeContentFingerprint('  solve   2x = 10 ', ['a) 3', 'b) 5']);
  assert.equal(fpA, fpB);
});

test('canTriggerAiAnalysis enforces cooldown throttling and session quota caps', () => {
  const ok = canTriggerAiAnalysis({
    nowMs: 10_000,
    lastRequestMs: 4_000,
    cooldownMs: 4_000,
    sessionUsed: 2,
    maxSessionRequests: 15,
  });
  assert.equal(ok.allowed, true);

  const throttled = canTriggerAiAnalysis({
    nowMs: 6_000,
    lastRequestMs: 4_000,
    cooldownMs: 4_000,
    sessionUsed: 2,
    maxSessionRequests: 15,
  });
  assert.equal(throttled.allowed, false);
  assert.equal(throttled.reason, 'throttled');

  const capped = canTriggerAiAnalysis({
    nowMs: 20_000,
    lastRequestMs: 4_000,
    cooldownMs: 4_000,
    sessionUsed: 15,
    maxSessionRequests: 15,
  });
  assert.equal(capped.allowed, false);
  assert.equal(capped.reason, 'limit-reached');
});

test('parseMcqFromOcr preserves math symbols, superscripts, subscripts, and flags unbalanced expressions', () => {
  const mathSample = [
    'Q3. Solve x² + 2x₁ - 5 = 0 for x ≥ 0?',
    'A. √6 - 1',
    'B. π / 2',
  ].join('\n');

  const parsed = parseMcqFromOcr(mathSample, 0.88);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.ok(parsed.question.includes('x²'));
  assert.ok(parsed.question.includes('≥'));
  assert.deepEqual(parsed.options, ['A. √6 - 1', 'B. π / 2']);

  const fpUnicode = computeContentFingerprint('Solve x² + H₂O = 5', ['A. 1', 'B. 2']);
  const fpAscii = computeContentFingerprint('Solve x^2 + H_2O = 5', ['A. 1', 'B. 2']);
  assert.equal(fpUnicode, fpAscii);

  const cutOffMath = 'Evaluate ∫ (x² + 1 dx\nA. x³/3 + x';
  const uncertain = parseMcqFromOcr(cutOffMath, 0.72);
  assert.equal(uncertain.isIncomplete, true);
  assert.equal(uncertain.isUncertain, true);
  assert.ok(uncertain.uncertaintyReasons.some((r) => r.includes('Unmatched parentheses')));
});

test('parseMcqFromOcr filters browser tabs, mobile clutter, solved questions, and keeps only the full question when a half question is also present', () => {
  const spatialLines: OcrSpatialLine[] = [
    { text: 'New Tab  |  Quiz Portal  |  https://practice.example.edu/exam', bbox: { x: 0.02, y: 0.01, width: 0.7, height: 0.04 } },
    { text: '10:45 AM  84%', bbox: { x: 0.8, y: 0.02, width: 0.16, height: 0.03 } },
    { text: 'WhatsApp', bbox: { x: 0.78, y: 0.25, width: 0.16, height: 0.04 } },
    { text: 'Question 1 of 20', bbox: { x: 0.08, y: 0.12, width: 0.2, height: 0.03 } },
    { text: '1. What is the boiling point of water at 1 atm?', bbox: { x: 0.08, y: 0.16, width: 0.56, height: 0.04 } },
    { text: 'A. 90°C', bbox: { x: 0.08, y: 0.21, width: 0.2, height: 0.03 } },
    { text: 'B. 100°C', bbox: { x: 0.08, y: 0.25, width: 0.2, height: 0.03 } },
    { text: 'Correct Answer: B. 100°C', bbox: { x: 0.08, y: 0.30, width: 0.35, height: 0.03 } },
    { text: 'Explanation: Water boils at 100°C at standard pressure.', bbox: { x: 0.08, y: 0.34, width: 0.55, height: 0.03 } },
    { text: '2. Which gas is most abundant in Earth’s atmosphere?', bbox: { x: 0.08, y: 0.44, width: 0.58, height: 0.04 } },
    { text: 'A. Oxygen', bbox: { x: 0.08, y: 0.49, width: 0.25, height: 0.03 } },
    { text: 'B. Nitrogen', bbox: { x: 0.08, y: 0.53, width: 0.25, height: 0.03 } },
    { text: 'C. Argon', bbox: { x: 0.08, y: 0.57, width: 0.25, height: 0.03 } },
    { text: 'D. Carbon dioxide', bbox: { x: 0.08, y: 0.61, width: 0.32, height: 0.03 } },
    // Half-cut Q3 at bottom
    { text: '3. Calculate the kinetic energy of a 4 kg object moving at...', bbox: { x: 0.08, y: 0.78, width: 0.58, height: 0.04 } },
    { text: 'A. 12 J', bbox: { x: 0.08, y: 0.83, width: 0.18, height: 0.03 } },
    { text: 'Save & Next', bbox: { x: 0.55, y: 0.94, width: 0.14, height: 0.04 } },
  ];

  const parsed = parseMcqFromOcr('', 0.91, 0.58, spatialLines);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.equal(parsed.isIncomplete, false);
  assert.equal(parsed.completeQuestions?.length, 1);
  assert.match(parsed.question, /Which gas is most abundant/);
  assert.equal(parsed.options.length, 4);
  assert.equal(parsed.rawText.includes('WhatsApp'), false);
  assert.equal(parsed.rawText.includes('Save & Next'), false);
  assert.equal(parsed.rawText.includes('boiling point'), false);
  assert.equal(parsed.rawText.includes('kinetic energy'), false);
  assert.ok(parsed.questionFocusBox);
  assert.ok(parsed.questionFocusBox!.y >= 0.43);
  assert.ok(parsed.questionFocusBox!.y + parsed.questionFocusBox!.height <= 0.66);
});

test('parseMcqFromOcr extracts two complete questions together when both are visible', () => {
  const twoQuestions = [
    'Chrome  |  File Edit View',
    '1. What is the chemical symbol for gold?',
    'A. Ag',
    'B. Au',
    'C. Fe',
    'D. Pb',
    '2. Which organelle produces ATP in eukaryotic cells?',
    'A. Ribosome',
    'B. Mitochondrion',
    'C. Golgi apparatus',
    'D. Lysosome',
    'E. Nucleus',
    'Next',
  ].join('\n');

  const parsed = parseMcqFromOcr(twoQuestions, 0.92);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.equal(parsed.isIncomplete, false);
  assert.equal(parsed.completeQuestions?.length, 2);
  assert.match(parsed.question, /Q1\. What is the chemical symbol for gold\?/);
  assert.match(parsed.question, /Q2\. Which organelle produces ATP in eukaryotic cells\?/);
  assert.equal(parsed.options.length, 9); // 4 options for Q1 + 5 options for Q2
  assert.ok(parsed.options.includes('[Q1] B. Au'));
  assert.ok(parsed.options.includes('[Q2] E. Nucleus'));
});

test('parseMcqFromOcr handles compact OCR options (A.P, A 12, C.17) and inline solved markers', () => {
  const ocrSpatial = [
    { text: 'Q1. Which planet is closest to the Sun?', bbox: { x: 0.04, y: 0.16, width: 0.45, height: 0.03 } },
    { text: 'A.Venus B. Mercury C.Mars', bbox: { x: 0.04, y: 0.2, width: 0.35, height: 0.025 } },
    { text: 'D. Earth Correct Answer:', bbox: { x: 0.04, y: 0.23, width: 0.32, height: 0.025 } },
    { text: 'B. Mercury. Explanation: Mercury orbits closest to the Sun.', bbox: { x: 0.04, y: 0.26, width: 0.55, height: 0.025 } },
    { text: 'Hey, are we meeting for lunch?', bbox: { x: 0.74, y: 0.2, width: 0.22, height: 0.03 } },
    { text: 'Q2. What is the chemical symbol for Potassium?', bbox: { x: 0.04, y: 0.32, width: 0.5, height: 0.03 } },
    { text: 'A.P', bbox: { x: 0.04, y: 0.36, width: 0.08, height: 0.025 } },
    { text: 'B. Po', bbox: { x: 0.04, y: 0.39, width: 0.08, height: 0.025 } },
    { text: 'C.K', bbox: { x: 0.04, y: 0.42, width: 0.08, height: 0.025 } },
    { text: 'D.Pt', bbox: { x: 0.04, y: 0.45, width: 0.08, height: 0.025 } },
    { text: '2. What is 3x + 5 when x = 4?', bbox: { x: 0.04, y: 0.55, width: 0.45, height: 0.03 } },
    { text: 'A 12', bbox: { x: 0.04, y: 0.59, width: 0.08, height: 0.025 } },
    { text: 'B. 15', bbox: { x: 0.04, y: 0.62, width: 0.08, height: 0.025 } },
    { text: 'C.17', bbox: { x: 0.04, y: 0.65, width: 0.08, height: 0.025 } },
    { text: 'D.19', bbox: { x: 0.04, y: 0.68, width: 0.08, height: 0.025 } },
  ];

  const parsed = parseMcqFromOcr('', 0.9, 0.58, ocrSpatial);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.equal(parsed.completeQuestions?.length, 2);
  assert.match(parsed.question, /Potassium/);
  assert.match(parsed.question, /3x \+ 5/);
  assert.ok(!/Mercury|planet/i.test(parsed.question));
  assert.ok(parsed.options.includes('[Q1] A. P'));
  assert.ok(parsed.options.includes('[Q1] C. K'));
  assert.ok(parsed.options.includes('[Q2] A. 12'));
  assert.ok(parsed.options.includes('[Q2] C. 17'));
  assert.ok(parsed.options.includes('[Q2] D. 19'));
});

test('parseMcqFromOcr restores chronological A-D option order and detects option sequence gaps below 30%', () => {
  const twoColRaw = [
    '1. Which statement is true about water?',
    'A. Freezes at 100 C',
    'C. Boils at 100 C',
    'B. Density decreases on freezing above 4 C',
    'D. Formula is CO2',
  ].join('\n');

  const parsed = parseMcqFromOcr(twoColRaw, 0.35, 0.3);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.equal(parsed.isUncertain, false);
  assert.deepEqual(parsed.options, [
    'A. Freezes at 100 C',
    'B. Density decreases on freezing above 4 C',
    'C. Boils at 100 C',
    'D. Formula is CO2',
  ]);
  assert.equal(hasOptionSequenceGap(parsed.options), false);
  assert.equal(hasOptionSequenceGap(['A. 1', 'C. 3', 'D. 4']), true);

  const belowThirty = parseMcqFromOcr(twoColRaw, 0.28);
  assert.equal(belowThirty.isUncertain, true);
});

test('sortOptionsChronologically preserves Q1 before Q2 grouping while sorting options within each question', async () => {
  const { sortOptionsChronologically } = await import('./mcqParser');
  const mixed = [
    '[Q2] D. 4',
    '[Q1] C. 30',
    '[Q2] A. 1',
    '[Q1] A. 10',
    '[Q2] B. 2',
    '[Q1] B. 20',
  ];
  assert.deepEqual(sortOptionsChronologically(mixed), [
    '[Q1] A. 10',
    '[Q1] B. 20',
    '[Q1] C. 30',
    '[Q2] A. 1',
    '[Q2] B. 2',
    '[Q2] D. 4',
  ]);
});

test('parseMcqFromOcr filters exam section headers, scoring marks, question IDs, and portal chrome', () => {
  const clutteredExamText = [
    'SECTION - 1: CHEMISTRY',
    'Question ID: 104829',
    'Marks: +4, -1',
    'Single Choice Type Question',
    'Q. 14 Which of the following compounds is an amphoteric oxide?',
    'A. Na2O',
    'B. Al2O3',
    'C. SO2',
    'D. CaO',
    'Home > Chemistry > Periodic Properties',
    'Copyright © All rights reserved',
  ].join('\n');

  const parsed = parseMcqFromOcr(clutteredExamText, 0.95);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.equal(parsed.question, 'Which of the following compounds is an amphoteric oxide?');
  assert.deepEqual(parsed.options, ['A. Na2O', 'B. Al2O3', 'C. SO2', 'D. CaO']);
});

test('parseMcqFromOcr handles [A]-[D] brackets, lowercase a)-d), and initialisms in A-D options without reordering', async () => {
  const { sortOptionsChronologically } = await import('./mcqParser');
  const bracketText = [
    'Which country signed the treaty first?',
    '[C] France',
    '[A] U.S.A.',
    '[D] Japan',
    '[B] E. coli lab',
  ].join('\n');

  const parsed = parseMcqFromOcr(bracketText, 0.92);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.deepEqual(parsed.options, [
    '[A] U.S.A.',
    '[B] E. coli lab',
    '[C] France',
    '[D] Japan',
  ]);

  const unprefixed = ['C elegans', 'A ribosome', 'Drosophila', 'B lymphocyte'];
  assert.deepEqual(sortOptionsChronologically(unprefixed), unprefixed);
});

test('parseMcqFromOcr preserves similar-looking math signs, fractions, exponents, roots, negative numbers, and multi-line equations verbatim', () => {
  const complexMath = [
    'Solve the system for x ≤ -2 and y ≠ 0:',
    '(-2)² + √(x + 8) - ∛27 = ±3/4',
    '(2x + 1)/(x - 3) × (½ ÷ 5) > -5',
    'A. -3/4 and 2^(n-1)',
    'B. +3/4 and 2^(n+1)',
    'C. −3/4 and √16',
    'D. 3×4 and x ≠ 3',
  ].join('\n');

  const parsed = parseMcqFromOcr(complexMath, 0.94);
  assert.equal(parsed.isValidPracticeQuestion, true);

  // Original line breaks inside stem are preserved (not flattened or rewritten with semicolons)
  assert.equal(
    parsed.question,
    [
      'Solve the system for x ≤ -2 and y ≠ 0:',
      '(-2)² + √(x + 8) - ∛27 = ±3/4',
      '(2x + 1)/(x - 3) × (½ ÷ 5) > -5',
    ].join('\n')
  );

  // Signs, negative prefixes, fractions, roots, exponents, and option attachments remain verbatim
  assert.deepEqual(parsed.options, [
    'A. -3/4 and 2^(n-1)',
    'B. +3/4 and 2^(n+1)',
    'C. −3/4 and √16',
    'D. 3×4 and x ≠ 3',
  ]);
  assert.equal(parsed.options[0].includes('2^(n-1)'), true);
  assert.equal(parsed.options[1].includes('+3/4'), true);
  assert.equal(parsed.options[2].includes('−3/4'), true);
  assert.equal(parsed.options[3].includes('≠'), true);

  // Concise negative-number & root expressions remain valid
  const conciseRoot = parseMcqFromOcr('√16 = ?\nA. -4\nB. 4\nC. ±2\nD. 8', 0.91);
  assert.equal(conciseRoot.isValidPracticeQuestion, true);
  assert.equal(conciseRoot.question, '√16 = ?');

  const negativeArith = parseMcqFromOcr('-5 + 3 = ?\nA. -8\nB. -2\nC. +2\nD. 8', 0.91);
  assert.equal(negativeArith.isValidPracticeQuestion, true);
  assert.equal(negativeArith.question, '-5 + 3 = ?');
});

test('parseMcqFromOcr preserves lookalike ordinary words verbatim and keeps multi-line option breaks intact', () => {
  const lookalikeWords = [
    'Which sentence uses form, from, ill, 111, book, and look accurately?',
    'A. Fill out the form from Desk 111\nbefore reading the book.',
    'B. Look at the ill dog from Desk O1.',
    'C. Take the book from the form room\non Floor 111.',
    'D. Wait for the O/0 check before\nsigning the form.',
  ].join('\n');

  const parsed = parseMcqFromOcr(lookalikeWords, 0.93);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.equal(
    parsed.question,
    'Which sentence uses form, from, ill, 111, book, and look accurately?'
  );
  assert.deepEqual(parsed.options, [
    'A. Fill out the form from Desk 111\nbefore reading the book.',
    'B. Look at the ill dog from Desk O1.',
    'C. Take the book from the form room\non Floor 111.',
    'D. Wait for the O/0 check before\nsigning the form.',
  ]);
});

test('parseMcqFromOcr parses Mettl/CUCET split-screen exam portals with unlabeled radio options and strips portal chrome', () => {
  const cleanDualPane = [
    'CUCET Mock Commerce',
    'Saved: 0 seconds ago',
    'Assessment Time: 00:21:50',
    'Finish Assessment',
    '1. MOCK English',
    '< 1 2 3 4 5 >',
    'Previous | Next',
    'Question 4',
    'QQ Revisit Later',
    'The number of students who passed the exam ____ lower than expected.',
    'Select an option',
    '& Clear Response',
    'is',
    'are',
    'None of the above.',
    'has',
    'Mettl Online Assessment © 2021-20',
    'tact us (Please add country code while dialing)',
    '+91 80471-90902',
  ].join('\n');

  const parsed = parseMcqFromOcr(cleanDualPane, 0.90);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.equal(parsed.isIncomplete, false);
  assert.equal(parsed.isUncertain, false);
  assert.equal(
    parsed.question,
    'The number of students who passed the exam ____ lower than expected.'
  );
  assert.deepEqual(parsed.options, [
    'A. is',
    'B. are',
    'C. None of the above.',
    'D. has',
  ]);
  assert.match(parsed.rawText, /Question 4/i);
  assert.ok(!/Mettl|Revisit Later|Clear Response|Finish Assessment|Assessment Time|80471/i.test(parsed.question));
});

test('parseMcqFromOcr strips garbled radio-button artifacts while preserving negative math options', () => {
  const noisy = [
    'Question 4',
    'The number of students who passed the exam lower than expected.',
    'Select an option',
    'Clear Response',
    'k i ]is',
    'O are',
    '© None of the above.',
    '~O has',
  ].join('\n');

  const parsed = parseMcqFromOcr(noisy, 0.82);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.deepEqual(parsed.options, [
    'A. is',
    'B. are',
    'C. None of the above.',
    'D. has',
  ]);

  const mathPortal = [
    'Question 7',
    'Solve x + 8 = 3 for x.',
    'Select an option',
    'Clear Response',
    '() -5',
    '[] +5',
    '○ 11',
    '○ -11',
  ].join('\n');
  const mathParsed = parseMcqFromOcr(mathPortal, 0.88);
  assert.equal(mathParsed.isValidPracticeQuestion, true);
  assert.deepEqual(mathParsed.options, ['A. -5', 'B. +5', 'C. 11', 'D. -11']);
});

test('parseMcqFromOcr keeps split-screen right-pane options even when shifted past x=0.70 from angled phone framing', () => {
  const lines: OcrSpatialLine[] = [
    { text: 'Question 4', bbox: { x: 0.14, y: 0.22, width: 0.12, height: 0.03 } },
    { text: 'The number of students who passed the exam ____ lower than expected.', bbox: { x: 0.14, y: 0.30, width: 0.42, height: 0.04 } },
    { text: 'Select an option', bbox: { x: 0.68, y: 0.22, width: 0.14, height: 0.03 } },
    { text: 'is', bbox: { x: 0.72, y: 0.30, width: 0.04, height: 0.03 } },
    { text: 'are', bbox: { x: 0.72, y: 0.38, width: 0.05, height: 0.03 } },
    { text: 'None of the above.', bbox: { x: 0.72, y: 0.46, width: 0.18, height: 0.03 } },
    { text: 'has', bbox: { x: 0.72, y: 0.54, width: 0.05, height: 0.03 } },
  ];

  const parsed = parseMcqFromOcr(lines.map((l) => l.text).join('\n'), 0.89, 0.3, lines);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.deepEqual(parsed.options, [
    'A. is',
    'B. are',
    'C. None of the above.',
    'D. has',
  ]);
});

test('scrubSensitiveText removes emails, phone numbers, standalone IDs, and blocklist terms while preserving math/currency numbers', () => {
  const dirty =
    'Question 4: Contact student@example.com or +91 80471-90902. Candidate sandhu 4521624632 — if population 1234567890 grows by 5%, what is the result?';
  const cleaned = scrubSensitiveText(dirty, 'sandhu, 99887766');
  assert.ok(!cleaned.includes('student@example.com'));
  assert.ok(!cleaned.includes('80471-90902'));
  assert.ok(!cleaned.includes('4521624632'));
  assert.ok(!/sandhu/i.test(cleaned));
  assert.ok(cleaned.includes('population 1234567890'));
  assert.equal(containsSensitiveBlocklistTerm('Header sandhu 4521', 'sandhu, 99887766'), true);
  assert.equal(containsSensitiveBlocklistTerm('The number of students', 'sandhu, 99887766'), false);
});

test('scrubSensitiveQuestionPayload cleans question/options and drops truncated Clear Re fragments', () => {
  const payload = scrubSensitiveQuestionPayload(
    {
      question: 'sandhu 4521624632 The number of students ____ lower than expected.',
      options: ['A. is', 'B. are', 'C. None of the above.', 'D. has'],
    },
    'sandhu'
  );
  assert.equal(payload.question, 'The number of students ____ lower than expected.');
  assert.deepEqual(payload.options, ['A. is', 'B. are', 'C. None of the above.', 'D. has']);

  const parsed = parseMcqFromOcr(
    [
      'Question 4',
      'Revisit La',
      'The number of students who passed the exam ____ lower than expected.',
      'Select an option',
      'Clear Re',
      'is',
      'are',
      'None of the above.',
      'has',
    ].join('\n'),
    0.88
  );
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.deepEqual(parsed.options, [
    'A. is',
    'B. are',
    'C. None of the above.',
    'D. has',
  ]);
});


test('parseMcqFromOcr strips standalone radio-circle OCR lines (o, [e), (o)) from browser-preprocessed split-screen scans', () => {
  const browserOcr = [
    'Question 4',
    'The number of students who passed the exam ____ lower than expected.',
    'Select an option',
    'o',
    'is',
    'are',
    '[e)',
    'o',
    'None of the above.',
    'has',
  ].join('\n');

  const parsed = parseMcqFromOcr(browserOcr, 0.85);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.equal(parsed.isIncomplete, false);
  assert.deepEqual(parsed.options, [
    'A. is',
    'B. are',
    'C. None of the above.',
    'D. has',
  ]);
});

test('parseMcqFromOcr strips repeating diagonal watermark stamp lines (student name and ID) without hardcoding', () => {
  const stamped = [
    'Question 4',
    'sandhu 4521624632',
    'The number of students who passed the exam ____ lower than expected.',
    'sandhu 4521624632',
    'Select an option',
    'sandhu 4521624632',
    'is',
    'are',
    'None of the above.',
    'has',
    'sandhu 4521624632',
  ].join('\n');

  const parsed = parseMcqFromOcr(stamped, 0.85);
  assert.equal(parsed.isValidPracticeQuestion, true);
  assert.equal(
    parsed.question,
    'The number of students who passed the exam ____ lower than expected.'
  );
  assert.ok(!/sandhu|4521624632/i.test(parsed.question));
  assert.deepEqual(parsed.options, [
    'A. is',
    'B. are',
    'C. None of the above.',
    'D. has',
  ]);
});





