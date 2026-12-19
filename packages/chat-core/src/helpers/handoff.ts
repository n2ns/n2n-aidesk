const ANNOUNCES_EN =
  /\b(?:i am|i'm|i’m|i will|i'll|let me) (?:now )?(?:connect|transfer)(?:ing)? you\b|\b(?:connecting|transferring) you (?:to|with)\b/i;
const OFFERS_EN =
  /[?？]\s*$|\b(?:if you|would you like|can connect|could connect|happy to connect|let me know if)\b/i;

const ANNOUNCES_ZH =
  /正在.{0,8}(?:转接|连接|接通)|(?:转接|连接)(?:同事|人工客服|人工)中|(?:我|这就|现在|马上)(?:会|先|来)?(?:帮您|为您|把您|给您)?(?:转接|转给|接通|连接)(?:给)?(?:同事|人工|客服)/;
const OFFERS_ZH =
  /[?？]\s*$|如需|需要的话|如果需要|如果|可以(?:为您|帮您)转接|您(?:也)?可以[^。]*我(?:来)?(?:帮|为|给)您转/;

const SENTENCE_SPLIT = /(?<=[。！？.!?;\n])/;

function baseLocale(locale?: string): string | undefined {
  return locale?.toLowerCase().split(/[-_]/)[0];
}

function matchesLocaleHandoff(sentence: string, lang?: string): boolean {
  const trimmed = sentence.trim();
  if (!trimmed) return false;
  if (lang === "en") return ANNOUNCES_EN.test(trimmed) && !OFFERS_EN.test(trimmed);
  if (lang === "zh") return ANNOUNCES_ZH.test(trimmed) && !OFFERS_ZH.test(trimmed);
  return (
    (ANNOUNCES_EN.test(trimmed) && !OFFERS_EN.test(trimmed)) ||
    (ANNOUNCES_ZH.test(trimmed) && !OFFERS_ZH.test(trimmed))
  );
}

// Returns true when a reply tells the customer they are being connected to a human now
// (as opposed to an offer or question asking whether they want to be connected).
export function announcesHandoff(text: string, locale?: string): boolean {
  const lang = baseLocale(locale);
  return text.split(SENTENCE_SPLIT).some((sentence) => matchesLocaleHandoff(sentence, lang));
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
        return !matchesLocaleHandoff(s, lang);
      });
    if (sentences.length > 0) {
      keptLines.push(sentences.join(lang === "zh" ? "" : " ").trim());
    }
  }
  return keptLines.join("\n").trim();
}
