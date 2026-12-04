/**
 * vietnamPhone.js
 * Exact Vietnamese mobile-number detection: versioned prefix allowlist,
 * normalization of domestic/+84/84/0084/+84(0) forms to a canonical 10-digit value,
 * boundary-safe extraction from free-form message text (spec 035 & spec 061).
 *
 * Deliberately narrower than a broad "0[35789]x" regex: real carrier
 * prefixes are assigned individually, not by decade, and new ones (e.g. 095)
 * must be turned on explicitly rather than matched by accident.
 *
 * 2026-10-22: thêm dò số di động quốc tế (+CC...). libphonenumber-js (max)
 * xác thực từng ứng viên theo siêu dữ liệu ~240 quốc gia; chỉ nhận số còn
 * liên lạc được (loại trừ máy bàn/phí cao/tổng đài). Số VN (+84/84/0) vẫn do
 * registry đầu số riêng xử lý — nhánh quốc tế bỏ qua VN để một số không bị
 * lưu thành 2 dạng.
 *
 * 2026-12-03 (spec 061): mở rộng nhận diện:
 * - Nhóm 1: nhiều nhóm phân cách (09 12 34 56 78), dấu / _ , * x – —,
 *   +84(0)xxx / 840xxx / 0084xxx, chữ O/o thay số 0, chữ số fullwidth.
 * - Nhóm 2: số quốc tế dạng 00CC... và (+CC)...
 * - Nhóm 3: số VN thiếu số 0 đầu (9 số) khi có từ khóa ngữ cảnh SĐT/Zalo,
 *   số viết bằng chữ tiếng Việt (không chín một hai...) và số ngắt dòng.
 */
const { parsePhoneNumberFromString } = require('libphonenumber-js/max');

// Bump whenever PREFIX_REGISTRY or the extraction shape changes - persisted
// per capture (contact_phone_captures.rule_version) so old evidence can be
// told apart from evidence produced under a newer rule set.
const RULE_VERSION = 3;
const INTL_RULE_VERSION = 4;

function rangePrefixes(startSuffix, endSuffix) {
  const out = [];
  for (let n = startSuffix; n <= endSuffix; n++) {
    out.push('0' + String(n).padStart(2, '0'));
  }
  return out;
}

const PREFIX_REGISTRY = [
  ...rangePrefixes(32, 39).map((prefix) => ({ prefix, active: true, effectiveDate: null })),
  { prefix: '052', active: true, effectiveDate: null },
  { prefix: '055', active: true, effectiveDate: null },
  { prefix: '056', active: true, effectiveDate: null },
  { prefix: '058', active: true, effectiveDate: null },
  { prefix: '059', active: true, effectiveDate: null },
  { prefix: '070', active: true, effectiveDate: null },
  ...rangePrefixes(76, 79).map((prefix) => ({ prefix, active: true, effectiveDate: null })),
  ...rangePrefixes(81, 89).map((prefix) => ({ prefix, active: true, effectiveDate: null })),
  ...rangePrefixes(90, 94).map((prefix) => ({ prefix, active: true, effectiveDate: null })),
  ...rangePrefixes(96, 99).map((prefix) => ({ prefix, active: true, effectiveDate: null })),
  { prefix: '095', active: true, effectiveDate: '2026-07-01' }
];

const PREFIX_INDEX = new Map(PREFIX_REGISTRY.map((entry) => [entry.prefix, entry]));

/**
 * @param {string} prefix - 3-digit prefix, e.g. "034".
 * @returns {boolean}
 */
function isPrefixActive(prefix) {
  const entry = PREFIX_INDEX.get(prefix);
  return Boolean(entry && entry.active);
}

/**
 * Normalize Unicode fullwidth digits/plus, dashes, and invisible spaces so
 * downstream patterns stay simple and fast.
 */
function preprocessPhoneText(text) {
  return String(text || '')
    .replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFF10 + 48))
    .replace(/\uFF0B/g, '+')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2000-\u200A\u202F\u3000]/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF\u2060]/g, '');
}

// Allowed horizontal separators between digit groups in VN phones (allows ". ", " - ", etc., never crosses newlines)
const VN_SEP = `(?:[ \\t]*[.\\-/_*,xX][ \\t]*|[ \\t]+)?`;
const VN_BODY_GROUP = `(?:${VN_SEP}\\(?[0-9Oo]{1,4}\\)?){1,9}`;
const VN_SINGLE_RE = new RegExp(`^(\\+?84|0084|[0Oo])(?:${VN_SEP}\\(?[0-9Oo]{1,4}\\)?){1,9}$`);

