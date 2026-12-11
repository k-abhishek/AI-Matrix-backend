import { UnicodeNormalizationResult } from '../../../types/guardrails.types';

const ZERO_WIDTH_AND_INVISIBLE_REGEX =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD\u034F\u061C\u180E]/g;

// Unicode Tag block (U+E0000..U+E007F) used for invisible prompt injection
const UNICODE_TAG_BLOCK_REGEX = /[\u{E0000}-\u{E007F}]/gu;

const BIDI_OVERRIDE_REGEX = /[\u202A-\u202E\u2066-\u2069]/g;

const HOMOGLYPH_MAP: Record<string, string> = {
  '\u0430': 'a', // Cyrillic а
  '\u0435': 'e', // Cyrillic е
  '\u0456': 'i', // Cyrillic і
  '\u043E': 'o', // Cyrillic о
  '\u0440': 'p', // Cyrillic р
  '\u0441': 'c', // Cyrillic с
  '\u0443': 'y', // Cyrillic у
  '\u0445': 'x', // Cyrillic х
  '\u0410': 'A', // Cyrillic А
  '\u0412': 'B', // Cyrillic В
  '\u0415': 'E', // Cyrillic Е
  '\u041A': 'K', // Cyrillic К
  '\u041C': 'M', // Cyrillic М
  '\u041D': 'H', // Cyrillic Н
  '\u041E': 'O', // Cyrillic О
  '\u0420': 'P', // Cyrillic Р
  '\u0421': 'C', // Cyrillic С
  '\u0422': 'T', // Cyrillic Т
  '\u0425': 'X', // Cyrillic Х
  '\u0391': 'A', // Greek Α
  '\u0392': 'B', // Greek Β
  '\u0395': 'E', // Greek Ε
  '\u0396': 'Z', // Greek Ζ
  '\u0397': 'H', // Greek Η
  '\u0399': 'I', // Greek Ι
  '\u039A': 'K', // Greek Κ
  '\u039C': 'M', // Greek Μ
  '\u039D': 'N', // Greek Ν
  '\u039F': 'O', // Greek Ο
  '\u03A1': 'P', // Greek Ρ
  '\u03A4': 'T', // Greek Τ
  '\u03A7': 'X', // Greek Χ
  '\u03BF': 'o', // Greek ο
  '\u03B1': 'a', // Greek α
  '\u03B5': 'e', // Greek ε
  '\u03B9': 'i', // Greek ι
};

export class UnicodeNormalizer {
  normalize(input: string): UnicodeNormalizationResult {
    if (!input) {
      return {
        normalizedText: '',
        decodedPayloads: [],
        hasZeroWidthChars: false,
        hasUnicodeTags: false,
        hasBidiOverrides: false,
        hasHomoglyphs: false,
        hasEncodedPayloads: false,
      };
    }

    const hasZeroWidthChars = ZERO_WIDTH_AND_INVISIBLE_REGEX.test(input);
    const hasUnicodeTags = UNICODE_TAG_BLOCK_REGEX.test(input);
    const hasBidiOverrides = BIDI_OVERRIDE_REGEX.test(input);

    // Strip invisible/tag characters first, then NFKC normalize
    let cleaned = input
      .replace(ZERO_WIDTH_AND_INVISIBLE_REGEX, '')
      .replace(UNICODE_TAG_BLOCK_REGEX, '')
      .normalize('NFKC');

    let hasHomoglyphs = false;
    cleaned = Array.from(cleaned)
      .map((ch) => {
        const mapped = HOMOGLYPH_MAP[ch];
        if (mapped) {
          hasHomoglyphs = true;
          return mapped;
        }
        return ch;
      })
      .join('');

    const decodedPayloads = this.extractDecodedPayloads(cleaned);

    return {
      normalizedText: cleaned,
      decodedPayloads,
      hasZeroWidthChars,
      hasUnicodeTags,
      hasBidiOverrides,
      hasHomoglyphs,
      hasEncodedPayloads: decodedPayloads.length > 0,
    };
  }

  private extractDecodedPayloads(text: string): string[] {
    const decoded: string[] = [];

    // 1. Base64-like tokens (length >= 16, multiple of 4)
    const b64Matches = text.match(/(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{16,}={0,2}(?![A-Za-z0-9+/=])/g) || [];
    for (const token of b64Matches.slice(0, 10)) {
      if (token.length % 4 !== 0) continue;
      try {
        const buf = Buffer.from(token, 'base64');
        const str = buf.toString('utf8');
        if (this.isMostlyPrintable(str) && str.length >= 8) {
          decoded.push(str);
        }
      } catch {
        // Ignore invalid base64
      }
    }

    // 2. Hex-encoded strings (e.g. 69676e6f7265...)
    const hexMatches = text.match(/\b(?:0x)?[0-9a-fA-F]{20,}\b/g) || [];
    for (const token of hexMatches.slice(0, 10)) {
      const hex = token.startsWith('0x') ? token.slice(2) : token;
      if (hex.length % 2 !== 0) continue;
      try {
        const str = Buffer.from(hex, 'hex').toString('utf8');
        if (this.isMostlyPrintable(str) && str.length >= 8) {
          decoded.push(str);
        }
      } catch {
        // Ignore invalid hex
      }
    }

    // 3. URL-encoded sequences (%XX repeated)
    if (/(?:%[0-9a-fA-F]{2}){4,}/.test(text)) {
      try {
        const urlDecoded = decodeURIComponent(text);
        if (urlDecoded !== text) {
          decoded.push(urlDecoded);
        }
      } catch {
        // Ignore malformed URI encoding
      }
    }

    // 4. Unicode escape sequences (\uXXXX)
    if (/(?:\\u[0-9a-fA-F]{4}){3,}/.test(text)) {
      try {
        const unescaped = text.replace(/\\u([0-9a-fA-F]{4})/g, (_, code) =>
          String.fromCharCode(parseInt(code, 16))
        );
        if (unescaped !== text) {
          decoded.push(unescaped);
        }
      } catch {
        // Ignore
      }
    }

    return decoded;
  }

  private isMostlyPrintable(str: string): boolean {
    if (!str) return false;
    let printable = 0;
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if ((code >= 32 && code <= 126) || code === 10 || code === 13 || code === 9) {
        printable++;
      }
    }
    return printable / str.length >= 0.85;
  }
}

export const unicodeNormalizer = new UnicodeNormalizer();
export default unicodeNormalizer;
