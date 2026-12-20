const ANNOUNCES_EN =
  /\b(?:(?:i am|i'm|i’m|i will|i'll|i’ll|let me)\s+(?:now\s+)?(?:connect(?:ing)?|transfer(?:ring)?)|connecting|transferring)\s+you\s+(?:now\s+)?(?:over\s+)?(?:to|with)\s+(?:(?:a|an|the|our|my|one|member|of|human|live|customer|service|support|billing|technical|sales|dedicated|real)\s+){0,5}(?:colleagues?|agents?|specialists?|representatives?|reps?|teams?|humans?|support|staff|operators?|advisors?|person|people)\b/i;
const NEGATED_EN =
  /\b(?:not|never|won't|won’t|will\s+not|cannot|can't|can’t|don't|don’t|do\s+not|aren't|aren’t|isn't|isn’t|no\s+longer)\s+(?:(?:be|currently|yet|actually|actively|presently|now|immediately|still|able\s+to|going\s+to)\s+){0,3}(?:connect(?:ing)?|transfer(?:ring)?)\s+you\b/i;
const QUESTION_OR_CONDITIONAL_EN =
  /[?？]|\b(?:if|once|when\s+you|would\s+you\s+like|can\s+connect|could\s+connect|happy\s+to\s+connect|let\s+me\s+know)\b/i;
const CONFIRMATION_QUESTION_EN =
  /^(?:is\s+that|would\s+that\s+be|would\s+you\s+like|does\s+that\s+(?:sound|work)|shall\s+i|should\s+i|can\s+i|may\s+i|do\s+you\s+want|ok(?:ay)?|alright|sound\s+good)\b.*[?？]$/i;

const HUMAN_TARGET_ZH = "(?:我们的|我的)?(?:人工客服|同事|人工|客服|专员|工作人员|售后|技术支持)";
const TRANSFER_ZH = `(?:转接|转给|接通|连接|转)(?:给|到)?${HUMAN_TARGET_ZH}`;
const ANNOUNCES_ZH = new RegExp(
  `正在[^，。！？；,.!?;]{0,8}${TRANSFER_ZH}|(?:转接|连接|接通)${HUMAN_TARGET_ZH}中|(?:我|这就|现在|马上)(?:会|先|来)?(?:帮您|为您|把您|给您)?${TRANSFER_ZH}`,
);
const NEGATED_ZH = new RegExp(
  `(?:不(?:会|能|要|需要|用|是|再)|没(?:有)?(?:正在)?|并非|暂不|无需|无法)[^，。！？；,.!?;]{0,12}(?:转接|转给|接通|连接|转(?:给|到)?${HUMAN_TARGET_ZH})`,
);
const QUESTION_OR_CONDITIONAL_ZH =
  /[?？]|[吗呢么](?:[\s。！？!?.,]|$)|如果|若|如需|需要的话|等您|待您|可以(?:为您|帮您)转接|您(?:也)?可以[^。]*我(?:来)?(?:帮|为|给)您转/;
const CONFIRMATION_QUESTION_ZH =
  /^(?:请问|您看|您觉得)?(?:可以|好|行|方便|行不|好不|可以不|没问题|是否可以)[^。！？]*(?:[?？]|[吗呢么][。！？!?]?)$/;

export type HandoffPhrases = Record<string, readonly string[]>;

const SENTENCE_SPLIT = /(?<=[。！？.!?;\n។])/;

function baseLocale(locale?: string): string | undefined {
  return locale?.toLowerCase().split(/[-_]/)[0];
}

function customPhrasesFor(locale?: string, handoffPhrases?: HandoffPhrases): string[] {
  if (!handoffPhrases) return [];
  const raw: string[] = [];
  if (locale) {
    const exact = handoffPhrases[locale];
    if (exact) raw.push(...exact);
    const base = baseLocale(locale);
    if (base && base !== locale && handoffPhrases[base]) {
      raw.push(...handoffPhrases[base]);
    }
  } else {
    for (const list of Object.values(handoffPhrases)) {
      raw.push(...list);
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const phrase of raw) {
    const cleaned = phrase.trim().toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function isConfirmationQuestion(sentence: string, lang?: string): boolean {
  if (lang === "en") return CONFIRMATION_QUESTION_EN.test(sentence);
  if (lang === "zh") return CONFIRMATION_QUESTION_ZH.test(sentence);
  return CONFIRMATION_QUESTION_EN.test(sentence) || CONFIRMATION_QUESTION_ZH.test(sentence);
}

function matchesCustomPhrase(trimmed: string, phrases: readonly string[], lang?: string): boolean {
  if (phrases.length === 0) return false;
  if (/[?？]/.test(trimmed)) return false;
  if (lang === "en" && (NEGATED_EN.test(trimmed) || QUESTION_OR_CONDITIONAL_EN.test(trimmed))) return false;
  if (lang === "zh" && (NEGATED_ZH.test(trimmed) || QUESTION_OR_CONDITIONAL_ZH.test(trimmed))) return false;
  const lower = trimmed.toLowerCase();
  return phrases.some((phrase) => lower.includes(phrase));
}

function matchesSentenceHandoff(sentence: string, lang?: string, customPhrases: readonly string[] = []): boolean {
  const trimmed = sentence.trim();
  if (!trimmed) return false;
  if (lang === "en") {
    if (ANNOUNCES_EN.test(trimmed) && !NEGATED_EN.test(trimmed) && !QUESTION_OR_CONDITIONAL_EN.test(trimmed)) return true;
    return matchesCustomPhrase(trimmed, customPhrases, lang);
  }
  if (lang === "zh") {
    if (ANNOUNCES_ZH.test(trimmed) && !NEGATED_ZH.test(trimmed) && !QUESTION_OR_CONDITIONAL_ZH.test(trimmed)) return true;
    return matchesCustomPhrase(trimmed, customPhrases, lang);
  }
  if (
    (ANNOUNCES_EN.test(trimmed) && !NEGATED_EN.test(trimmed) && !QUESTION_OR_CONDITIONAL_EN.test(trimmed)) ||
    (ANNOUNCES_ZH.test(trimmed) && !NEGATED_ZH.test(trimmed) && !QUESTION_OR_CONDITIONAL_ZH.test(trimmed))
  ) {
    return true;
  }
  return matchesCustomPhrase(trimmed, customPhrases, lang);
}

// Returns true only when a reply unambiguously tells the customer they are being connected to a human now.
// Questions, conditionals, and transfer negations in the same sentence (or a confirmation question right after) return false.
export function announcesHandoff(text: string, locale?: string, handoffPhrases?: HandoffPhrases): boolean {
  const lang = baseLocale(locale);
  const customPhrases = customPhrasesFor(locale, handoffPhrases);
  const sentences = text
    .split(SENTENCE_SPLIT)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
  for (let i = 0; i < sentences.length; i++) {
    if (!matchesSentenceHandoff(sentences[i], lang, customPhrases)) continue;
    const next = sentences[i + 1];
    if (next && isConfirmationQuestion(next, lang)) continue;
    return true;
  }
  return false;
}

function normalizeSentence(sentence: string): string {
  return sentence.replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase();
}

// The sentences of a text, line by line.
function splitSentences(text: string): string[] {
  return text.split("\n").flatMap((line) => line.split(/(?<=[。！？!?។])|(?<=\.)(?=\s|$)/)).map((s) => s.trim());
}

// Removes handoff announcement sentences while preserving substantive lead text before a contact prompt.
export function stripHandoffAnnouncement(
  text: string,
  locale?: string,
  extraAnnouncements: readonly string[] = [],
  handoffPhrases?: HandoffPhrases,
): string {
  const lang = baseLocale(locale);
  const customPhrases = customPhrasesFor(locale, handoffPhrases);
  // each announcement is matched sentence by sentence, as the text is split
  const extras = new Set(extraAnnouncements.flatMap(splitSentences).map(normalizeSentence).filter(Boolean));
  const keptLines: string[] = [];
  for (const rawLine of text.split("\n")) {
    const sentences = splitSentences(rawLine)
      .filter((s) => {
        if (!s) return false;
        const normalized = normalizeSentence(s);
        if (normalized && extras.has(normalized)) return false;
        return !matchesSentenceHandoff(s, lang, customPhrases);
      });
    if (sentences.length > 0) {
      const joiner =
        lang === "zh" || (!lang && sentences.every((s) => /\p{Script=Han}/u.test(s))) ? "" : " ";
      keptLines.push(sentences.join(joiner).trim());
    }
  }
  return keptLines.join("\n").trim();
}
