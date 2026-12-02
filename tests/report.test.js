// Issue #39: the checks run on the report before it is printed
// (tools/report/report.js). The PDF itself needs a browser and is not built here.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  captions,
  check,
  countPdfPages,
  readParts,
  references,
  uncaptioned,
} from '../tools/report/report.js';

const part = (label, text, file = `0${label}-x.md`) => ({ file, label, text });
const fence = '```';

/** A complete report of seven sections with nothing to fix. */
function goodReport() {
  const sections = [1, 2, 3, 4, 5, 6, 7].map((n) =>
    part(String(n), `# ${n}. Section ${n}\n\nText.\n`),
  );
  sections[1] = part(
    '2',
    [
      '# 2. Design',
      '',
      'Figure 2.1 shows the setup and Tables 2.1 and 2.2 the messages.',
      '',
      `${fence}mermaid`,
      'flowchart LR',
      '  A --> B',
      fence,
      '',
      '_Figure 2.1: Setup._',
      '',
      '| a | b |',
      '| - | - |',
      '| 1 | 2 |',
      '',
      '_Table 2.1: Requests._',
      '',
      '| c |',
      '| - |',
      '',
      '_Table 2.2: Events._',
    ].join('\n'),
  );
  return { title: null, sections, appendices: [] };
}

describe('readParts', () => {
  test('finds the title page, sections and appendices, in print order', () => {
    const dir = mkdtempSync(join(tmpdir(), 'report-test-'));
    try {
      for (const name of [
        '02-design.md',
        '00-title.md',
        'appendix-b-logs.md',
        '01-objective.md',
        'appendix-a-tests.md',
        'notes.txt',
        'draft.md',
      ]) {
        writeFileSync(join(dir, name), `# ${name}\n`);
      }
      const { title, sections, appendices } = readParts(dir);
      assert.equal(title.file, '00-title.md');
      assert.deepEqual(
        sections.map((s) => [s.file, s.label]),
        [
          ['01-objective.md', '1'],
          ['02-design.md', '2'],
        ],
      );
      assert.deepEqual(
        appendices.map((a) => [a.file, a.label]),
        [
          ['appendix-a-tests.md', 'A'],
          ['appendix-b-logs.md', 'B'],
        ],
      );
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

describe('captions and references', () => {
  test('captions are found outside code blocks only', () => {
    const p = part(
      '2',
      `_Figure 2.1: A._\n\n${fence}\n_Figure 2.9: inside code._\n${fence}\n_Table 2.1: B._`,
    );
    assert.deepEqual(
      captions(p).map((c) => [c.id, c.n]),
      [
        ['Figure 2.1', 1],
        ['Table 2.1', 6],
      ],
    );
  });

  test('references accept single, plural and listed forms, but not captions', () => {
    const ids = references([
      part(
        '2',
        'See Figure 2.1. Tables 2.1 and 2.2 list them; Figures 2.2, 2.3 or 2.4 too.\n\n_Figure 2.5: x._',
      ),
    ]);
    assert.deepEqual([...ids].sort(), [
      'Figure 2.1',
      'Figure 2.2',
      'Figure 2.3',
      'Figure 2.4',
      'Table 2.1',
      'Table 2.2',
    ]);
  });

  test('tables and Mermaid diagrams need a caption; other code blocks do not', () => {
    const p = part(
      '3',
      [
        '| a |', //            1: table without caption
        '| - |',
        '',
        'Text.',
        `${fence}mermaid`, //   5: diagram without caption
        'x',
        fence,
        '',
        `${fence}js`, //        9: code, needs none
        'code();',
        fence,
        '',
        '| b |', //            13: captioned
        '',
        '_Table 3.1: B._',
      ].join('\n'),
    );
    assert.deepEqual(uncaptioned(p), [
      { what: 'table', n: 1 },
      { what: 'diagram', n: 5 },
    ]);
  });
});

describe('check', () => {
  test('a complete report with every caption referred to has nothing to fix', () => {
    assert.deepEqual(check(goodReport()), []);
  });

  test('missing sections are listed', () => {
    const report = goodReport();
    report.sections = report.sections.filter((s) => !['5', '7'].includes(s.label));
    assert.deepEqual(check(report), [
      'section 5 is missing (no docs/report/05-*.md)',
      'section 7 is missing (no docs/report/07-*.md)',
    ]);
  });

  test('a heading that does not match its file is reported', () => {
    const report = goodReport();
    report.sections[2] = part('3', '# Implementation\n');
    assert.match(check(report).join('\n'), /03-x\.md: the first heading should start with "# 3\."/);
  });

  test('numbering: wrong part, out of order, never referred to, no caption', () => {
    const report = goodReport();
    report.sections[3] = part(
      '4',
      [
        '# 4. Tests',
        'Figure 4.2 and Table 2.7 are referred to.',
        '_Figure 4.2: skipped 4.1._',
        '_Table 2.7: wrong part._',
        '_Table 4.2: never referred to._',
        '| x |',
      ].join('\n'),
    );
    assert.deepEqual(check(report), [
      '04-x.md:3: Figure 4.2 should be Figure 4.1 (numbered in order)',
      '04-x.md:4: Table 2.7 is in part 4; number it Table 4.x',
      '04-x.md:5: Table 4.2 should be Table 4.1 (numbered in order)',
      '04-x.md:5: Table 4.2 is never referred to in the text',
      '04-x.md:6: table has no caption ("_Figure 4.x: …_" or "_Table 4.x: …_" after it)',
    ]);
  });

  test('appendices are numbered by letter and need an "Appendix" heading', () => {
    const report = goodReport();
    report.appendices = [
      part(
        'A',
        '# Appendix A: Test tables\n\nSee Table A.1.\n\n| x |\n\n_Table A.1: All tests._',
        'appendix-a-tests.md',
      ),
      part('B', '# Logs\n', 'appendix-b-logs.md'),
    ];
    assert.deepEqual(check(report), [
      'appendix-b-logs.md: the first heading should start with "# Appendix B"',
    ]);
  });

  test('TODO and italic issue-number cells are placeholders; plain issue references are not', () => {
    const report = goodReport();
    report.title = part('0', '# Report\n\nTODO: names\n', '00-title.md');
    report.sections[0] = part(
      '1',
      '# 1. Objective\n\nTable 1.1:\n\n| A | _(#28)_ | x |\n| Existing username (#24) | ok |\n\n_Table 1.1: T._',
    );
    assert.deepEqual(check(report), [
      '00-title.md:3: placeholder left: TODO: names',
      '01-x.md:5: placeholder left: | A | _(#28)_ | x |',
    ]);
  });
});

test('countPdfPages counts page objects, not the page tree', () => {
  const pdf = Buffer.from(
    '<< /Type /Pages /Count 3 >> << /Type /Page >> << /Type/Page /Parent 2 0 R >> << /Type /Page>>',
    'latin1',
  );
  assert.equal(countPdfPages(pdf), 3);
});
