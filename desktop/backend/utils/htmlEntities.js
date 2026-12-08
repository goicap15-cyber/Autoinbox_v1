/**
 * Safely decodes HTML entities (hex numeric &#x...;, decimal numeric &#...;,
 * and common named entities) into plain UTF-8 text.
 * Handles double-encoded numeric entities (e.g. &amp;#xe1;) and guards against
 * out-of-range Unicode code points so malformed inputs never throw.
 */
function decodeHtmlEntities(value) {
  if (value == null) return '';
  let str = String(value);
  if (!str.includes('&')) return str;
  str = str.replace(/&amp;(?=#(?:x[0-9a-fA-F]+|\d+);)/gi, '&');
  return str
    .replace(/&#x([0-9a-fA-F]+);/gi, (match, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    })
    .replace(/&#(\d+);/g, (match, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    })
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&');
}

function hasEncodedHtmlEntities(value) {
  return /&#(?:x[0-9a-fA-F]+|\d+);|&(?:amp|quot|apos|lt|gt|nbsp);/i.test(String(value || ''));
}

module.exports = {
  decodeHtmlEntities,
  hasEncodedHtmlEntities,
};
