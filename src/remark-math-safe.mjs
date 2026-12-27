// @ts-check
/**
 * Currency-safe LaTeX math parsing (`remarkMathSafe`) and offline KaTeX MathML -> HAST rendering.
 *
 * - Supports block display math (`$$...$$`), single-line display math (`$$...$$`), and
 *   Pandoc/GitHub-style currency-safe inline math (`$...$`).
 * - Prevents dollar currency amounts (`$100` ... `$200`, `$1,300.00–$2,400.00`, `<Value format="$0.00">`)
 *   from being misparsed as inline math.
 * - Renders LaTeX to pure HAST MathML via KaTeX (`output: "mathml"`) with zero CDN/font requests
 *   and zero browser-DOM parser dependencies (works identically in Node, browser, and `node:vm`).
 */

import { math as micromarkMath } from "micromark-extension-math";
import { mathFromMarkdown, mathToMarkdown } from "mdast-util-math";
import { markdownLineEnding } from "micromark-util-character";
import katex from "katex";

/**
 * @typedef {import("mdast").Root} MdastRoot
 * @typedef {import("hast").Element} HastElement
 * @typedef {import("hast").ElementContent} HastElementContent
 * @typedef {import("hast").Properties} HastProperties
 * @typedef {import("micromark-util-types").Construct} Construct
 * @typedef {import("micromark-util-types").Previous} Previous
 * @typedef {import("micromark-util-types").Resolver} Resolver
 * @typedef {import("micromark-util-types").State} State
 * @typedef {import("micromark-util-types").Token} Token
 * @typedef {import("micromark-util-types").TokenizeContext} TokenizeContext
 * @typedef {import("micromark-util-types").Tokenizer} Tokenizer
 * @typedef {import("mdast-util-from-markdown").CompileContext} CompileContext
 * @typedef {import("mdast-util-from-markdown").Handle} FromMarkdownHandle
 */

/**
 * Checks whether a micromark code is an ASCII digit (`0`-`9`).
 * @param {number | null} code
 * @returns {boolean}
 */
function isAsciiDigit(code) {
  return code !== null && code >= 48 && code <= 57;
}

/**
 * Checks whether a micromark code is whitespace or EOF.
 * @param {number | null} code
 * @returns {boolean}
 */
function isWhitespaceOrEof(code) {
  // micromark encodes tabs as -2 (horizontal tab) followed by -1 (virtual spaces).
  return code === null || code === 32 || code === 9 || code === -2 || code === -1 || markdownLineEnding(code);
}

/**
 * Resolves padding and merges adjacent data tokens in `mathText` events.
 * Mirrors `micromark-extension-math`'s `resolveMathText`.
 * @type {Resolver}
 */
function resolveSafeMathText(events) {
  let tailExitIndex = events.length - 4;
  let headEnterIndex = 3;
  /** @type {number} */
  let index;
  /** @type {number | undefined} */
  let enter;

  if (
    headEnterIndex < tailExitIndex &&
    (events[headEnterIndex][1].type === "lineEnding" ||
      events[headEnterIndex][1].type === "space") &&
    (events[tailExitIndex][1].type === "lineEnding" ||
      events[tailExitIndex][1].type === "space")
  ) {
    index = headEnterIndex;
    while (++index < tailExitIndex) {
      if (events[index][1].type === "mathTextData") {
        events[tailExitIndex][1].type = "mathTextPadding";
        events[headEnterIndex][1].type = "mathTextPadding";
        headEnterIndex += 2;
        tailExitIndex -= 2;
        break;
      }
    }
  }

  index = headEnterIndex - 1;
  tailExitIndex += 1;
  while (++index <= tailExitIndex) {
    if (enter === undefined) {
      if (index !== tailExitIndex && events[index][1].type !== "lineEnding") {
        enter = index;
      }
    } else if (index === tailExitIndex || events[index][1].type === "lineEnding") {
      events[enter][1].type = "mathTextData";
      if (index !== enter + 2) {
        events[enter][1].end = events[index - 1][1].end;
        events.splice(enter + 2, index - enter - 2);
        tailExitIndex -= index - enter - 2;
        index = enter + 2;
      }
      enter = undefined;
    }
  }
  return events;
}

