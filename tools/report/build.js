#!/usr/bin/env node
// Build the project report (issue #39): join docs/report/*.md in order, draw
// the Mermaid diagrams, print docs/report.pdf with page numbers, and list
// what still needs fixing (missing sections, captions, references, page count).
//
// The PDF is printed by a Chrome or Edge that is already installed, driven
// through puppeteer-core, so `npm install` downloads no browser.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { marked } from 'marked';
import puppeteer from 'puppeteer-core';
import { check, countPdfPages, PAGE_LIMITS, readParts } from './report.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const REPORT_DIR = join(ROOT, 'docs/report');
const MERMAID = join(ROOT, 'node_modules/mermaid/dist/mermaid.min.js');

const usage = `Usage: npm run report -- [--out <file>] [--html <file>] [--browser <path>] [--strict]

  --out <file>      PDF to write (default docs/report.pdf)
  --html <file>     also write the joined HTML, for proofreading in a browser
  --browser <path>  Chrome or Edge to print with (default: CHROME_PATH, then the usual install places)
  --check           only run the checks; no browser, no PDF
  --strict          exit 1 if any check fails (use before submitting)
  --help            show this help

Parts are read from docs/report/: 00-title.md, then 01-*.md to 07-*.md, then
appendix-a-*.md, appendix-b-*.md, … The page limit (${PAGE_LIMITS.min}–${PAGE_LIMITS.max}) counts the
sections only, not the title page or the appendices.
Exit status: 0 built (warnings are printed), 1 a check failed with --strict or
the build failed, 2 bad options.`;

const BROWSERS = {
  win32: ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe'].flatMap(
    (p) =>
      [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
        .filter(Boolean)
        .map((base) => join(base, p)),
  ),
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ],
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/microsoft-edge',
  ],
};

function findBrowser(given) {
  if (given) return given;
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  return (BROWSERS[process.platform] ?? []).find((p) => existsSync(p)) ?? null;
}

const STYLE = `
  @page { size: A4; margin: 18mm 18mm 16mm; }
  html { font: 10pt/1.35 Calibri, Carlito, "Segoe UI", Arial, sans-serif; color: #111; }
  body { margin: 0; }
  h1 { font-size: 16pt; margin: 18pt 0 6pt; break-after: avoid; }
  h2 { font-size: 13pt; margin: 12pt 0 4pt; break-after: avoid; }
  h3 { font-size: 11pt; margin: 10pt 0 3pt; break-after: avoid; }
  p { margin: 0 0 6pt; }
  ul, ol { margin: 0 0 6pt; padding-left: 18pt; }
  code { font: 9pt Consolas, "DejaVu Sans Mono", monospace; }
  pre { font-size: 8.5pt; background: #f5f5f5; padding: 6pt 8pt; overflow-wrap: anywhere;
        white-space: pre-wrap; break-inside: avoid; margin: 0 0 6pt; }
  pre.mermaid { background: none; text-align: center; padding: 0; overflow-wrap: normal; }
  /* Mermaid sets an inline max-width; cap the height too, keeping the aspect ratio. */
  pre.mermaid svg { max-width: 100% !important; max-height: 55mm !important; width: auto !important; height: auto; }
  table { border-collapse: collapse; width: 100%; margin: 4pt 0 8pt; font-size: 9pt; }
  tr { break-inside: avoid; }
  th, td { border: 0.5pt solid #999; padding: 2pt 4pt; text-align: left; vertical-align: top; }
  th { background: #eee; }
  td code, th code { font-size: 8.5pt; }
  p.caption { text-align: center; font-size: 9pt; margin: 2pt 0 10pt; break-before: avoid; }
  .title-page { break-after: page; }
  .title-page h1 { font-size: 22pt; margin-top: 60mm; }
  .appendices h1 { break-before: page; }
  .appendices img { max-height: 150mm; }
  img { display: block; max-width: 100%; max-height: 62mm; margin: 0 auto; }
`;

/** Markdown of one part to HTML, with captions and Mermaid blocks marked up. */
function partHtml(markdown) {
  return marked
    .parse(markdown, { gfm: true })
    .replace(
      /<pre><code class="language-mermaid">([\s\S]*?)<\/code><\/pre>/g,
      '<pre class="mermaid">$1</pre>',
    )
    .replace(
      /<p><em>((?:Figure|Table) [0-9A-Z]+\.\d+:[\s\S]*?)<\/em><\/p>/g,
      '<p class="caption"><em>$1</em></p>',
    );
}

