import { applyEdits, createScanner, findNodeAtLocation, FormattingOptions, modify, Node, parse, parseTree, ParseError, printParseErrorCode, SyntaxKind } from 'jsonc-parser';

/** 1-based line and column of an offset. */
function lineColumn(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === '\n') { line++; lastNewline = i; }
  }
  return { line, column: offset - lastNewline };
}

const CAMEL_BOUNDARY = /([a-z])([A-Z])/g;

/** `PropertyNameExpected` -> `property name expected`. */
function errorWords(code: ParseError['error']): string {
  return printParseErrorCode(code).replace(CAMEL_BOUNDARY, '$1 $2').toLowerCase();
}

/**
 * The first parse error in words, with its line and column (#872: it was the
 * numeric jsonc-parser code and an offset, `3 at offset 378`), and how many
 * more follow. Never the file's text: it can hold secrets (#755).
 */
function formatErrors(text: string, errors: ParseError[]): string {
  const [first] = errors;
  if (!first) return 'no JSON value';
  const { line, column } = lineColumn(text, first.offset);
  const more = errors.length > 1 ? ` (and ${errors.length - 1} more error${errors.length > 2 ? 's' : ''} after it)` : '';
  return `${errorWords(first.error)} at line ${line}, column ${column}${more}`;
}

/**
 * `JSON.parse`, but a failure names the error and its offset only. V8's message
 * quotes the text around the error (`"{"note":LEAK755SEN"... is not valid
 * JSON`), and these are files index-server reads but does not own, which can
 * hold secrets (#755). The offset comes from jsonc-parser in strict mode.
 */
export function parseStrictJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    const errors: ParseError[] = [];
    parse(text, errors, { allowTrailingComma: false, disallowComments: true });
    const first = errors[0];
    throw new Error(first ? `Invalid JSON: ${printParseErrorCode(first.error)} at offset ${first.offset}` : 'Invalid JSON');
  }
}

export function parseJsonc(text: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const parsed = parse(text, errors, { allowTrailingComma: true, disallowComments: false }) as unknown;
  if (errors.length > 0) throw new Error(`Invalid JSONC: ${formatErrors(text, errors)}`);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid JSONC: expected object root');
  }
  return parsed as Record<string, unknown>;
}

function eolOf(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/** Leading whitespace of the line containing `offset`. */
function lineIndent(text: string, offset: number): string {
  let start = offset;
  while (start > 0 && text[start - 1] !== '\n') start -= 1;
  let end = start;
  while (end < text.length && (text[end] === ' ' || text[end] === '\t')) end += 1;
  return text.slice(start, end);
}

/** The file's indent unit: the indentation of the root object's first property; default two spaces. */
function indentUnit(text: string, tree: Node): string {
  const first = tree.children?.[0];
  const indent = first ? lineIndent(text, first.offset) : '';
  return indent.length > 0 ? indent : '  ';
}

function formattingFor(text: string, tree: Node): FormattingOptions {
  const unit = indentUnit(text, tree);
  return unit.includes('\t')
    ? { insertSpaces: false, tabSize: 1, eol: eolOf(text) }
    : { insertSpaces: true, tabSize: unit.length, eol: eolOf(text) };
}

/**
 * Sets (or with `value === undefined`, removes) the property at `editPath`,
 * changing only that property's bytes (#704).
 *
 * jsonc-parser's formatter widens an insert or remove to whole lines, which
 * re-flows the PREVIOUS sibling: a compact one-line foreign server got expanded
 * when index-server was removed after it. So inserts and removes are applied
 * unformatted and new properties are laid out here at the siblings' own
 * indentation. Only an in-place value replacement goes through the formatter,
 * whose range then covers just the new value.
 */
export function applyJsoncEdit(text: string, editPath: Array<string | number>, value: unknown): string {
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0 || !tree) throw new Error(`Invalid JSONC: ${formatErrors(text, errors)}`);

  if (value === undefined) {
    // jsonc-parser removes a FIRST property from just after `{` up to the next
    // property, which takes the next line's newline and indentation with it
    // (`{\n  "a": 1,\n  "b": 2\n}` became `{"b": 2\n}`). Remove from the property
    // to the next one instead, so the next line keeps its bytes (#754).
    const property = findNodeAtLocation(tree, editPath)?.parent;
    const siblings = property?.parent?.type === 'object' ? property.parent.children ?? [] : [];
    // The usual layout, one property per line: remove the property's own
    // lines (with the comment lines directly above it, which describe it) and
    // nothing else, so a neighbour's comment stays with the neighbour
    // (review S4). Other layouts fall through to the byte-range rules below.
    if (property) {
      const lineEdits = removePropertyLines(text, property, siblings);
      if (lineEdits) return applyEdits(text, lineEdits);
    }
    if (property && siblings.length > 1 && siblings[0] === property) {
      return applyEdits(text, [{ offset: property.offset, length: siblings[1].offset - property.offset, content: '' }]);
    }
    const index = property ? siblings.indexOf(property) : -1;
    // A middle property: remove it through the start of the next one, as for the first.
    if (property && index > 0 && index < siblings.length - 1) {
      return applyEdits(text, [{ offset: property.offset, length: siblings[index + 1].offset - property.offset, content: '' }]);
    }
    // The last property: jsonc-parser removes from the end of the previous
    // sibling, which deletes a comment after that sibling's comma (#872: a
    // legacy `.vscode/mcp.json` lost `"other": {...}, // note`). Remove only
    // the comma, then this property's own line(s).
    if (property && index > 0) {
      const lastEdit = removeLastProperty(text, siblings[index - 1], property);
      if (lastEdit) return applyEdits(text, lastEdit);
    }
    return applyEdits(text, modify(text, editPath, undefined, {}));
  }

  const key = editPath[editPath.length - 1];
  const parent = findNodeAtLocation(tree, editPath.slice(0, -1));
  const siblings = parent?.type === 'object' ? parent.children ?? [] : [];
  if (typeof key === 'string' && !findNodeAtLocation(tree, editPath) && siblings.length > 0) {
    const last = siblings[siblings.length - 1];
    const indent = lineIndent(text, last.offset);
    const eol = eolOf(text);
    // Serializing OUR value at the siblings' depth; the user's text is only
    // touched through the structural insert edit below.
    const body = JSON.stringify(value, null, indentUnit(text, tree)).replaceAll('\n', `${eol}${indent}`);
    const content = `,${eol}${indent}${JSON.stringify(key)}: ${body}`;
    return applyEdits(text, [{ offset: last.offset + last.length, length: 0, content }]);
  }

  const edits = modify(text, editPath, value, {
    formattingOptions: formattingFor(text, tree),
    getInsertionIndex: properties => properties.length,
  });
  return applyEdits(text, edits);
}

