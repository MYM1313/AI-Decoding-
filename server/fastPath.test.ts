import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzePracticeQuestion,
  buildNaraRouterChatPayload,
  DEFAULT_NARAROUTER_BASE_URL,
  DEFAULT_NARAROUTER_FALLBACK_MODEL,
  DEFAULT_NARAROUTER_FAST_MODEL,
  DEFAULT_NARAROUTER_MODEL,
  DEFAULT_NARAROUTER_REASONING_MODEL,
  getNaraRouterConfig,
  type NaraRouterRuntimeConfig,
} from './naraRouterService.ts';
import { NaraRouterKeyPool } from './naraRouterPool.ts';
import { NaraRouterRateLimiter } from './naraRouterLimiter.ts';
import {
  classifyAiRoutingTier,
  classifyQuestionComplexity,
  trySolveDeterministicFastPath,
} from './practiceVerifier.ts';

const TEST_CONFIG: NaraRouterRuntimeConfig = {
  baseUrl: DEFAULT_NARAROUTER_BASE_URL,
  model: DEFAULT_NARAROUTER_MODEL,
  visionModel: DEFAULT_NARAROUTER_MODEL,
  timeoutMs: 10000,
  rpmLimit: 30,
};

function makeTestPool() {
  return new NaraRouterKeyPool(() => ({
    NARAROUTER_API_KEY_1: 'test-key-redacted-1111',
  }));
}

function makeTestLimiter() {
  return new NaraRouterRateLimiter({ maxRequests: 30, windowMs: 60_000 });
}

test('analyzePracticeQuestion resolves easy deterministic questions instantly with zero upstream API calls and full independent verification', async () => {
  let apiCalls = 0;
  const spyFetch: typeof fetch = async () => {
    apiCalls++;
    throw new Error('Upstream API should not be called for verified deterministic fast-path questions');
  };

  const t0 = performance.now();

  const arithMcq = await analyzePracticeQuestion(
    {
      question: '25 + 17 = ?',
      options: ['A. 32', 'B. 42', 'C. 52', 'D. 62'],
      ocrConfidence: 0.92,
    },
    { config: TEST_CONFIG, keyPool: makeTestPool(), limiter: makeTestLimiter(), fetchImpl: spyFetch }
  );
  assert.equal(arithMcq.correctOption, 'B');
  assert.equal(arithMcq.answer, '42');
  assert.equal(arithMcq.routingTier, 'instant-local');
  assert.equal(arithMcq.apiKeyLabel, 'local');
  assert.equal(arithMcq.verification?.verified, true);
  assert.ok((arithMcq.verification?.checksPerformed.length ?? 0) >= 2);
  assert.ok(arithMcq.confidence >= 0.95);
  assert.equal(arithMcq.isIncomplete, false);

  const linearEq = await analyzePracticeQuestion(
    {
      question: 'Solve for x: 2x + 4 = 10',
      options: ['A. x = 2', 'B. x = 3', 'C. x = 4', 'D. x = 7'],
      ocrConfidence: 0.91,
    },
    { config: TEST_CONFIG, keyPool: makeTestPool(), limiter: makeTestLimiter(), fetchImpl: spyFetch }
  );
  assert.equal(linearEq.correctOption, 'B');
  assert.equal(linearEq.answer, 'x = 3');
  assert.equal(linearEq.verification?.verified, true);

  const pct = await analyzePracticeQuestion(
    {
      question: 'What is 15% of 80?',
      options: ['10', '12', '15', '18'],
      ocrConfidence: 0.9,
    },
    { config: TEST_CONFIG, keyPool: makeTestPool(), limiter: makeTestLimiter(), fetchImpl: spyFetch }
  );
  // Preserves top-to-bottom order for unlabeled options -> 2nd option is B ("12")
  assert.equal(pct.correctOption, 'B');
  assert.equal(pct.answer, '12');
  assert.equal(pct.verification?.verified, true);

  const subst = await analyzePracticeQuestion(
    {
      question: 'If x = 4, what is 2x + 3?',
      ocrConfidence: 0.95,
    },
    { config: TEST_CONFIG, keyPool: makeTestPool(), limiter: makeTestLimiter(), fetchImpl: spyFetch }
  );
  assert.equal(subst.answer, '11');
  assert.equal(subst.verification?.verified, true);

  const unitConv = await analyzePracticeQuestion(
    {
      question: 'Convert 36 km/h to m/s',
      options: ['A. 5 m/s', 'B. 10 m/s', 'C. 15 m/s', 'D. 36 m/s'],
    },
    { config: TEST_CONFIG, keyPool: makeTestPool(), limiter: makeTestLimiter(), fetchImpl: spyFetch }
  );
  assert.equal(unitConv.correctOption, 'B');
  assert.equal(unitConv.answer, '10 m/s');
  assert.equal(unitConv.verification?.verified, true);

  const elapsedMs = performance.now() - t0;
  assert.equal(apiCalls, 0);
  assert.ok(elapsedMs < 200, `Expected instant deterministic batch (<200ms), took ${elapsedMs.toFixed(2)}ms`);
});