function documentHtml({ title, sections, appendices }, { withAppendices }) {
  const body = [
    title ? `<section class="title-page">${partHtml(title.text)}</section>` : '',
    ...sections.map((s) => `<section>${partHtml(s.text)}</section>`),
    withAppendices && appendices.length
      ? `<div class="appendices">${appendices.map((a) => `<section>${partHtml(a.text)}</section>`).join('')}</div>`
      : '',
  ].join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<base href="${pathToFileURL(REPORT_DIR)}/"><title>Project report</title>
<style>${STYLE}</style></head><body>${body}</body></html>`;
}

const FOOTER = `<div style="width:100%;font:8pt Arial,sans-serif;color:#666;text-align:center">
  <span class="pageNumber"></span> / <span class="totalPages"></span></div>`;

/** Print `html` to a PDF buffer, after drawing every Mermaid diagram. */
async function printPdf(browser, html, workDir) {
  const file = join(workDir, `report-${Date.now()}.html`);
  writeFileSync(file, html);
  const page = await browser.newPage();
  try {
    await page.goto(pathToFileURL(file).href, { waitUntil: 'load' });
    if (html.includes('class="mermaid"')) {
      await page.addScriptTag({ path: MERMAID });
      // A string, so the browser-side names (mermaid, document) stay out of the linted code.
      await page.evaluate(`(async () => {
        mermaid.initialize({ startOnLoad: false, theme: 'neutral', securityLevel: 'strict',
                             flowchart: { htmlLabels: true, wrappingWidth: 400 }, fontFamily: 'Arial, sans-serif' });
        await mermaid.run({ querySelector: 'pre.mermaid' });
      })()`);
    }
    await page.evaluate('document.fonts.ready');
    return Buffer.from(
      await page.pdf({
        format: 'A4',
        printBackground: true,
        preferCSSPageSize: true,
        displayHeaderFooter: true,
        headerTemplate: '<div></div>',
        footerTemplate: FOOTER,
      }),
    );
  } finally {
    await page.close();
  }
}

function fail(message) {
  console.error(`${message}\n\n${usage}`);
  process.exit(2);
}

let values;
try {
  ({ values } = parseArgs({
    options: {
      out: { type: 'string', default: join(ROOT, 'docs/report.pdf') },
      html: { type: 'string' },
      browser: { type: 'string' },
      check: { type: 'boolean', default: false },
      strict: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  }));
} catch (err) {
  fail(err.message);
}
if (values.help) {
  console.log(usage);
  process.exit(0);
}

const parts = readParts(REPORT_DIR);
const problems = check(parts);
const found = [
  parts.title && 'title page',
  `${parts.sections.length} sections`,
  `${parts.appendices.length} appendices`,
];
console.log(`report parts: ${found.filter(Boolean).join(', ')}`);

if (!values.check) {
  const browserPath = findBrowser(values.browser);
  if (!browserPath) {
    console.error('No Chrome or Edge found. Pass --browser <path> or set CHROME_PATH.');
    process.exit(1);
  }
  const workDir = mkdtempSync(join(tmpdir(), 'report-'));
  const browser = await puppeteer.launch({ executablePath: browserPath, headless: true });
  try {
    // The page limit leaves out the appendices, so count the pages without them first.
    const mainHtml = documentHtml(parts, { withAppendices: false });
    const mainPdf = await printPdf(browser, mainHtml, workDir);
    // The title page always ends with a page break, so it is exactly one page.
    const mainPages = countPdfPages(mainPdf) - (parts.title ? 1 : 0);
    let pdf = mainPdf;
    let html = mainHtml;
    if (parts.appendices.length) {
      html = documentHtml(parts, { withAppendices: true });
      pdf = await printPdf(browser, html, workDir);
    }
    writeFileSync(values.out, pdf);
    if (values.html) writeFileSync(values.html, html);
    const total = countPdfPages(pdf);
    console.log(
      `wrote ${relative(process.cwd(), values.out)}: ${total} pages, ` +
        `${mainPages} of them sections (title page and appendices not counted)`,
    );
    if (mainPages < PAGE_LIMITS.min || mainPages > PAGE_LIMITS.max) {
      problems.push(
        `the sections fill ${mainPages} pages; the report must have ${PAGE_LIMITS.min}–${PAGE_LIMITS.max}`,
      );
    }
  } finally {
    await browser.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (problems.length) {
  console.log(`\n${problems.length} thing(s) to fix before submitting:`);
  for (const p of problems) console.log(`  - ${p}`);
} else {
  console.log('\nno problems found');
}
process.exit(values.strict && problems.length ? 1 : 0);
