/**
 * @fileoverview Zero-dependency lexically-safe JavaScript & CSS compactor.
 *
 * Strips comments, leading/trailing indentation, and redundant blank lines while
 * preserving strings, nested template literals (`${...}`), regex literals, and
 * ASI-significant newlines so output is 100% syntactically identical to input.
 */

const REGEX_PREV_KEYWORDS = new Set([
  'return',
  'typeof',
  'void',
  'delete',
  'throw',
  'case',
  'in',
  'of',
  'instanceof',
  'new',
  'yield',
  'await',
  'else',
  'do',
]);

const REGEX_AFTER_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

function isIdentStart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    ch === '_' ||
    ch === '$' ||
    code > 127
  );
}

function isIdentPart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

/**
 * Compacts JavaScript source by stripping line/block comments, indentation,
 * redundant spaces, and blank lines while keeping newlines (ASI-safe).
 *
 * @param {string} source
 * @returns {string}
 */
export function compactJs(source) {
  const src = String(source || '');
  const len = src.length;
  const out = [];
  let i = 0;
  let lineStart = true;
  let prevSig = '';
  let prevIdent = '';
  const parenStack = [];
  const tplBraceDepths = [];
  let braceDepth = 0;
  let lastClosedParenCanRegex = false;

  function pushText(text) {
    if (!text) return;
    out.push(text);
    lineStart = false;
  }

  function canStartRegex() {
    if (!prevSig) return true;
    if (prevSig === 'ident') return REGEX_PREV_KEYWORDS.has(prevIdent);
    if (prevSig === ')') return lastClosedParenCanRegex;
    return !['number', 'string', 'template', 'regex', ']', '++', '--'].includes(prevSig);
  }

  while (i < len) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && next === '\n') i += 2;
      else i += 1;
      if (!lineStart) {
        if (out.length > 0 && out[out.length - 1] === ' ') out.pop();
        out.push('\n');
        lineStart = true;
      }
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      i += 1;
      while (i < len && (src[i] === ' ' || src[i] === '\t')) i += 1;
      if (!lineStart && out.length > 0 && out[out.length - 1] !== ' ' && out[out.length - 1] !== '\n') {
        out.push(' ');
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && src[i] !== '\n' && src[i] !== '\r') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      let hasNl = false;
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n' || src[i] === '\r') hasNl = true;
        i += 1;
      }
      i = Math.min(len, i + 2);
      if (hasNl) {
        if (!lineStart) {
          if (out.length > 0 && out[out.length - 1] === ' ') out.pop();
          out.push('\n');
          lineStart = true;
        }
      } else if (!lineStart && out.length > 0 && out[out.length - 1] !== ' ' && out[out.length - 1] !== '\n') {
        out.push(' ');
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      const start = i;
      i += 1;
      while (i < len) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === ch) {
          i += 1;
          break;
        }
        i += 1;
      }
      pushText(src.slice(start, i));
      prevSig = 'string';
      prevIdent = '';
      lastClosedParenCanRegex = false;
      continue;
    }

    if (ch === '`') {
      const start = i;
      i += 1;
      let resumedExpr = false;
      while (i < len) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === '`') {
          i += 1;
          break;
        }
        if (src[i] === '$' && src[i + 1] === '{') {
          i += 2;
          braceDepth += 1;
          tplBraceDepths.push(braceDepth);
          resumedExpr = true;
          break;
        }
        i += 1;
      }
      pushText(src.slice(start, i));
      prevSig = resumedExpr ? '{' : 'template';
      prevIdent = '';
      lastClosedParenCanRegex = false;
      continue;
    }

    if (ch === '}' && tplBraceDepths.length > 0 && tplBraceDepths[tplBraceDepths.length - 1] === braceDepth) {
      tplBraceDepths.pop();
      braceDepth -= 1;
      const start = i;
      i += 1;
      let resumedExpr = false;
      while (i < len) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === '`') {
          i += 1;
          break;
        }
        if (src[i] === '$' && src[i + 1] === '{') {
          i += 2;
          braceDepth += 1;
          tplBraceDepths.push(braceDepth);
          resumedExpr = true;
          break;
        }
        i += 1;
      }
      pushText(src.slice(start, i));
      prevSig = resumedExpr ? '{' : 'template';
      prevIdent = '';
      lastClosedParenCanRegex = false;
      continue;
    }

    if (ch === '/' && canStartRegex()) {
      const start = i;
      i += 1;
      let inClass = false;
      while (i < len) {
        const c = src[i];
        if (c === '\\') {
          i += 2;
          continue;
        }
        if (c === '[') {
          inClass = true;
          i += 1;
          continue;
        }
        if (c === ']') {
          inClass = false;
          i += 1;
          continue;
        }
        if (c === '/' && !inClass) {
          i += 1;
          break;
        }
        if (c === '\n' || c === '\r') break;
        i += 1;
      }
      while (i < len && isIdentPart(src[i])) i += 1;
      pushText(src.slice(start, i));
      prevSig = 'regex';
      prevIdent = '';
      lastClosedParenCanRegex = false;
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(src[i])) i += 1;
      const ident = src.slice(start, i);
      pushText(ident);
      prevSig = 'ident';
      prevIdent = ident;
      lastClosedParenCanRegex = false;
      continue;
    }

    if (ch >= '0' && ch <= '9') {
      const start = i;
      i += 1;
      while (
        i < len &&
        (isIdentPart(src[i]) ||
          src[i] === '.' ||
          ((src[i] === '+' || src[i] === '-') && (src[i - 1] === 'e' || src[i - 1] === 'E')))
      ) {
        i += 1;
      }
      pushText(src.slice(start, i));
      prevSig = 'number';
      prevIdent = '';
      lastClosedParenCanRegex = false;
      continue;
    }

    if (ch === '(') {
      parenStack.push(prevSig === 'ident' && REGEX_AFTER_PAREN_KEYWORDS.has(prevIdent));
      pushText('(');
      prevSig = '(';
      prevIdent = '';
      lastClosedParenCanRegex = false;
      i += 1;
      continue;
    }

    if (ch === ')') {
      lastClosedParenCanRegex = parenStack.length > 0 ? parenStack.pop() : false;
      pushText(')');
      prevSig = ')';
      prevIdent = '';
      i += 1;
      continue;
    }

    if (ch === '{') {
      braceDepth += 1;
      pushText('{');
      prevSig = '{';
      prevIdent = '';
      lastClosedParenCanRegex = false;
      i += 1;
      continue;
    }

    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      pushText('}');
      prevSig = '}';
      prevIdent = '';
      lastClosedParenCanRegex = false;
      i += 1;
      continue;
    }

    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      pushText(ch + next);
      prevSig = ch + next;
      prevIdent = '';
      lastClosedParenCanRegex = false;
      i += 2;
      continue;
    }

    pushText(ch);
    prevSig = ch;
    prevIdent = '';
    lastClosedParenCanRegex = false;
    i += 1;
  }

  return out.join('').trim();
}

/**
 * Strips comments and redundant whitespace from CSS while preserving quoted
 * strings and `calc(...)` spacing.
 *
 * @param {string} rawCss
 * @returns {string}
 */
export function compactCssText(rawCss) {
  const src = String(rawCss || '');
  const out = [];
  let lastCh = '';
  let quote = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      out.push(ch);
      lastCh = ch;
      if (ch === '\\' && i + 1 < src.length) {
        const esc = src[++i];
        out.push(esc);
        lastCh = esc;
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out.push(ch);
      lastCh = ch;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
      continue;
    }
    if (ch === '\r' || ch === '\n' || ch === '\t') {
      if (lastCh && !/[\s{}:;,]/.test(lastCh)) {
        out.push(' ');
        lastCh = ' ';
      }
      continue;
    }
    if (ch === ' ') {
      if (!lastCh || lastCh === ' ' || lastCh === '{' || lastCh === '}' || lastCh === ';' || lastCh === ':') {
        continue;
      }
      out.push(' ');
      lastCh = ' ';
      continue;
    }
    if ((ch === '{' || ch === '}' || ch === ';' || ch === ',') && lastCh === ' ') {
      out.pop();
    }
    out.push(ch);
    lastCh = ch;
  }
  return out.join('').trim();
}