/**
 * Edits that remove `property`, the last member of its object, leaving the
 * comments around it. Null when the layout is not the plain one (a trailing
 * comma after it, or something other than whitespace before it on its line):
 * the caller then falls back to jsonc-parser's own removal.
 */
function removeLastProperty(text: string, previous: Node, property: Node): Array<{ offset: number; length: number; content: string }> | null {
  const between = createScanner(text.slice(previous.offset + previous.length, property.offset), false);
  let comma = -1;
  for (let kind = between.scan(); kind !== SyntaxKind.EOF; kind = between.scan()) {
    if (kind === SyntaxKind.CommaToken) { comma = previous.offset + previous.length + between.getTokenOffset(); break; }
  }
  if (comma < 0) return null;
  const after = createScanner(text.slice(property.offset + property.length), false);
  let next = after.scan();
  while (next === SyntaxKind.Trivia || next === SyntaxKind.LineBreakTrivia || next === SyntaxKind.LineCommentTrivia || next === SyntaxKind.BlockCommentTrivia) next = after.scan();
  if (next !== SyntaxKind.CloseBraceToken) return null;
  let lineStart = property.offset;
  while (lineStart > 0 && (text[lineStart - 1] === ' ' || text[lineStart - 1] === '\t')) lineStart -= 1;
  if (lineStart > 0 && text[lineStart - 1] !== '\n') return null;
  // Take the line break before the property's line with it.
  const from = lineStart > 0 ? lineStart - (text[lineStart - 2] === '\r' ? 2 : 1) : lineStart;
  if (from <= comma) return null;
  return [
    { offset: comma, length: 1, content: '' },
    { offset: from, length: property.offset + property.length - from, content: '' },
  ];
}

function lineStartOf(text: string, offset: number): number {
  let start = offset;
  while (start > 0 && text[start - 1] !== '\n') start -= 1;
  return start;
}

/**
 * Edits that remove `property` as whole lines, or null when it does not sit on
 * lines of its own. Removed: the comment-only lines directly above it (after
 * the previous sibling), its own lines, and a comment after it on its last
 * line. When it is the last property and has no trailing comma, the previous
 * sibling's comma goes too, and nothing else.
 */
function removePropertyLines(text: string, property: Node, siblings: Node[]): Array<{ offset: number; length: number; content: string }> | null {
  const index = siblings.indexOf(property);
  const start = lineStartOf(text, property.offset);
  if (text.slice(start, property.offset).trim() !== '') return null;
  // After the value: optional comma, optional comment, then the end of the line.
  let i = property.offset + property.length;
  while (text[i] === ' ' || text[i] === '\t') i += 1;
  const hasComma = text[i] === ',';
  if (hasComma) i += 1;
  while (text[i] === ' ' || text[i] === '\t') i += 1;
  if (text.startsWith('//', i)) {
    while (i < text.length && text[i] !== '\n') i += 1;
  } else if (text.startsWith('/*', i)) {
    const close = text.indexOf('*/', i + 2);
    if (close < 0 || text.slice(i, close).includes('\n')) return null;
    i = close + 2;
    while (text[i] === ' ' || text[i] === '\t' || text[i] === '\r') i += 1;
  }
  if (text[i] === '\r') i += 1;
  if (i < text.length && text[i] !== '\n') return null;
  const end = i < text.length ? i + 1 : i;
  // Comment-only lines directly above, but never above the previous sibling's end.
  const floor = index > 0 ? siblings[index - 1].offset + siblings[index - 1].length : property.parent?.offset ?? 0;
  let blockStart = start;
  for (;;) {
    if (blockStart === 0) break;
    const prevStart = lineStartOf(text, blockStart - 1);
    const line = text.slice(prevStart, blockStart).trim();
    if (prevStart <= floor || !(line.startsWith('//') || (line.startsWith('/*') && line.endsWith('*/')))) break;
    blockStart = prevStart;
  }
  const edits = [{ offset: blockStart, length: end - blockStart, content: '' }];
  const isLast = index === siblings.length - 1;
  if (isLast && !hasComma && index > 0) {
    const previous = siblings[index - 1];
    const scanner = createScanner(text.slice(previous.offset + previous.length, blockStart), false);
    let comma = -1;
    for (let kind = scanner.scan(); kind !== SyntaxKind.EOF; kind = scanner.scan()) {
      if (kind === SyntaxKind.CommaToken) { comma = previous.offset + previous.length + scanner.getTokenOffset(); break; }
    }
    if (comma < 0) return null;
    edits.unshift({ offset: comma, length: 1, content: '' });
  }
  return edits;
}