/**
 * Pure normalization/validation of a single already-located candidate token
 * (digits plus allowed separators, optionally with a leading +/00 and 84/0
 * marker, and optional redundant trunk 0 after 84 such as +84 (0) 912 345 678).
 * @param {string} rawToken
 * @returns {{ valid: boolean, normalized: string|null, prefix: string|null, reason: string|null }}
 */
function normalizeVietnamMobile(rawToken) {
  if (typeof rawToken !== 'string') {
    return { valid: false, normalized: null, prefix: null, reason: 'NOT_A_STRING' };
  }
  const trimmed = preprocessPhoneText(rawToken).trim();
  const markerMatch = trimmed.match(VN_SINGLE_RE);
  if (!markerMatch) {
    return { valid: false, normalized: null, prefix: null, reason: 'MALFORMED' };
  }

  // Require at least 8 actual ASCII digits when 'O'/'o' appears so ordinary words never pass
  const realDigitCount = (trimmed.match(/\d/g) || []).length;
  if (/[Oo]/.test(trimmed) && realDigitCount < 8) {
    return { valid: false, normalized: null, prefix: null, reason: 'MALFORMED' };
  }

  const rawMarker = markerMatch[1];
  const marker = rawMarker.replace(/^\+/, '').replace(/^00/, '').replace(/^[Oo]$/, '0');
  let restDigits = trimmed
    .slice(rawMarker.length)
    .replace(/[Oo]/g, '0')
    .replace(/\D/g, '');

  // Handle redundant trunk '0' after +84 / 84 / 0084 (e.g. "+84 (0) 912 345 678" or "840912345678")
  if (marker === '84' && restDigits.length === 10 && restDigits.startsWith('0')) {
    restDigits = restDigits.slice(1);
  }

  if (restDigits.length !== 9) {
    return { valid: false, normalized: null, prefix: null, reason: 'WRONG_LENGTH' };
  }
  if (marker !== '0' && marker !== '84') {
    return { valid: false, normalized: null, prefix: null, reason: 'MALFORMED' };
  }

  const normalized = '0' + restDigits;
  const prefix = normalized.slice(0, 3);
  if (!isPrefixActive(prefix)) {
    return { valid: false, normalized, prefix, reason: 'INVALID_PREFIX' };
  }
  return { valid: true, normalized, prefix, reason: null };
}

// Pass 1A (strict classic 1-4 groups): prevents greedy swallowing of adjacent numbers
// like "0977289587  10gio" or "0962317127 - 0962650686".
const STRICT_CANDIDATE_PATTERN = /(?<!\d)(\+?84|0084|0)(?:[ \t.\-]?\(?\d{1,4}\)?){1,4}(?!\d)/g;

// Pass 1B (expanded domestic scanner):
// - Supports up to 9 groups, ". " / " - " / "/" / "_" / "*" / "x", +84(0)xxx, and O/o as leading 0
const CANDIDATE_PATTERN = new RegExp(
  `(?<!\\d)(?:\\+?84|0084|0|(?<![A-Za-zÀ-ỹ])[Oo](?=[ \\t.\\-/_*]*(?:\\(?\\d)))` +
  `${VN_BODY_GROUP}(?!\\d)`,
  'g'
);

// International scanner:
// - Supports +CC..., (+CC)..., and 00CC... (6-19 chars of digits/separators)
const INTL_CANDIDATE_PATTERN = /(?<!\d)(?:\(\+[0-9]{1,3}\)|\+[0-9]|00[1-9])[0-9\s.\-()]{5,18}[0-9](?!\d)/g;

const INTL_REJECTED_TYPES = new Set(['FIXED_LINE', 'PREMIUM_RATE', 'TOLL_FREE', 'VOICEMAIL', 'PAGER']);

function findInternationalNumbers(text) {
  if (!text || typeof text !== 'string') return [];
  const clean = preprocessPhoneText(text);
  const results = [];
  let match;
  INTL_CANDIDATE_PATTERN.lastIndex = 0;
  while ((match = INTL_CANDIDATE_PATTERN.exec(clean)) !== null) {
    const raw = match[0];
    // Normalize (+CC)... -> +CC... and 00CC... -> +CC... before libphonenumber parsing
    let parseInput = raw;
    if (parseInput.startsWith('(+')) {
      parseInput = parseInput.replace(/^\(\+([0-9]{1,3})\)/, '+$1');
    } else if (parseInput.startsWith('00')) {
      parseInput = '+' + parseInput.slice(2);
    }
    const parsed = parsePhoneNumberFromString(parseInput);
    if (!parsed || !parsed.isValid() || parsed.country === 'VN') continue;
    if (INTL_REJECTED_TYPES.has(parsed.getType())) continue;
    results.push({
      raw,
      normalized: parsed.number,
      prefix: '+' + parsed.countryCallingCode,
      country: parsed.country
    });
  }
  return results;
}

