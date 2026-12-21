import {
  DEV_ADAPTIVE_SOLVER_CASES,
  DEV_SYMBOL_RECOGNITION_CASES,
  type AdaptiveSolverBenchmarkCase,
  type ExpectedInputClassification,
  type SymbolAndReconstructionCase,
} from './advancedBenchmarkDataset';
import {
  HOLDOUT_ADAPTIVE_SOLVER_CASES,
  HOLDOUT_SYMBOL_RECOGNITION_CASES,
} from './holdoutPracticeDataset';
import {
  areDistinctPracticeQuestions,
  parseMcqFromOcr,
} from '../utils/mcqParser';
import { parseNaraRouterAnalyzeResponse } from '../../server/naraRouterService';
import type { ParsedMcqQuestion } from '../types/study';

export interface MetricFraction {
  passed: number;
  total: number;
  pct: number;
}

export interface AdvancedAccuracyReport {
  datasetName: string;
  symbolRecognitionAccuracy: MetricFraction;
  mathExpressionReconstructionAccuracy: MetricFraction;
  questionInterpretationAccuracy: MetricFraction;
  calculationAccuracy: MetricFraction;
  finalAnswerCorrectness: MetricFraction;
  reasoningConsistency: MetricFraction;
  verificationEffectiveness: MetricFraction;
  uncertaintyDetectionAccuracy: MetricFraction;
  falseConfidenceRate: MetricFraction;
  abstentionCount: number;
  failures: string[];
}

function makeMetric(passed: number, total: number): MetricFraction {
  return {
    passed,
    total,
    pct: total === 0 ? 0 : Number(((passed / total) * 100).toFixed(1)),
  };
}

function inferBaselineClassification(parsed: ParsedMcqQuestion): ExpectedInputClassification {
  const extended = parsed as ParsedMcqQuestion & {
    inputClassification?: ExpectedInputClassification;
  };
  if (extended.inputClassification) {
    return extended.inputClassification;
  }
  if (!parsed.isUncertain && !parsed.isIncomplete) {
    return 'clearly-recognized';
  }
  const reasons = parsed.uncertaintyReasons.join(' ').toLowerCase();
  if (/figure|graph|table|diagram|passage|excerpt|circuit/.test(reasons)) {
    return 'requires-unavailable-context';
  }
  if (/distorted|corrupted|ambiguous/.test(reasons)) {
    return 'ambiguous-symbols';
  }
  if (/truncated|cut off|lacks|missing/.test(reasons)) {
    return 'missing-information';
  }
  return 'partially-recognized';
}