test('trySolveDeterministicFastPath solves unambiguous English is/am/are fill-in-the-blanks instantly and defers ambiguous grammar to AI', async () => {
  let apiCalls = 0;
  const spyFetch: typeof fetch = async () => {
    apiCalls++;
    throw new Error('Should solve crisp deterministic grammar locally without AI');
  };

  // Real exam screenshot question: "The number of students who passed the exam ____ lower than expected."
  const numberOfRes = await analyzePracticeQuestion(
    {
      question: 'Question 4: The number of students who passed the exam ____ lower than expected.',
      options: ['A. is', 'B. are', 'C. None of the above.', 'D. has'],
      ocrConfidence: 0.91,
    },
    { config: TEST_CONFIG, keyPool: makeTestPool(), limiter: makeTestLimiter(), fetchImpl: spyFetch }
  );
  assert.equal(numberOfRes.correctOption, 'A');
  assert.equal(numberOfRes.answer, 'is');
  assert.equal(numberOfRes.routingTier, 'instant-local');
  assert.equal(numberOfRes.verification?.verified, true);

  // Indisputable 1st/3rd person pronoun subject-verb agreement
  const firstPersonRes = trySolveDeterministicFastPath({
    question: 'I ____ going to the library.',
    options: ['A. is', 'B. am', 'C. are', 'D. has'],
    ocrConfidence: 0.95,
    hasImage: false,
  });
  assert.ok(firstPersonRes);
  assert.equal(firstPersonRes.correctOption, 'B');
  assert.equal(firstPersonRes.answer, 'am');
  assert.equal(firstPersonRes.solverKind, 'english-grammar');

  const pluralPronounRes = trySolveDeterministicFastPath({
    question: 'They ____ ready for the test.',
    options: ['A. is', 'B. am', 'C. are'],
    ocrConfidence: 0.94,
    hasImage: false,
  });
  assert.ok(pluralPronounRes);
  assert.equal(pluralPronounRes.correctOption, 'C');
  assert.equal(pluralPronounRes.answer, 'are');

  // Ambiguous present vs past tense must return null (defer to fast AI tier)
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'She ____ happy.',
      options: ['A. is', 'B. was', 'C. are'],
      ocrConfidence: 0.95,
      hasImage: false,
    }),
    null
  );

  // Subjunctive / conditional must return null (defer to AI)
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'If I ____ rich, I would travel.',
      options: ['A. was', 'B. were', 'C. am'],
      ocrConfidence: 0.95,
      hasImage: false,
    }),
    null
  );

  // Ambiguous active perfect vs passive voice must return null (defer to AI)
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'She ____ written the report.',
      options: ['A. is', 'B. has', 'C. are'],
      ocrConfidence: 0.95,
      hasImage: false,
    }),
    null
  );

  assert.equal(apiCalls, 0);
});

