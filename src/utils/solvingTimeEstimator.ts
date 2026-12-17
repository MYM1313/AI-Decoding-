/**
 * Estimates the reasonable human solving time for a practice question in seconds.
 * Considers question type, text length, math complexity, calculation steps, and reading requirements.
 */
export interface SolvingTimeEstimate {
  seconds: number;
  formattedTime: string;
  difficulty: 'Easy' | 'Medium' | 'Hard' | 'Advanced';
  questionType: 'Mathematics' | 'Theory' | 'Programming' | 'Reasoning';
  reasoningFactors: string[];
}

export function estimateHumanSolvingTime(
  questionText: string,
  optionsCount: number = 4
): SolvingTimeEstimate {
  const text = (questionText || '').trim();

  // 1. Determine question type
  let questionType: 'Mathematics' | 'Theory' | 'Programming' | 'Reasoning' = 'Theory';
  if (
    /\b(def|class|return|import|print|const|let|var|function|async|await|loop|array|string|int|void|public|null)\b/i.test(text) ||
    /[{}[\];=>]/.test(text)
  ) {
    questionType = 'Programming';
  } else if (
    /\b(\+|-|\*|\/|\^|sum|product|solve|calculate|derivative|integral|matrix|vector|equals|equation|x\s*=|y\s*=|\d+\s*[\+\-\*\/])\b/i.test(text) ||
    /[0-9]+\s*[\+\-\*\/\^=]\s*[0-9]+/.test(text)
  ) {
    questionType = 'Mathematics';
  } else if (
    /\b(therefore|suppose|infer|deduce|logical|assumption|implies|conclude|statement|consistent)\b/i.test(text)
  ) {
    questionType = 'Reasoning';
  }

  // 2. Estimate difficulty & steps
  const charCount = text.length;
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  
  const mathOperatorsCount = (text.match(/[\+\-\*\/=^∫∑√]/g) || []).length;
  const codeKeywordsCount = (text.match(/\b(def|return|if|for|while|class|function)\b/gi) || []).length;

  let baseSeconds = 25; // baseline reading + thought
  let difficulty: 'Easy' | 'Medium' | 'Hard' | 'Advanced' = 'Easy';
  const factors: string[] = [];

  if (questionType === 'Mathematics') {
    baseSeconds = 35 + mathOperatorsCount * 12 + Math.min(60, Math.floor(charCount / 8));
    factors.push(`${mathOperatorsCount} math operators / calculation steps`);
  } else if (questionType === 'Programming') {
    baseSeconds = 45 + codeKeywordsCount * 15 + Math.min(75, Math.floor(charCount / 6));
    factors.push(`${codeKeywordsCount} code tokens / structural blocks`);
  } else if (questionType === 'Reasoning') {
    baseSeconds = 40 + Math.min(60, Math.floor(wordCount / 4));
    factors.push('Multi-step logical reasoning requirement');
  } else {
    baseSeconds = 20 + Math.min(40, Math.floor(wordCount / 5));
    factors.push('Concept recall & theory interpretation');
  }

  if (optionsCount > 4) {
    baseSeconds += 10;
    factors.push(`${optionsCount} options to evaluate`);
  }

  // Bound between 15s and 240s (4 minutes)
  const seconds = Math.max(15, Math.min(240, Math.round(baseSeconds)));

  if (seconds >= 120) {
    difficulty = 'Advanced';
  } else if (seconds >= 75) {
    difficulty = 'Hard';
  } else if (seconds >= 40) {
    difficulty = 'Medium';
  } else {
    difficulty = 'Easy';
  }

  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  const formattedTime = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;

  return {
    seconds,
    formattedTime,
    difficulty,
    questionType,
    reasoningFactors: factors,
  };
}
