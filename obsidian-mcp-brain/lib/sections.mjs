// Pure functions for reading, replacing and deleting heading sections, and for toggling
// checkboxes, within note content. All functions take and return strings; no filesystem I/O.
// Heading and checkbox parsing skip the frontmatter block and fenced code.
// Notes may use LF or CRLF line endings: lines are split on '\n', matched without a trailing
// '\r', and written back with the note's own ending: the ending of its first line break (see
// lineending.mjs).

import { detectLineEnding } from './lineending.mjs';
import { readFrontmatter } from './frontmatter.mjs';

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const CHECKBOX_RE = /^\s*[-*]\s+\[([ xX])\]\s+(.*)$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

const stripCr = (line) => (line.endsWith('\r') ? line.slice(0, -1) : line);
const isBlank = (line) => line.trim() === '';

/**
 * Computes which lines are not the note's own text: those of the frontmatter block, and those
 * inside a fenced code block (``` or ~~~, optionally indented up to 3 spaces). Heading and
 * checkbox parsing skips them — otherwise a YAML comment, or a code sample containing e.g.
 * `# comment` or `- [ ] text`, would be misread as real note structure. The frontmatter is the
 * block readFrontmatter returns, so the two agree on where it ends.
 * @param {string} content - The whole note.
 * @returns {boolean[]} true for each line index that is skipped (opening and closing fence and
 *   frontmatter lines included, since none is itself a heading or checkbox line).
 */
