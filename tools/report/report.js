// Report assembly (issue #39): find the report's parts and check them.
//
// Everything here works on plain strings, so it can be unit-tested without a
// browser. build.js turns the parts into HTML and prints the PDF.
//
// Layout of docs/report/:
//   00-title.md          title page (optional)
//   01-objective.md …    sections 1-7, in order, one file each
//   appendix-a-*.md …    appendices, after the sections, not counted in the page limit

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The sections the assignment requires, in its order (#39). */
export const REQUIRED_SECTIONS = [1, 2, 3, 4, 5, 6, 7];
/** Page limit for the sections; the title page and appendices are not counted. */
export const PAGE_LIMITS = { min: 6, max: 10 };

const SECTION_FILE = /^(\d{2})-[\w-]+\.md$/;
const APPENDIX_FILE = /^appendix-([a-z])-[\w-]+\.md$/;
// `_Figure 2.1: text_` or `_Table A.3: text_` on a line of its own.
const CAPTION = /^_(Figure|Table) ([0-9A-Z]+)\.(\d+): .*_$/;
const REFERENCE = /\b(Figure|Table)s? ([0-9A-Z]+\.\d+(?:(?:, | and | or |–)[0-9A-Z]+\.\d+)*)/g;

/**
 * The parts of the report found in `dir`, in print order.
 * @returns {{ title: Part | null, sections: Part[], appendices: Part[] }}
 *   where Part is { file, label, text }: label is the section number ("2")
 *   or appendix letter ("A") used in figure and table numbers.
 */
export function readParts(dir) {
  const files = readdirSync(dir).sort();
  const read = (file) => readFileSync(join(dir, file), 'utf8');
  let title = null;
  const sections = [];
  const appendices = [];
  for (const file of files) {
    const section = SECTION_FILE.exec(file);
    const appendix = APPENDIX_FILE.exec(file);
    if (section && Number(section[1]) === 0) title = { file, label: '0', text: read(file) };
    else if (section) sections.push({ file, label: String(Number(section[1])), text: read(file) });
    else if (appendix)
      appendices.push({ file, label: appendix[1].toUpperCase(), text: read(file) });
  }
  return { title, sections, appendices };
}

/** Lines of `text` outside fenced code blocks, with their 1-based numbers. */
function proseLines(text) {
  const out = [];
  let fence = false;
  text.split(/\r?\n/).forEach((line, i) => {
    if (/^```/.test(line)) fence = !fence;
    else if (!fence) out.push({ line, n: i + 1 });
  });
  return out;
}

/** Every caption in a part: { kind, label, number, id: "Figure 2.1", n }. */
export function captions(part) {
  const found = [];
  for (const { line, n } of proseLines(part.text)) {
    const m = CAPTION.exec(line);
    if (m)
      found.push({
        kind: m[1],
        label: m[2],
        number: Number(m[3]),
        id: `${m[1]} ${m[2]}.${m[3]}`,
        n,
      });
  }
  return found;
}

/** Every "Figure 2.1" / "Tables 2.1 and 2.2" mentioned in prose that is not a caption. */
export function references(parts) {
  const ids = new Set();
  for (const part of parts) {
    for (const { line } of proseLines(part.text)) {
      if (CAPTION.test(line)) continue;
      for (const m of line.matchAll(REFERENCE)) {
        for (const num of m[2].split(/, | and | or |–/)) ids.add(`${m[1]} ${num}`);
      }
    }
  }
  return ids;
}

/**
 * Tables and Mermaid diagrams that have no caption right after them. Other
 * code blocks (code excerpts, hex dumps) do not need one.
 */
export function uncaptioned(part) {
  const lines = part.text.split(/\r?\n/);
  const missing = [];
  const captionAfter = (end) => {
    let i = end + 1;
    while (i < lines.length && lines[i].trim() === '') i++;
    return i < lines.length && CAPTION.test(lines[i]);
  };
  for (let i = 0; i < lines.length; i++) {
    if (/^```mermaid/.test(lines[i])) {
      const start = i;
      do i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i]));
      if (!captionAfter(i)) missing.push({ what: 'diagram', n: start + 1 });
    } else if (/^```/.test(lines[i])) {
      do i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i]));
    } else if (/^\|/.test(lines[i])) {
      const start = i;
      while (i + 1 < lines.length && /^\|/.test(lines[i + 1])) i++;
      if (!captionAfter(i)) missing.push({ what: 'table', n: start + 1 });
    }
  }
  return missing;
}

/**
 * Everything worth fixing before the report is handed in, as readable lines.
 * None of it stops the build; `--strict` turns it into a failure.
 */
export function check({ title, sections, appendices }) {
  const problems = [];
  const all = [title, ...sections, ...appendices].filter(Boolean);

  const present = new Set(sections.map((s) => Number(s.label)));
  for (const n of REQUIRED_SECTIONS) {
    if (!present.has(n)) problems.push(`section ${n} is missing (no docs/report/0${n}-*.md)`);
  }

  for (const part of [...sections, ...appendices]) {
    const heading = part.text.split(/\r?\n/).find((l) => l.startsWith('# '));
    const expected = sections.includes(part) ? `# ${part.label}. ` : `# Appendix ${part.label}`;
    if (!heading?.startsWith(expected)) {
      problems.push(`${part.file}: the first heading should start with "${expected.trim()}"`);
    }
  }

  const mentioned = references(all);
  for (const part of [...sections, ...appendices]) {
    const next = { Figure: 1, Table: 1 };
    for (const c of captions(part)) {
      const where = `${part.file}:${c.n}`;
      if (c.label !== part.label) {
        // Numbered for another part: say so, and leave this part's count alone.
        problems.push(
          `${where}: ${c.id} is in part ${part.label}; number it ${c.kind} ${part.label}.x`,
        );
      } else {
        if (c.number !== next[c.kind]) {
          problems.push(
            `${where}: ${c.id} should be ${c.kind} ${part.label}.${next[c.kind]} (numbered in order)`,
          );
        }
        next[c.kind] = c.number + 1;
      }
      if (!mentioned.has(c.id)) problems.push(`${where}: ${c.id} is never referred to in the text`);
    }
    for (const m of uncaptioned(part)) {
      problems.push(
        `${part.file}:${m.n}: ${m.what} has no caption ("_Figure ${part.label}.x: …_" or "_Table ${part.label}.x: …_" after it)`,
      );
    }
  }

  for (const part of all) {
    part.text.split(/\r?\n/).forEach((line, i) => {
      // TODO, or a table cell holding only an italic issue number, like `_(#28)_`.
      if (/\bTODO\b|\|\s*_\(#\d+\)_\s*\|/.test(line)) {
        problems.push(`${part.file}:${i + 1}: placeholder left: ${line.trim().slice(0, 80)}`);
      }
    });
  }
  return problems;
}

/** Number of pages in a PDF produced by Chromium. */
export function countPdfPages(pdf) {
  return (pdf.toString('latin1').match(/\/Type\s*\/Page(?![a-zA-Z])/g) ?? []).length;
}