test('trySolveDeterministicFastPath rejects ambiguous, missing-context, gapped-option, mismatched, and low-confidence inputs', () => {
  // Ambiguous precedence must NOT fast-solve
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'Evaluate 6 ÷ 2(1 + 2)',
      options: ['A. 1', 'B. 9'],
      ocrConfidence: 0.95,
      hasImage: false,
    }),
    null
  );

  // Missing visual context must NOT fast-solve
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'According to the graph shown above, what is 2 + 2?',
      options: ['A. 4', 'B. 5'],
      ocrConfidence: 0.95,
      hasImage: false,
    }),
    null
  );

  // Gapped option labels must NOT fast-solve
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'What is 25 + 17?',
      options: ['A. 32', 'C. 42', 'D. 62'],
      ocrConfidence: 0.95,
      hasImage: false,
    }),
    null
  );

  // Duplicate option labels must NOT fast-solve
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'What is 25 + 17?',
      options: ['A. 32', 'A. 42', 'C. 52'],
      ocrConfidence: 0.95,
      hasImage: false,
    }),
    null
  );

  // Mismatched options must NOT fast-solve (falls back to AI / Vision / honest abstention)
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'What is 25 + 17?',
      options: ['A. 10', 'B. 20', 'C. 30', 'D. 40'],
      ocrConfidence: 0.95,
      hasImage: false,
    }),
    null
  );

  // Low OCR confidence must NOT fast-solve
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'What is 25 + 17?',
      options: ['A. 32', 'B. 42'],
      ocrConfidence: 0.55,
      hasImage: false,
    }),
    null
  );

  // Image request without high OCR confidence or with risky integral notation must NOT fast-solve
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'What is 25 + 17?',
      options: ['A. 32', 'B. 42'],
      hasImage: true,
    }),
    null
  );
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'Evaluate ∫_0^2 (3x^2 + 2) dx',
      options: ['A. 10', 'B. 12'],
      ocrConfidence: 0.9,
      hasImage: true,
    }),
    null
  );
});

test('buildNaraRouterChatPayload uses compact token ceiling and omits repeated instructions/explanation prose', () => {
  const simpleText = buildNaraRouterChatPayload(
    {
      question: 'Which planet is closest to the Sun?',
      options: ['A. Venus', 'B. Mercury', 'C. Earth', 'D. Mars'],
    },
    TEST_CONFIG
  );
  assert.equal(simpleText.hasImage, false);
  assert.equal(simpleText.routingTier, 'fast-easy');
  assert.ok(simpleText.body.max_tokens <= 200, `Expected compact max_tokens <= 200, got ${simpleText.body.max_tokens}`);
  assert.doesNotMatch(String(simpleText.body.messages[1].content), /concise|Keep "explanation"/i);
  assert.match(String(simpleText.body.messages[0].content), /Do NOT generate any explanation/i);

  const complexText = buildNaraRouterChatPayload(
    {
      question: 'Which of the following is NOT true about enzymes?',
      options: ['A. Lower activation energy', 'B. Consumed permanently'],
    },
    TEST_CONFIG
  );
  assert.equal(complexText.routingTier, 'deep-math');
  assert.ok(complexText.body.max_tokens <= 260, `Expected compact moderate max_tokens <= 260, got ${complexText.body.max_tokens}`);
});