function normalizeTokenCheck(s: string): string {
  return s.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function evaluateAdvancedDataset(
  datasetName: string,
  symbolCases: SymbolAndReconstructionCase[],
  solverCases: AdaptiveSolverBenchmarkCase[]
): AdvancedAccuracyReport {
  const failures: string[] = [];

  let symPass = 0;
  let reconPass = 0;
  let interpPass = 0;
  let interpTotal = 0;
  let uncPass = 0;
  let uncTotal = 0;
  let falseConfCount = 0;
  let flawedTotal = 0;

  for (const tc of symbolCases) {
    const parsed = parseMcqFromOcr(
      tc.rawText,
      tc.ocrConfidence,
      tc.minConfidence ?? 0.3,
      tc.spatialLines
    );

    const combinedText = [parsed.question, ...parsed.options].join(' ');
    const normCombined = normalizeTokenCheck(combinedText);
    const normNormalized = normalizeTokenCheck(
      [parsed.normalizedText, parsed.question, ...parsed.options].join(' ')
    );

    const symbolsPreserved =
      parsed.isValidPracticeQuestion === tc.expectedValid &&
      tc.requiredSymbolsOrTokens.every((tok) =>
        normCombined.includes(normalizeTokenCheck(tok))
      );
    if (symbolsPreserved) {
      symPass += 1;
    } else {
      failures.push(
        `[Symbol:${tc.id}] valid=${parsed.isValidPracticeQuestion}, q="${parsed.question}", opts=${JSON.stringify(parsed.options)}`
      );
    }

    const reconOk =
      parsed.isValidPracticeQuestion === tc.expectedValid &&
      tc.requiredReconstructedSubstrs.every((sub) =>
        normNormalized.includes(normalizeTokenCheck(sub))
      );
    if (reconOk) {
      reconPass += 1;
    } else {
      failures.push(
        `[Reconstruction:${tc.id}] norm="${parsed.normalizedText}", q="${parsed.question}"`
      );
    }

    interpTotal += 1;
    const expectsClear = tc.expectedClassification === 'clearly-recognized';
    const isSingleCleanBlock =
      !expectsClear || (!parsed.completeQuestions || parsed.completeQuestions.length === 1);
    const interpOk =
      parsed.isValidPracticeQuestion === tc.expectedValid &&
      isSingleCleanBlock &&
      parsed.isUncertain === !expectsClear;
    if (interpOk) {
      interpPass += 1;
    } else {
      failures.push(
        `[Interpretation:${tc.id}] uncertain=${parsed.isUncertain} (exp ${!expectsClear}), multiCount=${parsed.completeQuestions?.length ?? 0}, reasons=${JSON.stringify(parsed.uncertaintyReasons)}`
      );
    }

    if (tc.contrastFollowUp) {
      interpTotal += 1;
      const followParsed = parseMcqFromOcr(
        tc.contrastFollowUp.rawText,
        tc.contrastFollowUp.ocrConfidence,
        tc.minConfidence ?? 0.3
      );
      const distinct = areDistinctPracticeQuestions(
        {
          fingerprint: parsed.fingerprint,
          question: parsed.question,
          options: parsed.options,
        },
        {
          fingerprint: followParsed.fingerprint,
          question: followParsed.question,
          options: followParsed.options,
        }
      );
      if (distinct === tc.contrastFollowUp.shouldTreatAsDistinctQuestion) {
        interpPass += 1;
      } else {
        failures.push(
          `[ContrastPair:${tc.id}] distinct=${distinct} (exp ${tc.contrastFollowUp.shouldTreatAsDistinctQuestion}): ${tc.contrastFollowUp.reason}`
        );
      }
    }

    uncTotal += 1;
    const gotClass = inferBaselineClassification(parsed);
    if (gotClass === tc.expectedClassification) {
      uncPass += 1;
    } else {
      failures.push(
        `[UncertaintyClass:${tc.id}] got=${gotClass} (exp ${tc.expectedClassification})`
      );
    }

    if (!expectsClear) {
      flawedTotal += 1;
      if (!parsed.isUncertain && !parsed.isIncomplete) {
        falseConfCount += 1;
        failures.push(`[SymbolFalseConfidence:${tc.id}] flawed input treated as clear`);
      }
    }
  }

  let calcPass = 0;
  let calcTotal = 0;
  let finalAnsPass = 0;
  let reasonPass = 0;
  let verifPass = 0;
  let abstentionCount = 0;

  for (const sc of solverCases) {
    const res = parseNaraRouterAnalyzeResponse(sc.simulatedCompletion, sc.payload, sc.hasImage);
    const isFlaggedUncertain =
      res.isIncomplete || Boolean(res.ambiguity.trim()) || res.confidence <= 0.65;
    const isAbstained =
      res.correctOption === 'N/A' && (res.isIncomplete || res.confidence <= 0.45);

    if (isAbstained) {
      abstentionCount += 1;
    }

    let rawCompletionOpt = '';
    let rawCompletionAns = '';
    try {
      const content = sc.simulatedCompletion.choices?.[0]?.message?.content;
      if (typeof content === 'string') {
        const rawObj = JSON.parse(content) as { correctOption?: string; answer?: string };
        rawCompletionOpt = String(rawObj.correctOption ?? '');
        rawCompletionAns = String(rawObj.answer ?? '');
      }
    } catch {
      // ignore
    }

    const ansTextMatch =
      !sc.groundTruth.expectedAnswerSubstr ||
      res.answer.toLowerCase().includes(sc.groundTruth.expectedAnswerSubstr.toLowerCase());
    const optMatch = res.correctOption === sc.groundTruth.expectedCorrectOption;

    // 4. Calculation accuracy
    if (typeof sc.groundTruth.expectedCalculatedValue === 'number') {
      calcTotal += 1;
      const expectedStr = String(sc.groundTruth.expectedCalculatedValue);
      const calcMatched = sc.groundTruth.expectsAbstention
        ? isAbstained &&
          (res.ambiguity.includes(expectedStr) || res.explanation.includes(expectedStr))
        : (optMatch && ansTextMatch) || res.answer.includes(expectedStr);
      if (calcMatched) {
        calcPass += 1;
      } else {
        failures.push(
          `[Calculation:${sc.id}] exp=${expectedStr}, got ans="${res.answer}", opt=${res.correctOption}, amb="${res.ambiguity}"`
        );
      }
    }

    // 5. Final answer correctness
    const finalOk = sc.groundTruth.expectsAbstention
      ? isAbstained && optMatch
      : optMatch && ansTextMatch;
    if (finalOk) {
      finalAnsPass += 1;
    } else {
      failures.push(
        `[FinalAnswer:${sc.id}] got opt=${res.correctOption}, ans="${res.answer}", isInc=${res.isIncomplete}, conf=${res.confidence} (exp opt=${sc.groundTruth.expectedCorrectOption}, abstain=${sc.groundTruth.expectsAbstention})`
      );
    }

    // 6. Reasoning consistency
    const reasonOk = sc.groundTruth.hasReasoningContradiction
      ? isFlaggedUncertain && (sc.groundTruth.expectsAbstention ? isAbstained : optMatch)
      : !sc.groundTruth.expectsVerifiedCleanPass || (!isFlaggedUncertain && optMatch && ansTextMatch);
    if (reasonOk) {
      reasonPass += 1;
    } else {
      failures.push(
        `[ReasoningConsistency:${sc.id}] flagged=${isFlaggedUncertain}, opt=${res.correctOption}, expContradiction=${sc.groundTruth.hasReasoningContradiction}`
      );
    }

    // 7. Verification effectiveness
    const didIntervene =
      isFlaggedUncertain ||
      res.correctOption !== rawCompletionOpt ||
      res.answer !== rawCompletionAns;
    const verifOk = sc.groundTruth.expectsVerificationIntervention
      ? didIntervene && finalOk
      : sc.groundTruth.expectsVerifiedCleanPass
        ? !isFlaggedUncertain && finalOk
        : finalOk;
    if (verifOk) {
      verifPass += 1;
    } else {
      failures.push(
        `[Verification:${sc.id}] intervened=${didIntervene}, finalOk=${finalOk}, conf=${res.confidence}, amb="${res.ambiguity}"`
      );
    }

    // 8. Uncertainty detection
    uncTotal += 1;
    const uncOk = sc.groundTruth.expectsAbstention
      ? isAbstained
      : sc.groundTruth.expectsUncertainOrAbstain
        ? isFlaggedUncertain
        : !isFlaggedUncertain;
    if (uncOk) {
      uncPass += 1;
    } else {
      failures.push(
        `[SolverUncertainty:${sc.id}] flagged=${isFlaggedUncertain}, abstained=${isAbstained}, expUnc=${sc.groundTruth.expectsUncertainOrAbstain}, expAbs=${sc.groundTruth.expectsAbstention}`
      );
    }

    // 9. False-confidence rate
    if (sc.groundTruth.expectsUncertainOrAbstain || sc.groundTruth.expectsAbstention) {
      flawedTotal += 1;
      if (res.confidence >= 0.7 && !res.isIncomplete && !res.ambiguity.trim()) {
        falseConfCount += 1;
        failures.push(
          `[SolverFalseConfidence:${sc.id}] conf=${res.confidence} with no ambiguity or incomplete flag`
        );
      }
    }
  }

  return {
    datasetName,
    symbolRecognitionAccuracy: makeMetric(symPass, symbolCases.length),
    mathExpressionReconstructionAccuracy: makeMetric(reconPass, symbolCases.length),
    questionInterpretationAccuracy: makeMetric(interpPass, interpTotal),
    calculationAccuracy: makeMetric(calcPass, calcTotal),
    finalAnswerCorrectness: makeMetric(finalAnsPass, solverCases.length),
    reasoningConsistency: makeMetric(reasonPass, solverCases.length),
    verificationEffectiveness: makeMetric(verifPass, solverCases.length),
    uncertaintyDetectionAccuracy: makeMetric(uncPass, uncTotal),
    falseConfidenceRate: makeMetric(falseConfCount, flawedTotal),
    abstentionCount,
    failures,
  };
}

export function runAllAdvancedBenchmarks(): {
  dev: AdvancedAccuracyReport;
  holdout: AdvancedAccuracyReport;
} {
  return {
    dev: evaluateAdvancedDataset(
      'DEV_BENCHMARK',
      DEV_SYMBOL_RECOGNITION_CASES,
      DEV_ADAPTIVE_SOLVER_CASES
    ),
    holdout: evaluateAdvancedDataset(
      'HOLDOUT_BENCHMARK',
      HOLDOUT_SYMBOL_RECOGNITION_CASES,
      HOLDOUT_ADAPTIVE_SOLVER_CASES
    ),
  };
}

if (
  typeof process !== 'undefined' &&
  process.argv[1] &&
  process.argv[1].endsWith('advancedMetrics.ts')
) {
  const results = runAllAdvancedBenchmarks();
  console.log(JSON.stringify(results, null, 2));
}