/**
 * @this {TokenizeContext}
 * @param {number | null} code
 * @returns {boolean}
 */
function safeMathTextPrevious(code) {
  return code !== 36 || this.events[this.events.length - 1][1].type === "characterEscape";
}

/**
 * Creates a currency-safe `micromark` text construct for `$...$` and `$$...$$`.
 *
 * Rules for single-dollar `$...$`:
 * - Opening `$` cannot be preceded by an ASCII digit (`100$+200$`) or followed by whitespace (`$ 5$`).
 * - Closing `$` cannot be preceded by whitespace (`$100 and $200`) or followed by an ASCII digit (`$100–$200`).
 * - Unescaped `$` inside a single-dollar span aborts the match so currency amounts like
 *   `$100 and $x + y$` do not swallow `$100 ... $`.
 * - Backslash-escaped `\$` inside math is preserved as data and does not close the span.
 *
 * @returns {Construct}
 */
function createSafeMathTextConstruct() {
  return {
    tokenize: tokenizeSafeMathText,
    resolve: resolveSafeMathText,
    previous: safeMathTextPrevious,
    name: "mathText",
  };

  /**
   * @this {TokenizeContext}
   * @param {Parameters<Tokenizer>[0]} effects
   * @param {Parameters<Tokenizer>[1]} ok
   * @param {Parameters<Tokenizer>[2]} nok
   * @returns {State}
   */
  function tokenizeSafeMathText(effects, ok, nok) {
    const prevCode = this.previous;
    let sizeOpen = 0;
    let size = 0;
    /** @type {Token | undefined} */
    let token;
    /** @type {number | null} */
    let lastCode = null;
    let sawData = false;

    return start;

    /** @type {State} */
    function start(code) {
      effects.enter("mathText");
      effects.enter("mathTextSequence");
      return sequenceOpen(code);
    }

    /** @type {State} */
    function sequenceOpen(code) {
      if (code === 36) {
        effects.consume(code);
        sizeOpen += 1;
        return sequenceOpen;
      }
      if (sizeOpen === 0) {
        return nok(code);
      }
      if (sizeOpen === 1) {
        if (isAsciiDigit(prevCode) || isWhitespaceOrEof(code)) {
          return nok(code);
        }
      }
      effects.exit("mathTextSequence");
      return between(code);
    }

    /** @type {State} */
    function between(code) {
      if (code === null) {
        return nok(code);
      }
      if (code === 36) {
        if (sizeOpen === 1 && (!sawData || isWhitespaceOrEof(lastCode))) {
          return nok(code);
        }
        token = effects.enter("mathTextSequence");
        size = 0;
        return sequenceClose(code);
      }
      if (code === 32) {
        lastCode = code;
        effects.enter("space");
        effects.consume(code);
        effects.exit("space");
        return between;
      }
      if (markdownLineEnding(code)) {
        lastCode = code;
        effects.enter("lineEnding");
        effects.consume(code);
        effects.exit("lineEnding");
        return between;
      }
      effects.enter("mathTextData");
      return data(code);
    }

    /** @type {State} */
    function data(code) {
      if (code === null || code === 32 || code === 36 || markdownLineEnding(code)) {
        effects.exit("mathTextData");
        return between(code);
      }
      if (code === 92) {
        sawData = true;
        lastCode = code;
        effects.consume(code);
        return dataAfterBackslash;
      }
      sawData = true;
      lastCode = code;
      effects.consume(code);
      return data;
    }

    /** @type {State} */
    function dataAfterBackslash(code) {
      if (code === 36 || code === 92) {
        sawData = true;
        lastCode = code;
        effects.consume(code);
        return data;
      }
      return data(code);
    }

    /** @type {State} */
    function sequenceClose(code) {
      if (code === 36) {
        effects.consume(code);
        size += 1;
        return sequenceClose;
      }
      if (size === sizeOpen) {
        if (sizeOpen === 1 && isAsciiDigit(code)) {
          return nok(code);
        }
        effects.exit("mathTextSequence");
        effects.exit("mathText");
        return ok(code);
      }
      if (sizeOpen === 1) {
        return nok(code);
      }
      sawData = true;
      lastCode = 36;
      if (token) {
        token.type = "mathTextData";
      }
      return data(code);
    }
  }
}