test('Dynamic routing classifies easy vs moderate vs difficult math/logic and routes models, prompts, and token budgets cleanly', async () => {
  // Plain English "work" sentence stays simple/fast-easy, NOT math-complex
  assert.equal(
    classifyQuestionComplexity('He goes to work by bus every day.', ['A. True', 'B. False']),
    'simple'
  );
  assert.equal(
    classifyAiRoutingTier({
      question: 'Synonym of ubiquitous?',
      options: ['A. Rare', 'B. Omnipresent', 'C. Hidden', 'D. Brief'],
    }),
    'fast-easy'
  );
  assert.equal(
    classifyAiRoutingTier({
      question: 'A train moving at 72 km/h crosses a 180 m bridge in 20 seconds. Find its length.',
      options: ['A. 180 m', 'B. 220 m', 'C. 240 m', 'D. 260 m'],
    }),
    'deep-math'
  );
  assert.equal(
    classifyAiRoutingTier({
      question: 'Find the compound interest on $1000 at 10% per annum for 2 years.',
      options: ['A. $200', 'B. $210', 'C. $220', 'D. $240'],
    }),
    'deep-math'
  );

  const runtimeCfg = getNaraRouterConfig({ NARAROUTER_FAST_MODEL: 'custom-fast-model' });
  assert.equal(runtimeCfg.fastModel, 'custom-fast-model');
  assert.equal(runtimeCfg.reasoningModel, DEFAULT_NARAROUTER_REASONING_MODEL);
  assert.equal(getNaraRouterConfig({}).fastModel, DEFAULT_NARAROUTER_FAST_MODEL);

  const easyBuilt = buildNaraRouterChatPayload(
    {
      question: 'What is a synonym of rapid?',
      options: ['A. Slow', 'B. Fast', 'C. Weak', 'D. Quiet'],
    },
    runtimeCfg
  );
  assert.equal(easyBuilt.routingTier, 'fast-easy');
  assert.equal(easyBuilt.selectedModel, 'custom-fast-model');
  assert.ok(easyBuilt.body.max_tokens <= 160);
  assert.ok(String(easyBuilt.body.messages[0].content).length < 700);

  const hardMathBuilt = buildNaraRouterChatPayload(
    {
      question: 'Find the compound interest on $1000 at 10% per annum compounded annually for 2 years.',
      options: ['A. $200', 'B. $210', 'C. $220', 'D. $240'],
    },
    runtimeCfg
  );
  assert.equal(hardMathBuilt.routingTier, 'deep-math');
  assert.equal(hardMathBuilt.selectedModel, DEFAULT_NARAROUTER_REASONING_MODEL);
  assert.ok(hardMathBuilt.body.max_tokens >= 380);
  assert.match(String(hardMathBuilt.body.messages[0].content), /Complex quantitative\/logic mode/i);

  // Live analyzePracticeQuestion routes easy question to fastModel with strictly 1 request,
  // and gracefully falls back if fastModel returns 404
  const seenModels: string[] = [];
  const fastResult = await analyzePracticeQuestion(
    {
      question: 'What is a synonym of rapid?',
      options: ['A. Slow', 'B. Fast', 'C. Weak', 'D. Quiet'],
    },
    {
      config: runtimeCfg,
      keyPool: makeTestPool(),
      limiter: makeTestLimiter(),
      maxAttempts: 1,
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body)) as { model: string };
        seenModels.push(parsed.model);
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    hasQuestion: true,
                    question: 'What is a synonym of rapid?',
                    options: ['A. Slow', 'B. Fast', 'C. Weak', 'D. Quiet'],
                    correctOption: 'B',
                    answer: 'Fast',
                    confidence: 0.99,
                    ambiguity: '',
                    isIncomplete: false,
                  }),
                },
              },
            ],
          }),
          { status: 200 }
        );
      },
    }
  );
  assert.deepEqual(seenModels, ['custom-fast-model']);
  assert.equal(fastResult.routingTier, 'fast-easy');
  assert.equal(fastResult.modelUsed, 'custom-fast-model');
  assert.equal(fastResult.correctOption, 'B');

  // Verify fallback from fastModel to standard model on 404
  const fallbackSeen: string[] = [];
  const fbRes = await analyzePracticeQuestion(
    {
      question: 'Which ocean is the largest?',
      options: ['A. Atlantic', 'B. Pacific', 'C. Indian', 'D. Arctic'],
    },
    {
      config: runtimeCfg,
      keyPool: makeTestPool(),
      limiter: makeTestLimiter(),
      maxAttempts: 1,
      suppressFailureLog: true,
      fetchImpl: async (_url, init) => {
        const parsed = JSON.parse(String(init?.body)) as { model: string };
        fallbackSeen.push(parsed.model);
        if (parsed.model === 'custom-fast-model') {
          return new Response(JSON.stringify({ error: 'Model unavailable' }), { status: 404 });
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    hasQuestion: true,
                    question: 'Which ocean is the largest?',
                    options: ['A. Atlantic', 'B. Pacific', 'C. Indian', 'D. Arctic'],
                    correctOption: 'B',
                    answer: 'Pacific',
                    confidence: 0.99,
                    ambiguity: '',
                    isIncomplete: false,
                  }),
                },
              },
            ],
          }),
          { status: 200 }
        );
      },
    }
  );
  assert.deepEqual(fallbackSeen, ['custom-fast-model', DEFAULT_NARAROUTER_MODEL]);
  assert.equal(fbRes.modelUsed, DEFAULT_NARAROUTER_MODEL);
  assert.equal(fbRes.routingTier, 'fast-easy');
  assert.equal(DEFAULT_NARAROUTER_FALLBACK_MODEL, 'mistral-medium-free');
});