function computeSkipMask(content) {
  const lines = content.split('\n');
  const mask = new Array(lines.length).fill(false);
  const frontmatter = readFrontmatter(content);
  const start = frontmatter ? frontmatter.split('\n').length : 0;
  mask.fill(true, 0, start);
  let fenceChar = null;
  let fenceLen = 0;
  for (let i = start; i < lines.length; i++) {
    const m = FENCE_RE.exec(lines[i]);
    if (fenceChar) {
      mask[i] = true;
      if (m && m[1][0] === fenceChar && m[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
    } else if (m) {
      fenceChar = m[1][0];
      fenceLen = m[1].length;
      mask[i] = true;
    }
  }
  return mask;
}

/**
 * Parses all ATX headings (# through ######) in content, ignoring the frontmatter and lines
 * inside fenced code blocks. Setext-style (===/---) headings are not recognised, and neither is
 * a heading with no text (a line of only '#' marks), which CommonMark would call an empty heading.
 * @returns {Array<{text: string, level: number, line: number, bodyEndLine: number}>}
 *   line is 1-based. bodyEndLine is the 1-based last line belonging to this heading's
 *   section — everything up to (but not including) the next heading of the same or
 *   shallower level, or the last line of the file if there is none.
 */
export function findHeadings(content) {
  const lines = content.split('\n');
  const skip = computeSkipMask(content);
  const headings = [];
  lines.forEach((line, i) => {
    if (skip[i]) return;
    const m = HEADING_RE.exec(stripCr(line));
    // A line that is only '#' marks and white space has no text to name it by, so it is not a
    // heading here: the outline, read-note and edit-note all agree on that.
    if (m && m[2].trim() !== '') headings.push({ text: m[2].trim(), level: m[1].length, line: i + 1 });
  });
  return headings.map((h, idx) => {
    let bodyEndLine = lines.length;
    for (let j = idx + 1; j < headings.length; j++) {
      if (headings[j].level <= h.level) {
        bodyEndLine = headings[j].line - 1;
        break;
      }
    }
    return { ...h, bodyEndLine };
  });
}

/**
 * Constructs an error message for an ambiguous match, listing all matches and suggesting
 * the user retry with an occurrence parameter to disambiguate.
 * @param {string} kind — "heading" or "task" (used in error message)
 * @param {string} matchText — the search term that matched multiple times
 * @param {Array} matches — array of matching objects
 * @param {Function} describeMatch — function that takes a match and returns a descriptive string
 * @returns {Error} an error with formatted message describing all matches
 */
function ambiguityError(kind, matchText, matches, describeMatch) {
  const list = matches.map((m, i) => `${i + 1}. ${describeMatch(m)}`).join('\n');
  return new Error(
    `Ambiguous ${kind} "${matchText}" — ${matches.length} matches:\n${list}\nRetry with an occurrence parameter (1-${matches.length}).`,
  );
}

/**
 * Selects a match from an array using a 1-based occurrence index, with validation and
 * fallback to the first match if occurrence is undefined. Throws if occurrence is not a
 * positive integer or if the requested occurrence index is out of bounds.
 * @param {Array} matches — array of matches to select from
 * @param {number} occurrence — 1-based index into matches; undefined defaults to the first match
 * @returns {*} the selected match object
 * @throws {Error} if occurrence is not a positive integer, or if index is out of bounds
 */
function pickMatch(matches, occurrence) {
  if (occurrence !== undefined && !(Number.isInteger(occurrence) && occurrence >= 1)) {
    throw new Error(`Invalid occurrence ${occurrence}: must be a positive integer`);
  }
  const idx = occurrence !== undefined ? occurrence - 1 : 0;
  const match = matches[idx];
  if (!match) {
    throw new Error(
      `Invalid occurrence ${occurrence}: ${matches.length} match(es) available`,
    );
  }
  return match;
}

/**
 * Finds the one heading `heading` (exact text) names, using the 1-based `occurrence` to choose
 * between several. Shared by every section operation, so they all agree on what a heading
 * refers to and fail the same way.
 * @throws {Error} if there is no such heading, if it is ambiguous and no occurrence was given,
 *   or if the occurrence is invalid.
 */
function locateHeading(content, heading, occurrence) {
  const matches = findHeadings(content).filter(h => h.text === heading);
  if (matches.length === 0) {
    throw new Error(`Heading not found: ${heading}`);
  }
  if (matches.length > 1 && occurrence === undefined) {
    throw ambiguityError('heading', heading, matches, m => `line ${m.line} (level ${m.level})`);
  }
  return pickMatch(matches, occurrence);
}

/**
 * The last line (1-based) of a section that is not a blank line: the section's own extent,
 * without the blank lines that separate it from whatever follows.
 */
function contentEndLine(lines, h) {
  let end = h.bodyEndLine;
  while (end > h.line && isBlank(lines[end - 1])) end--;
  return end;
}

/**
 * The text of lines h.line through `end` (1-based, inclusive), joined with LF, without a
 * carriage return left on the last line.
 */
function sectionText(lines, h, end) {
  return stripCr(lines.slice(h.line - 1, end).join('\n'));
}

/**
 * Replaces the content under the heading matching `heading` (exact text) with `newBody`,
 * leaving the heading line itself untouched. The replaced span runs from immediately after
 * the heading line to the section's last non-blank line, which is the last line before the
 * next heading of the same or shallower level, or end of file. The blank lines after that
 * line are kept, and trailing newlines in `newBody` are ignored, so the result does not depend
 * on whether the caller ended its text with one. A `newBody` of only white space clears the
 * section. `newBody` is written with the note's own line ending.
 *
 * Throws if `heading` matches no heading, or matches more than one and no `occurrence`
 * (1-based) is given to disambiguate. Also throws if the first non-blank line of `newBody`
 * is that heading again (same level and text), which would leave the note with two.
 */
export function replaceSection(content, heading, newBody, occurrence) {
  const match = locateHeading(content, heading, occurrence);
  const lines = content.split('\n');
  const crlf = detectLineEnding(content) === '\r\n';

  const end = contentEndLine(lines, match);
  const body = newBody.replace(/(\r?\n)+$/, '');
  const first = HEADING_RE.exec(stripCr(body.split('\n').find(l => !isBlank(l)) ?? ''));
  if (first && first[1].length === match.level && first[2].trim() === match.text) {
    throw new Error(`content starts with the heading "${first[1]} ${match.text}", which replace-section keeps: send the body only, without that line`);
  }
  // A body of only spaces, tabs and line breaks clears the section, like an empty one.
  const bodyLines = /^[ \t\r\n]*$/.test(body) ? [] : body.split(/\r?\n/).map(l => (crlf ? l + '\r' : l));
  const before = lines.slice(0, match.line);
  const kept = lines.slice(end, match.bodyEndLine);
  const after = lines.slice(match.bodyEndLine);

  const result = [...before, ...bodyLines, ...kept, ...after];
  // A new line that ends up last has no line break after it, so it must not carry the '\r'.
  if (crlf && kept.length === 0 && after.length === 0 && bodyLines.length > 0) {
    result[result.length - 1] = stripCr(result[result.length - 1]);
  }
  return result.join('\n');
}

/**
 * Removes the heading matching `heading` (exact text) along with its entire body — the
 * heading line itself plus everything up to (but not including) the next heading of the
 * same or shallower level, or end of file. Unlike replaceSection, nothing is left behind.
 * When the section runs to the end of the file, the blank lines that separated it from what
 * is before it go too, and the file keeps its final newline if it had one (and gains none if
 * it had not); a note that is left with nothing becomes ''.
 *
 * Throws if `heading` matches no heading, or matches more than one and no `occurrence`
 * (1-based) is given to disambiguate.
 */
export function deleteSection(content, heading, occurrence) {
  const match = locateHeading(content, heading, occurrence);
  const lines = content.split('\n');
  const before = lines.slice(0, match.line - 1);
  const after = lines.slice(match.bodyEndLine);
  if (after.length > 0) return [...before, ...after].join('\n');
  const endsWithNewline = lines[lines.length - 1] === '';
  while (before.length > 0 && isBlank(before[before.length - 1])) before.pop();
  if (before.length === 0) return '';
  if (endsWithNewline) return [...before, ''].join('\n');
  // Without a '\n' after it, the last kept line must not carry a '\r' either.
  before[before.length - 1] = stripCr(before[before.length - 1]);
  return before.join('\n');
}

/**
 * Returns the section a heading names: the heading line and everything under it up to the
 * next heading of the same or shallower level, sub-sections included, without the blank
 * lines that follow it. replaceSection replaces this extent and keeps the blank lines after
 * it; deleteSection removes the heading line and everything up to the next heading, blank
 * lines included.
 *
 * Throws like replaceSection when the heading is unknown or ambiguous.
 * @returns {string}
 */
export function readSection(content, heading, occurrence) {
  const match = locateHeading(content, heading, occurrence);
  const lines = content.split('\n');
  return sectionText(lines, match, contentEndLine(lines, match));
}

/**
 * Every section of a note, each exactly as readSection returns it.
 * @returns {string[]}
 */
export function sectionTexts(content) {
  const lines = content.split('\n');
  return findHeadings(content).map(h => sectionText(lines, h, contentEndLine(lines, h)));
}

/**
 * Lists a note's headings with what a reader needs to choose one: its level, where it is,
 * how large the section is (sub-sections included), and which occurrence of that text it is.
 * The result's `chars` and `lines` are the note's total length and line count; each heading's
 * `chars` is the length readSection returns for that heading.
 * @returns {{chars: number, lines: number, headings: Array<{text: string, level: number,
 *   line: number, endLine: number, chars: number, occurrence: number, total: number}>}}
 */
export function outlineSections(content) {
  const lines = content.split('\n');
  const headings = findHeadings(content);
  const totals = new Map();
  for (const h of headings) totals.set(h.text, (totals.get(h.text) ?? 0) + 1);
  const seen = new Map();
  const total = content === '' ? 0 : lines.length - (content.endsWith('\n') ? 1 : 0);
  return {
    chars: content.length,
    lines: total,
    headings: headings.map(h => {
      const endLine = contentEndLine(lines, h);
      const occurrence = (seen.get(h.text) ?? 0) + 1;
      seen.set(h.text, occurrence);
      return {
        text: h.text,
        level: h.level,
        line: h.line,
        endLine,
        chars: sectionText(lines, h, endLine).length,
        occurrence,
        total: totals.get(h.text),
      };
    }),
  };
}

/**
 * Parses all Markdown checkbox list items (`- [ ]`/`- [x]`, `*` bullets also accepted),
 * ignoring the frontmatter and lines inside fenced code blocks.
 * @returns {Array<{text: string, checked: boolean, line: number}>} line is 1-based.
 */
export function findCheckboxes(content) {
  const lines = content.split('\n');
  const skip = computeSkipMask(content);
  const boxes = [];
  lines.forEach((line, i) => {
    if (skip[i]) return;
    const m = CHECKBOX_RE.exec(stripCr(line));
    if (m) boxes.push({ text: m[2].trim(), checked: m[1].toLowerCase() === 'x', line: i + 1 });
  });
  return boxes;
}

/**
 * Sets the checked state of the checkbox line whose text (after the marker) exactly
 * matches `taskText`. If `checked` is omitted, the box's current state is flipped;
 * otherwise it's set to that explicit boolean.
 *
 * Throws if `taskText` matches no checkbox, or matches more than one and no `occurrence`
 * (1-based) is given to disambiguate.
 */
export function toggleCheckbox(content, taskText, checked, occurrence) {
  const match = locateCheckbox(content, taskText, occurrence);
  const newChecked = checked === undefined ? !match.checked : checked;
  const lines = content.split('\n');
  lines[match.line - 1] = lines[match.line - 1].replace(/\[[ xX]\]/, `[${newChecked ? 'x' : ' '}]`);
  return lines.join('\n');
}

/**
 * The sections that contain the checkbox toggleCheckbox would change: the one it is in and
 * that one's parents, each exactly as readSection returns it. Empty for a checkbox above the
 * first heading.
 * @returns {string[]}
 * @throws like toggleCheckbox when the task is unknown or ambiguous.
 */
export function sectionTextsWithCheckbox(content, taskText, occurrence) {
  const { line } = locateCheckbox(content, taskText, occurrence);
  const lines = content.split('\n');
  return findHeadings(content)
    .filter(h => h.line < line && line <= h.bodyEndLine)
    .map(h => sectionText(lines, h, contentEndLine(lines, h)));
}

/**
 * The one checkbox `taskText` names, using the 1-based `occurrence` to choose between several.
 * @throws {Error} if there is no such task, if it is ambiguous and no occurrence was given,
 *   or if the occurrence is invalid.
 */
function locateCheckbox(content, taskText, occurrence) {
  const boxes = findCheckboxes(content);
  const matches = boxes.filter(b => b.text === taskText);
  if (matches.length === 0) {
    throw new Error(`Checkbox not found: ${taskText}`);
  }
  if (matches.length > 1 && occurrence === undefined) {
    throw ambiguityError('task', taskText, matches, m => `line ${m.line} (currently ${m.checked ? 'checked' : 'unchecked'})`);
  }
  return pickMatch(matches, occurrence);
}
