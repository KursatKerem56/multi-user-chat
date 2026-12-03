# Report builder

Builds `docs/report.pdf` from the Markdown files in [`docs/report/`](../../docs/report/) (issue #39), and lists what still needs fixing before the report is handed in.

```sh
npm run report                          # build docs/report.pdf and list problems
npm run report -- --check               # only the checks: no browser, no PDF
npm run report -- --html report.html    # also save the joined HTML, to proofread in a browser
npm run report -- --strict              # exit 1 if anything is left to fix (use before submitting)
```

It needs Chrome or Edge installed. The usual install places on Windows, macOS and Linux are found automatically; otherwise pass `--browser <path>` or set `CHROME_PATH`. No browser is downloaded by `npm install`.

## Files in `docs/report/`

| File                | Contents                                                       |
| ------------------- | -------------------------------------------------------------- |
| `00-title.md`       | Title page (its own page)                                      |
| `01-*.md`–`07-*.md` | Sections 1–7, one file each, in the order the assignment gives |
| `appendix-a-*.md` … | Appendices A, B, …, each starting on a new page                |

Each section starts with `# <n>. Title`, each appendix with `# Appendix <X>: Title`.

## Figures and tables

Write the caption on its own line right after the table or diagram, in italics, numbered by section:

```md
_Figure 2.1: Test and demo topology._
_Table 2.3: Error codes._
```

Every caption must be referred to in the text ("as Figure 2.1 shows", "Tables 2.1 and 2.2"). Diagrams are written in Mermaid in a `mermaid` code block and drawn when the PDF is built; code excerpts and hex dumps need no caption.

## What is checked

| Check        | Problem reported                                                                             |
| ------------ | -------------------------------------------------------------------------------------------- |
| Sections     | One of sections 1–7 is missing, or a heading does not match its file number                  |
| Captions     | A table or Mermaid diagram without a caption; captions out of order or misnumbered           |
| References   | A figure or table that the text never mentions                                               |
| Placeholders | `TODO`, or a table cell holding only an italic issue number such as `_(#28)_`                |
| Length       | The sections fill fewer than 6 or more than 10 pages (title page and appendices not counted) |

The checks are in `report.js` and tested in [`tests/report.test.js`](../../tests/report.test.js).
