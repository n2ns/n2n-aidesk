export type NormalizedPhone = { display: string; key: string };

export type ContactOptions = {
  normalizePhone?: (raw: string) => NormalizedPhone | null;
  foldLocalDigits?: (raw: string) => string;
  isPhoneStartToken?: (token: string) => boolean;
};

const RESERVED_TME = new Set(["share", "joinchat", "addstickers", "addemoji", "proxy", "socks", "iv", "c", "s"]);
const MAX_CONTACT_LEN = 120;

const TME_PHONE_RE = /(?:https?:\/\/|(?:^|(?<![a-zA-Z0-9./-])))(?:t\.me|telegram\.me)\/(\+?\d[\d\s-]{6,16}\d)(?![\d])/gi;
const TME_USER_RE = /(?:https?:\/\/|(?:^|(?<![a-zA-Z0-9./-])))(?:t\.me|telegram\.me)\/([a-zA-Z][a-zA-Z0-9_]{4,31})(?![a-zA-Z0-9_])/gi;
const AT_HANDLE_RE = /(?<![a-zA-Z0-9._%+-])@([a-zA-Z][a-zA-Z0-9_]{4,31})(?![a-zA-Z0-9_])/g;
const PHONE_SPAN_RE = /(?<![a-zA-Z0-9_]|\d\.)(?:\+?\d[\d\s\-().]{6,18}\d)(?![a-zA-Z0-9_]|\.\d|-[a-zA-Z])/g;

const FULLWIDTH_MAP: Record<string, string> = {
  "\uff0b": "+",
  "\uff08": "(",
  "\uff09": ")",
  "\uff0d": "-",
  "\uff0e": ".",
};

export function foldContactChars(raw: string, foldLocalDigits?: (text: string) => string): string {
  const folded = foldLocalDigits ? foldLocalDigits(raw) : raw;
  return folded
    .replace(/[\uff10-\uff19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\uff0b\uff08\uff09\uff0d\uff0e]/g, (ch) => FULLWIDTH_MAP[ch] ?? ch)
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2212]/g, "-");
}

export function normalizeGenericPhone(raw: string): NormalizedPhone | null {
  const trimmed = foldContactChars(raw).trim();
  // Reject decimal numbers like GPS coordinates (e.g. 48.856614) unless formatted with multiple dots (012.345.678).
  const dotCount = (trimmed.match(/\./g) ?? []).length;
  if (dotCount === 1) return null;
  const compact = trimmed.replace(/[\s\-().]/g, "");
  if (/^\+[1-9]\d{7,14}$/.test(compact)) {
    return { display: compact, key: `intl:${compact}` };
  }
  if (dotCount === 0 && /^[1-9]\d{7,14}$/.test(compact)) {
    // Reject two 4-digit numbers separated by a single space/hyphen (room ranges like "1808-1809" or "1808 2026").
    if (/^\d{4}[\s-]\d{4}$/.test(trimmed)) return null;
    return { display: compact, key: `plain:${compact}` };
  }
  return null;
}

export type PhoneRuleOptions = {
  // the country calling code, digits only (for example "855")
  countryCode: string;
  // the local trunk prefix national numbers start with (for example "0")
  trunkPrefix?: string;
  // extra digit sets read as 0-9, each listing its digits from zero to nine (for example Khmer "០១២៣៤៥៦៧៨៩")
  digitSets?: string[];
};