/**
 * Creates the currency-safe `micromark` extension combining `mathFlow` (`$$...$$` blocks)
 * with the currency-safe `mathText` construct.
 * @returns {import("micromark-util-types").Extension}
 */
function createSafeMicromarkMathExtension() {
  const base = micromarkMath({ singleDollarTextMath: true });
  return {
    flow: base.flow,
    text: {
      [36]: createSafeMathTextConstruct(),
    },
  };
}

/**
 * Extends `mathFromMarkdown` so `$$...$$` parsed via `mathText` records `data.mdoDisplayMath = true`.
 * @returns {import("mdast-util-from-markdown").Extension}
 */
function createSafeMathFromMarkdown() {
  const base = mathFromMarkdown();
  /**
   * @this {CompileContext}
   * @param {Parameters<FromMarkdownHandle>[0]} token
   * @returns {void}
   */
  function exitMathTextSequence(token) {
    if (
      typeof token.start.offset !== "number" ||
      typeof token.end.offset !== "number" ||
      token.end.offset - token.start.offset < 2
    ) {
      return;
    }
    for (let i = this.stack.length - 1; i >= 0; i -= 1) {
      const node = this.stack[i];
      if (node && node.type === "inlineMath") {
        if (!node.data) {
          node.data = {};
        }
        /** @type {Record<string, unknown>} */ (node.data).mdoDisplayMath = true;
        break;
      }
    }
  }

  return {
    ...base,
    exit: {
      ...base.exit,
      mathTextSequence: exitMathTextSequence,
    },
  };
}

/**
 * Unified/remark plugin enabling currency-safe LaTeX math (`$...$` and `$$...$$`).
 * @this {import("unified").Processor<any, any, any, any, any>}
 * @returns {void}
 */
export function remarkMathSafe() {
  const data = /** @type {Record<string, unknown>} */ (this.data());
  const micromarkExtensions =
    /** @type {import("micromark-util-types").Extension[]} */ (
      data.micromarkExtensions || (data.micromarkExtensions = [])
    );
  const fromMarkdownExtensions =
    /** @type {import("mdast-util-from-markdown").Extension[]} */ (
      data.fromMarkdownExtensions || (data.fromMarkdownExtensions = [])
    );
  const toMarkdownExtensions =
    /** @type {import("mdast-util-to-markdown").Options[]} */ (
      data.toMarkdownExtensions || (data.toMarkdownExtensions = [])
    );

  micromarkExtensions.push(createSafeMicromarkMathExtension());
  fromMarkdownExtensions.push(createSafeMathFromMarkdown());
  toMarkdownExtensions.push(mathToMarkdown({ singleDollarTextMath: true }));
}

/**
 * Converts a numeric character reference to a string, substituting U+FFFD for
 * values that `String.fromCodePoint` would reject (out of range) or that are
 * not valid Unicode scalar values (NUL, surrogates).
 * @param {number} cp
 * @returns {string}
 */
function codePointToString(cp) {
  if (!Number.isSafeInteger(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return "\uFFFD";
  }
  return String.fromCodePoint(cp);
}

/**
 * Decodes standard XML/HTML character references emitted by KaTeX MathML output.
 * @param {string} text
 * @returns {string}
 */
function decodeXmlEntities(text) {
  if (!text.includes("&")) {
    return text;
  }
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([a-zA-Z]+));/g, (match, hex, dec, named) => {
    if (hex || dec) {
      const cp = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
      return codePointToString(cp);
    }
    switch (named) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "nbsp":
        return "\u00a0";
      default:
        return match;
    }
  });
}

/**
 * Parses a well-formed HTML/MathML fragment string (produced by KaTeX `output: "mathml"`)
 * into pure HAST `ElementContent[]` without relying on browser DOM APIs or `allowDangerousHtml`.
 * @param {string} html
 * @returns {HastElementContent[]}
 */