test('Dynamic routing covers balanced-moderate text, image-backed fast-easy vs deep-math vision routing, and X-Routing-Tier headers', async () => {
  const { executeAnalyzePracticeRequest } = await import('./practiceHandler.ts');

  const multiCfg = getNaraRouterConfig({
    NARAROUTER_MODEL: 'standard-model',
    NARAROUTER_VISION_MODEL: 'vision-model',
    NARAROUTER_FAST_MODEL: 'fast-model',
    NARAROUTER_REASONING_MODEL: 'reasoning-model',
  });

  // 1. Moderate text (wordy / multi-sentence / threshold phrasing without heavy symbolic math) -> balanced-moderate
  const moderateQuestion =
    'A local library has at least 400 science books and more than 250 history books on the shelf. Yesterday the librarian cataloged 30 newly donated magazines. Which section holds more items?';
  const moderateBuilt = buildNaraRouterChatPayload(
    {
      question: moderateQuestion,
      options: ['A. Science', 'B. History', 'C. Magazines', 'D. Equal'],
    },
    multiCfg
  );
  assert.equal(moderateBuilt.routingTier, 'balanced-moderate');
  assert.equal(moderateBuilt.selectedModel, 'standard-model');
  assert.ok(moderateBuilt.body.max_tokens >= 220 && moderateBuilt.body.max_tokens <= 760);
  assert.doesNotMatch(String(moderateBuilt.body.messages[0].content), /Complex quantitative\/logic mode/i);
  assert.match(String(moderateBuilt.body.messages[0].content), /Academic practice-question solver/i);

  // 2. Image-backed easy question -> routingTier stays fast-easy, selects visionModel (NOT text-only fastModel)
  const tinyPngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAEklEQVR4nGP8z4APMOGVHbHSAEEsAROxCnMTAAAAAElFTkSuQmCC';
  const fastImageBuilt = buildNaraRouterChatPayload(
    {
      imageBase64: tinyPngBase64,
      mimeType: 'image/png',
      question: 'Synonym of rapid?',
      options: ['A. Slow', 'B. Fast'],
      ocrConfidence: 0.72,
    },
    multiCfg
  );
  assert.equal(fastImageBuilt.routingTier, 'fast-easy');
  assert.equal(fastImageBuilt.hasImage, true);
  assert.equal(fastImageBuilt.selectedModel, 'vision-model');
  assert.ok(fastImageBuilt.body.max_tokens >= 240);

  // 3. Image-backed complex math question -> deep-math, selects reasoningModel + generous reasoning budget
  const deepImageBuilt = buildNaraRouterChatPayload(
    {
      imageBase64: tinyPngBase64,
      mimeType: 'image/png',
      question: 'Evaluate ∫_0^2 (3x^2 + 2x) dx',
      options: ['A. 10', 'B. 12', 'C. 14', 'D. 16'],
      ocrConfidence: 0.85,
    },
    multiCfg
  );
  assert.equal(deepImageBuilt.routingTier, 'deep-math');
  assert.equal(deepImageBuilt.selectedModel, 'reasoning-model');
  assert.ok(deepImageBuilt.body.max_tokens >= 460);
  assert.match(String(deepImageBuilt.body.messages[0].content), /Complex quantitative\/logic mode/i);

  // 4. Image with omitted OCR hint (clean cropped fallback) -> balanced-moderate + visionModel
  const blankHintImageBuilt = buildNaraRouterChatPayload(
    {
      imageBase64: tinyPngBase64,
      mimeType: 'image/png',
    },
    multiCfg
  );
  assert.equal(blankHintImageBuilt.routingTier, 'balanced-moderate');
  assert.equal(blankHintImageBuilt.selectedModel, 'vision-model');

  // 5. executeAnalyzePracticeRequest emits X-Routing-Tier header on both instant-local and AI tiers
  const instantOutcome = await executeAnalyzePracticeRequest({
    question: 'I ____ excited for the trip.',
    options: ['A. is', 'B. am', 'C. are'],
    ocrConfidence: 0.96,
  });
  assert.equal(instantOutcome.status, 200);
  assert.equal(instantOutcome.headers?.['X-Routing-Tier'], 'instant-local');
  assert.equal((instantOutcome.body as { correctOption: string }).correctOption, 'B');

  const moderateOutcome = await executeAnalyzePracticeRequest(
    {
      question: moderateQuestion,
      options: ['A. Science', 'B. History', 'C. Magazines', 'D. Equal'],
    },
    undefined,
    undefined,
    {
      analyzerFn: async (req) => ({
        hasQuestion: true,
        question: req.question ?? moderateQuestion,
        options: req.options ?? [],
        correctOption: 'A',
        answer: 'Science',
        explanation: '',
        confidence: 0.95,
        ambiguity: '',
        isIncomplete: false,
        provider: 'nararouter',
        routingTier: classifyAiRoutingTier({
          question: req.question,
          options: req.options,
          hasImage: false,
        }),
        modelUsed: 'standard-model',
      }),
    }
  );
  assert.equal(moderateOutcome.status, 200);
  assert.equal(moderateOutcome.headers?.['X-Routing-Tier'], 'balanced-moderate');
  assert.equal(moderateOutcome.headers?.['X-Model-Used'], 'standard-model');
});