// Context keywords before OR after a 9-digit VN mobile missing leading 0
const PHONE_CONTEXT_BEFORE_RE = /(?:sđt|sdt|đt|dt|số(?:\s*(?:đt|điện\s*thoại|dt|zalo))?|so(?:\s*(?:dt|dien\s*thoai|zalo))?|zalo|zl|call|gọi|goi|liên\s*hệ|lien\s*he|lh|phone|tel|hotline|nhắn|nhan|alo)(?:\s+(?:của|cua|em|anh|chị|chi|mình|minh|là|la)){0,3}\s*[:=\-–—.]?\s*$/i;
const PHONE_CONTEXT_AFTER_RE = /^\s*[,.\-–—]?\s*(?:là\s*)?(?:sđt|sdt|đt|dt|số|so|zalo|zl|kb\s*zalo|kết\s*bạn\s*zalo|ket\s*ban\s*zalo|call|gọi|goi|nhé|nha|ạ|nhá)?\s*(?:sđt|sdt|zalo|zl|kb\s*zalo|kết\s*bạn\s*zalo|ket\s*ban\s*zalo|phone|tel|hotline|số\s*(?:đt|em|anh|chị|mình))/i;
const PHONE_CONTEXT_RE = PHONE_CONTEXT_BEFORE_RE;

// Group 3A: 9-digit VN mobile missing leading 0 (ONLY when preceded or followed by phone/Zalo context)
const MISSING_ZERO_PATTERN = /(?<!\d)([35789](?:(?:[ \t]*[.\-/_*][ \t]*|[ \t]+)?\d{1,4}){1,8})(?!\d)/g;

function findContextMissingZeroNumbers(cleanText) {
  const results = [];
  let match;
  MISSING_ZERO_PATTERN.lastIndex = 0;
  while ((match = MISSING_ZERO_PATTERN.exec(cleanText)) !== null) {
    const raw = match[0];
    const startIdx = match.index;
    const endIdx = startIdx + raw.length;
    const before = cleanText.slice(Math.max(0, startIdx - 35), startIdx);
    const after = cleanText.slice(endIdx, Math.min(cleanText.length, endIdx + 35));
    if (!PHONE_CONTEXT_BEFORE_RE.test(before) && !PHONE_CONTEXT_AFTER_RE.test(after)) continue;
    const digits = raw.replace(/\D/g, '');
    if (digits.length !== 9) continue;
    const normalized = '0' + digits;
    const prefix = normalized.slice(0, 3);
    if (!isPrefixActive(prefix)) continue;
    results.push({ raw, normalized, prefix });
  }
  return results;
}

// Group 3B: Vietnamese spoken digits / mixed word+digit phone numbers
// e.g. "không chín một hai ba bốn năm sáu bảy tám", "0 chín 12 345 678", "ko 912 345 678"
const SPOKEN_DIGIT_MAP = new Map([
  ['không', '0'], ['khong', '0'], ['ko', '0'], ['k', '0'],
  ['một', '1'], ['mot', '1'], ['mốt', '1'], ['môt', '1'],
  ['hai', '2'],
  ['ba', '3'],
  ['bốn', '4'], ['bon', '4'], ['tư', '4'], ['tu', '4'],
  ['năm', '5'], ['nam', '5'], ['lăm', '5'], ['lam', '5'], ['nhăm', '5'], ['nham', '5'],
  ['sáu', '6'], ['sau', '6'],
  ['bảy', '7'], ['bay', '7'], ['bẩy', '7'], ['bây', '7'],
  ['tám', '8'], ['tam', '8'],
  ['chín', '9'], ['chin', '9'],
]);