export function parseMathmlHtmlToHast(html) {
  /** @type {HastElementContent[]} */
  const rootChildren = [];
  /** @type {HastElement[]} */
  const stack = [];
  let cursor = 0;

  const pushNode = /** @param {HastElementContent} node */ (node) => {
    if (stack.length > 0) {
      stack[stack.length - 1].children.push(node);
    } else {
      rootChildren.push(node);
    }
  };

  while (cursor < html.length) {
    const ltIdx = html.indexOf("<", cursor);
    if (ltIdx === -1) {
      const tail = html.slice(cursor);
      if (tail) {
        pushNode({ type: "text", value: decodeXmlEntities(tail) });
      }
      break;
    }
    if (ltIdx > cursor) {
      pushNode({ type: "text", value: decodeXmlEntities(html.slice(cursor, ltIdx)) });
    }

    // Closing tag: </tagName>
    if (html[ltIdx + 1] === "/") {
      const gtIdx = html.indexOf(">", ltIdx + 2);
      if (gtIdx === -1) {
        break;
      }
      const closeName = html.slice(ltIdx + 2, gtIdx).trim();
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].tagName === closeName) {
          stack.length = i;
          break;
        }
      }
      cursor = gtIdx + 1;
      continue;
    }

    // Opening or self-closing tag: <tagName attr="val" ...>
    let idx = ltIdx + 1;
    let inQuote = "";
    let gtIdx = -1;
    while (idx < html.length) {
      const ch = html[idx];
      if (inQuote) {
        if (ch === inQuote) {
          inQuote = "";
        }
      } else if (ch === '"' || ch === "'") {
        inQuote = ch;
      } else if (ch === ">") {
        gtIdx = idx;
        break;
      }
      idx += 1;
    }
    if (gtIdx === -1) {
      pushNode({ type: "text", value: decodeXmlEntities(html.slice(ltIdx)) });
      break;
    }

    let rawTagInner = html.slice(ltIdx + 1, gtIdx).trim();
    let selfClosing = false;
    if (rawTagInner.endsWith("/")) {
      selfClosing = true;
      rawTagInner = rawTagInner.slice(0, -1).trim();
    }

    const nameMatch = /^([a-zA-Z][a-zA-Z0-9:-]*)/.exec(rawTagInner);
    if (!nameMatch) {
      cursor = gtIdx + 1;
      continue;
    }
    const tagName = nameMatch[1];
    const attrSource = rawTagInner.slice(nameMatch[0].length);
    /** @type {HastProperties} */
    const properties = {};

    const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let attrMatch;
    while ((attrMatch = attrRe.exec(attrSource)) !== null) {
      const attrName = attrMatch[1];
      const rawVal = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "";
      const decodedVal = decodeXmlEntities(rawVal);
      if (attrName === "class") {
        properties.className = decodedVal.split(/\s+/).filter(Boolean);
      } else {
        properties[attrName] = decodedVal;
      }
    }

    /** @type {HastElement} */
    const el = {
      type: "element",
      tagName,
      properties,
      children: [],
    };
    pushNode(el);
    if (!selfClosing) {
      stack.push(el);
    }
    cursor = gtIdx + 1;
  }

  return rootChildren;
}

/**
 * Renders a LaTeX math string into a pure-HAST element using offline KaTeX MathML output
 * (zero CDN requests, zero external fonts, works in Node, browser, and `node:vm`).
 * @param {string} latex
 * @param {{ displayMode?: boolean, block?: boolean }} [options={}]
 * @returns {HastElement}
 */
export function renderLatexToHast(latex, options = {}) {
  const source = typeof latex === "string" ? latex : String(latex ?? "");
  const displayMode = options.displayMode === true;
  const block = options.block === true;

  const renderedHtml = katex.renderToString(source, {
    output: "mathml",
    displayMode,
    throwOnError: false,
    strict: false,
  });

  const parsedChildren = parseMathmlHtmlToHast(renderedHtml);
  const hasError = renderedHtml.includes('class="katex-error"');
  const classes = ["mdo-math"];
  if (block) {
    classes.push("mdo-math-display");
  } else if (displayMode) {
    classes.push("mdo-math-display-inline");
  } else {
    classes.push("mdo-math-inline");
  }
  if (hasError) {
    classes.push("mdo-math-error");
  }

  return {
    type: "element",
    tagName: block ? "div" : "span",
    properties: {
      className: classes,
    },
    children: parsedChildren,
  };
}

export default remarkMathSafe;