// Contact rules for one country: international numbers as before, and national numbers that start with the trunk
// prefix (or with the country code without +) are read as that country's numbers, keyed in international form so the
// two spellings of one number count once. Digits of the extra digit sets are read as 0-9.
export function createPhoneRules(options: PhoneRuleOptions): ContactOptions & { foldLocalDigits: (raw: string) => string } {
  if (!/^[1-9]\d{0,3}$/.test(options.countryCode)) throw new Error("createPhoneRules: countryCode must be 1-4 digits");
  const trunk = options.trunkPrefix;
  if (trunk !== undefined && !/^\d{1,2}$/.test(trunk)) throw new Error("createPhoneRules: trunkPrefix must be 1 or 2 digits");
  const digitMap = new Map<string, string>();
  for (const set of options.digitSets ?? []) {
    const digits = [...set];
    if (digits.length !== 10) throw new Error(`createPhoneRules: the digit set "${set}" must list 10 digits, 0 to 9`);
    digits.forEach((digit, value) => digitMap.set(digit, String(value)));
  }
  const foldLocalDigits = (raw: string) => (digitMap.size ? [...raw].map((ch) => digitMap.get(ch) ?? ch).join("") : raw);
  const country = options.countryCode;
  const national = (digits: string): NormalizedPhone | null => {
    const e164 = `+${country}${digits}`;
    if (!/^\+[1-9]\d{7,14}$/.test(e164)) return null;
    return { display: e164, key: `intl:${e164}` };
  };
  const normalizePhone = (raw: string): NormalizedPhone | null => {
    const trimmed = foldContactChars(raw, foldLocalDigits).trim();
    if ((trimmed.match(/\./g) ?? []).length === 1) return null;
    if (/^\d{4}[\s-]\d{4}$/.test(trimmed)) return null;
    const compact = trimmed.replace(/[\s\-().]/g, "");
    if (trunk !== undefined && compact.startsWith(trunk) && /^[1-9]\d{5,12}$/.test(compact.slice(trunk.length))) {
      return national(compact.slice(trunk.length));
    }
    if (compact.startsWith(country) && /^[1-9]\d{5,12}$/.test(compact.slice(country.length))) {
      const phone = national(compact.slice(country.length));
      if (phone) return phone;
    }
    return normalizeGenericPhone(trimmed);
  };
  // a number starts with +, the trunk prefix, or the country code without + (also in parentheses, "(855) 12 345 678")
  const isPhoneStartToken = (token: string) =>
    token.startsWith("+") || (trunk !== undefined && token.startsWith(trunk)) || token.replace(/^\(/, "").startsWith(country);
  return { normalizePhone, foldLocalDigits, isPhoneStartToken };
}

function defaultIsPhoneStartToken(token: string) {
  return token.startsWith("+") || token.startsWith("0");
}

// Separates a leading unrelated numeric token (e.g. "1808" in "Room 1808 +1 555 010 0123" or "42" in "Suite 42 012 345 678")
// from the actual phone number that follows it.
function extractPhoneFromCandidate(
  raw: string,
  normalizePhone: (raw: string) => NormalizedPhone | null,
  isPhoneStartToken: (token: string) => boolean,
): { display: string; key: string; prefix: string } | null {
  const trimmed = raw.trim();
  const tokens = trimmed.split(/\s+/);
  let start = 0;
  while (tokens.length - start >= 2) {
    const first = tokens[start];
    if (isPhoneStartToken(first)) break;
    const next = tokens[start + 1];
    if (first.length < 2 && !next.startsWith("0")) break;
    const rest = tokens.slice(start + 1).join(" ");
    if (!normalizePhone(rest)) break;
    start++;
  }
  const phone = normalizePhone(tokens.slice(start).join(" "));
  if (!phone) return null;
  return { ...phone, prefix: tokens.slice(0, start).join(" ") };
}

// Extracts unique phone numbers and Telegram handles from customer messages (never assistant/agent turns).
export function extractCustomerContact(
  customerMessages: string[],
  existing?: string | null,
  options: ContactOptions = {},
): string | null {
  const foldLocalDigits = options.foldLocalDigits;
  const normalizePhone = options.normalizePhone ?? ((raw: string) => normalizeGenericPhone(foldContactChars(raw, foldLocalDigits)));
  const isPhoneStartToken = options.isPhoneStartToken ?? defaultIsPhoneStartToken;

  const items: string[] = [];
  const seen = new Set<string>();
  const add = (key: string, display: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    items.push(display);
  };

  const scanText = (raw: string) => {
    const folded = foldContactChars(raw, foldLocalDigits);
    let foundAny = false;
    // Extract Telegram phone links (t.me/+...) and username links before stripping URLs.
    for (const match of folded.matchAll(TME_PHONE_RE)) {
      const phone = normalizePhone(match[1]);
      if (phone) {
        add(phone.key, phone.display);
        foundAny = true;
      }
    }
    for (const match of folded.matchAll(TME_USER_RE)) {
      const handle = match[1];
      if (!RESERVED_TME.has(handle.toLowerCase())) {
        add(`tg:${handle.toLowerCase()}`, `@${handle}`);
        foundAny = true;
      }
    }
    // Strip URLs (including bare www.example.com/12345678 and Google Maps links) first, then extract @handles
    // BEFORE stripping dates/UUIDs so handles containing date digits (e.g. @alice20261215) are never truncated.
    const withoutUrls = folded
      .replace(/https?:\/\/\S+/gi, " ")
      .replace(/(?<![@a-zA-Z0-9._%+-])(?:www\.)?[a-zA-Z0-9-]+(?:\.[a-zA-Z]{2,})+\/\S*/gi, " ");

    for (const match of withoutUrls.matchAll(AT_HANDLE_RE)) {
      const handle = match[1];
      add(`tg:${handle.toLowerCase()}`, `@${handle}`);
      foundAny = true;
    }

    const forPhones = withoutUrls
      .replace(AT_HANDLE_RE, " ")
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, " ")
      .replace(/\b(?:19|20)\d{2}[\s/.-](?:0?[1-9]|1[0-2])[\s/.-](?:0?[1-9]|[12]\d|3[01])\b/g, " ")
      .replace(/\b(?:0?[1-9]|[12]\d|3[01])[\s/.-](?:0?[1-9]|1[0-2])[\s/.-](?:19|20)\d{2}\b/g, " ")
      .replace(/(?<![a-zA-Z0-9_])(?:(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|[12]\d|3[01])(?:0[1-9]|1[0-2])(?:19|20)\d{2})(?![a-zA-Z0-9_])/g, " ");

    for (const match of forPhones.matchAll(PHONE_SPAN_RE)) {
      const phone = extractPhoneFromCandidate(match[0], normalizePhone, isPhoneStartToken);
      if (phone) {
        add(phone.key, phone.display);
        foundAny = true;
      }
    }
    return foundAny;
  };

  if (existing) {
    for (const part of existing.split(/\s*\/\s*/).map((s) => s.trim()).filter(Boolean)) {
      // Preserve previously validated contacts (such as 6-7 digit order phones) even if narrower than free-text rules.
      if (!scanText(part)) {
        add(`existing:${part.toLowerCase()}`, part);
      }
    }
  }
  for (const raw of customerMessages) {
    if (raw) scanText(raw);
  }

  if (!items.length) return null;
  let joined = items[0];
  for (const item of items.slice(1)) {
    if (joined.length + 3 + item.length > MAX_CONTACT_LEN) break;
    joined += ` / ${item}`;
  }
  return joined.slice(0, MAX_CONTACT_LEN);
}

