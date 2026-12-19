const ANNOUNCES_EN =
  /\b(?:(?:i am|i'm|i’m|i will|i'll|i’ll|let me)\s+(?:now\s+)?(?:connect|transfer)(?:ing)?|connecting|transferring)\s+you\s+(?:now\s+)?(?:over\s+)?(?:to|with)\s+(?:(?:a|an|the|our|my|one|member|of|human|live|customer|service|support|billing|technical|sales|dedicated|real)\s+){0,5}(?:colleague|agent|specialist|representative|rep|team|human|support|staff|operator|advisor|person)\b/i;
const NEGATED_EN =
  /\b(?:not|no|never|won't|will\s+not|cannot|can't|don't|do\s+not|aren't|isn't)\b/i;
const QUESTION_OR_CONDITIONAL_EN =
  /[?？]|\b(?:if|once|when\s+you|would\s+you\s+like|can\s+connect|could\s+connect|happy\s+to\s+connect|let\s+me\s+know)\b/i;

const HUMAN_TARGET_ZH = "(?:我们的|我的)?(?:人工客服|同事|人工|客服|专员|工作人员|售后|技术支持)";
const ANNOUNCES_ZH = new RegExp(
  `正在[^，。！？；,.!?;]{0,8}(?:转接|转给|接通|连接|转)(?:给|到)?${HUMAN_TARGET_ZH}|(?:转接|连接|接通)${HUMAN_TARGET_ZH}中|(?:我|这就|现在|马上)(?:会|先|来)?(?:帮您|为您|把您|给您)?(?:转接|转给|接通|连接|转)(?:给|到)?${HUMAN_TARGET_ZH}`,
);
const NEGATED_ZH =
  /不(?:会|能|要|需要|用|是)|没(?:有)?(?:正在)?(?:转接|连接|接通|转给)|并非|暂不|无需/;
const QUESTION_OR_CONDITIONAL_ZH =
  /[?？]|[吗呢么](?:[\s。！？!?.,]|$)|如果|若|如需|需要的话|等您|待您|可以(?:为您|帮您)转接|您(?:也)?可以[^。]*我(?:来)?(?:帮|为|给)您转/;

const SENTENCE_SPLIT = /(?<=[。！？.!?;\n])/;

function baseLocale(locale?: string): string | undefined {
  return locale?.toLowerCase().split(/[-_]/)[0];
}

function hasQuestionOrConditional(text: string, lang?: string): boolean {
  if (lang === "en") return QUESTION_OR_CONDITIONAL_EN.test(text);
  if (lang === "zh") return QUESTION_OR_CONDITIONAL_ZH.test(text);
  return QUESTION_OR_CONDITIONAL_EN.test(text) || QUESTION_OR_CONDITIONAL_ZH.test(text);
}

function matchesSentenceHandoff(sentence: string, lang?: string): boolean {
  const trimmed = sentence.trim();
  if (!trimmed) return false;
  if (lang === "en") {
    return ANNOUNCES_EN.test(trimmed) && !NEGATED_EN.test(trimmed) && !QUESTION_OR_CONDITIONAL_EN.test(trimmed);
  }
  if (lang === "zh") {
    return ANNOUNCES_ZH.test(trimmed) && !NEGATED_ZH.test(trimmed) && !QUESTION_OR_CONDITIONAL_ZH.test(trimmed);
  }
  return (
    (ANNOUNCES_EN.test(trimmed) && !NEGATED_EN.test(trimmed) && !QUESTION_OR_CONDITIONAL_EN.test(trimmed)) ||
    (ANNOUNCES_ZH.test(trimmed) && !NEGATED_ZH.test(trimmed) && !QUESTION_OR_CONDITIONAL_ZH.test(trimmed))
  );
}

// Returns true only when a reply unambiguously tells the customer they are being connected to a human now.
// Replies containing any question, conditional, or negated transfer phrase return false (prefer false negatives over false positives).
export function announcesHandoff(text: string, locale?: string): boolean {
  const lang = baseLocale(locale);
  if (hasQuestionOrConditional(text, lang)) return false;
  return text.split(SENTENCE_SPLIT).some((sentence) => matchesSentenceHandoff(sentence, lang));
}

// Removes handoff announcement sentences while preserving substantive lead text before a contact prompt.
export function stripHandoffAnnouncement(
  text: string,
  locale = "en",
  extraAnnouncements: readonly string[] = [],
): string {
  const lang = baseLocale(locale);
  const extras = extraAnnouncements.map((line) => line.trim()).filter(Boolean);
  const keptLines: string[] = [];
  for (const rawLine of text.split("\n")) {
    const sentences = rawLine
      .split(/(?<=[。！？!?])|(?<=\.)(?=\s|$)/)
      .map((s) => s.trim())
      .filter((s) => {
        if (!s) return false;
        if (extras.some((extra) => s.includes(extra) || extra.includes(s))) return false;
        return !matchesSentenceHandoff(s, lang);
      });
    if (sentences.length > 0) {
      keptLines.push(sentences.join(lang === "zh" ? "" : " ").trim());
    }
  }
  return keptLines.join("\n").trim();
}