test('Deterministic grammar fast-path handles copula-vs-have disambiguation and defers compound/correlative subjects', () => {
  // Adjective complement ("happy") cleanly picks "is" over "has"
  const copulaAdj = trySolveDeterministicFastPath({
    question: 'He ____ happy today.',
    options: ['A. is', 'B. am', 'C. are', 'D. has'],
    ocrConfidence: 0.95,
    hasImage: false,
  });
  assert.ok(copulaAdj);
  assert.equal(copulaAdj.correctOption, 'A');
  assert.equal(copulaAdj.answer, 'is');

  // "A number of" takes plural "are" even when singular distractor "has" is present
  const aNumberOf = trySolveDeterministicFastPath({
    question: 'A number of students ____ absent today.',
    options: ['A. is', 'B. am', 'C. are', 'D. has'],
    ocrConfidence: 0.95,
    hasImage: false,
  });
  assert.ok(aNumberOf);
  assert.equal(aNumberOf.correctOption, 'C');
  assert.equal(aNumberOf.answer, 'are');

  // Mixed noun phrase ("He ____ a car.") with both "is" and "has" must defer to AI rather than guessing
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'He ____ a car.',
      options: ['A. is', 'B. am', 'C. are', 'D. has'],
      ocrConfidence: 0.95,
      hasImage: false,
    }),
    null
  );

  // Correlative / compound subjects defer safely to AI
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'Neither he nor his friends ____ ready.',
      options: ['A. is', 'B. am', 'C. are'],
      ocrConfidence: 0.95,
      hasImage: false,
    }),
    null
  );
  assert.equal(
    trySolveDeterministicFastPath({
      question: 'One of the students who passed ____ absent.',
      options: ['A. is', 'B. are', 'C. were'],
      ocrConfidence: 0.95,
      hasImage: false,
    }),
    null
  );
});