function findSpokenVietnameseNumbers(cleanText) {
  const results = [];
  // Tokenize into words/numbers with character offsets
  const tokens = [];
  const tokenRe = /[A-Za-zÀ-ỹ]+|\d+/g;
  let m;
  while ((m = tokenRe.exec(cleanText)) !== null) {
    const text = m[0];
    const lower = text.toLowerCase();
    const isNum = /^\d+$/.test(text);
    const digitVal = isNum ? text : (SPOKEN_DIGIT_MAP.get(lower) || null);
    tokens.push({
      text,
      start: m.index,
      end: m.index + text.length,
      isNum,
      isWordDigit: !isNum && digitVal !== null,
      digitVal,
    });
  }

  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].digitVal === null) continue;
    // Must start with 0 or 84
    if (!tokens[i].digitVal.startsWith('0') && !tokens[i].digitVal.startsWith('84')) continue;

    let accDigits = '';
    let wordCount = 0;
    let j = i;
    while (j < tokens.length && tokens[j].digitVal !== null && accDigits.length < 11) {
      if (j > i) {
        const gap = cleanText.slice(tokens[j - 1].end, tokens[j].start);
        // Only allow whitespace or light punctuation between tokens
        if (!/^[\s.\-/_*,]+$/.test(gap)) break;
      }
      accDigits += tokens[j].digitVal;
      if (tokens[j].isWordDigit) wordCount += 1;

      if (wordCount >= 1 && (accDigits.length === 10 || (accDigits.length === 11 && accDigits.startsWith('84')))) {
        // Ensure next token doesn't immediately extend this digit sequence
        const nextTok = tokens[j + 1];
        const nextGap = nextTok ? cleanText.slice(tokens[j].end, nextTok.start) : '';
        const extendedByDigit = nextTok && nextTok.isNum && /^[\s.\-/_*,]*$/.test(nextGap);
        if (!extendedByDigit) {
          const normalized = accDigits.startsWith('84') && accDigits.length === 11
            ? '0' + accDigits.slice(2)
            : accDigits;
          const prefix = normalized.slice(0, 3);
          if (normalized.length === 10 && isPrefixActive(prefix)) {
            const raw = cleanText.slice(tokens[i].start, tokens[j].end);
            // If only 1 spoken word (e.g. "ko 912345678"), require either 'ko'/'không' or context
            const before = cleanText.slice(Math.max(0, tokens[i].start - 35), tokens[i].start);
            if (wordCount >= 2 || PHONE_CONTEXT_RE.test(before) || tokens[i].isWordDigit || tokens[i].isNum) {
              results.push({ raw, normalized, prefix });
              i = j; // advance past matched span
              break;
            }
          }
        }
      }
      j += 1;
    }
  }
  return results;
}

/**
 * Scans free-form message text for valid Vietnamese & International mobile numbers.
 * Deduplicates by normalized value while preserving discovery order.
 * @param {string} text
 * @returns {{ raw: string, normalized: string, prefix: string, country?: string }[]}
 */
function findPhoneNumbers(text) {
  if (!text || typeof text !== 'string') return [];
  const clean = preprocessPhoneText(text);
  const results = [];
  const seen = new Set();

  const pushUnique = (entry) => {
    if (!entry || !entry.normalized || seen.has(entry.normalized)) return;
    seen.add(entry.normalized);
    results.push(entry);
  };

  // 1A. Classic strict VN domestic (guarantees zero greedy swallowing of adjacent digits)
  let match;
  STRICT_CANDIDATE_PATTERN.lastIndex = 0;
  while ((match = STRICT_CANDIDATE_PATTERN.exec(clean)) !== null) {
    const raw = match[0];
    const outcome = normalizeVietnamMobile(raw);
    if (outcome.valid) {
      pushUnique({ raw, normalized: outcome.normalized, prefix: outcome.prefix });
    }
  }

  // 1B. Expanded VN domestic (+84(0) / 0084 / O-as-0 / multi-group & extra separators)
  CANDIDATE_PATTERN.lastIndex = 0;
  while ((match = CANDIDATE_PATTERN.exec(clean)) !== null) {
    const raw = match[0];
    const outcome = normalizeVietnamMobile(raw);
    if (outcome.valid) {
      pushUnique({ raw, normalized: outcome.normalized, prefix: outcome.prefix });
    }
  }

  // 2. Context-guarded 9-digit VN mobile missing leading 0
  for (const item of findContextMissingZeroNumbers(clean)) {
    pushUnique(item);
  }

  // 3. Spoken Vietnamese / mixed word-digit VN mobile numbers
  for (const item of findSpokenVietnameseNumbers(clean)) {
    pushUnique(item);
  }

  // 4. International mobile numbers (+CC..., (+CC)..., 00CC...)
  for (const intl of findInternationalNumbers(clean)) {
    pushUnique(intl);
  }

  return results;
}

module.exports = {
  RULE_VERSION,
  INTL_RULE_VERSION,
  PREFIX_REGISTRY,
  isPrefixActive,
  normalizeVietnamMobile,
  findInternationalNumbers,
  findPhoneNumbers
};