// Removes phone numbers, Telegram handles, and t.me links from a topic label before it is placed in a topic title.
export function stripContactFromLabel(raw: string, options: ContactOptions = {}): string {
  const foldLocalDigits = options.foldLocalDigits;
  const normalizePhone = options.normalizePhone ?? ((value: string) => normalizeGenericPhone(foldContactChars(value, foldLocalDigits)));
  const isPhoneStartToken = options.isPhoneStartToken ?? defaultIsPhoneStartToken;

  const folded = foldContactChars(raw, foldLocalDigits)
    .replace(TME_PHONE_RE, " ")
    .replace(TME_USER_RE, (full, handle: string) => (RESERVED_TME.has(handle.toLowerCase()) ? full : " "))
    .replace(AT_HANDLE_RE, " ")
    .replace(PHONE_SPAN_RE, (full) => {
      const parsed = extractPhoneFromCandidate(full, normalizePhone, isPhoneStartToken);
      return parsed ? (parsed.prefix ? `${parsed.prefix} ` : " ") : full;
    });
  return folded
    .replace(/\(\s*\)|\uff08\s*\uff09/g, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s,\uff0c\u3001;\uff1b:\uff1a/\\|\u00b7\-\u2014\u2013]+|[\s,\uff0c\u3001;\uff1b:\uff1a/\\|\u00b7\-\u2014\u2013]+$/g, "")
    .trim();
}
