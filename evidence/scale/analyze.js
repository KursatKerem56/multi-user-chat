// Issue #27: turn results.csv (one row per run) into summary.csv, tables.md and
// SVG graphs. Run from anywhere: node evidence/scale/analyze.js [folder]
// (default: this script's folder, which holds the committed results).
// Uses only Node's standard library.

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The folder with results.csv: the first argument, or this script's folder.
const folder = process.argv[2] ?? fileURLToPath(new URL('.', import.meta.url));
const here = (name) => path.join(folder, name);

const [header, ...lines] = readFileSync(here('results.csv'), 'utf8').trim().split(/\r?\n/);
const columns = header.split(',');
const rows = lines.map((line) => {
  const values = line.split(',');
  return Object.fromEntries(
    columns.map((c, i) => [
      c,
      c === 'timestamp' || values[i] === '' ? values[i] : Number(values[i]),
    ]),
  );
});

/** A run in which nothing was lost, damaged, refused or disconnected. */
const isClean = (r) =>
  ['lost', 'corrupted', 'duplicated', 'out_of_order', 'error_replies', 'disconnects'].every(
    (c) => r[c] === 0,
  );

/**
 * Mean, sample standard deviation, min and max of one measure over the CLEAN
 * runs. A run with problems is left out: its latency and throughput cover only
 * the messages that arrived, and after losses the generator waits for its
 * --timeout, which is included in the CPU averages and makes them far too low.
 * The loss and disconnect totals still count every run.
 */
function stats(allRuns, column) {
  const values = allRuns
    .filter(isClean)
    .map((r) => r[column])
    .filter((v) => typeof v === 'number');
  if (values.length === 0) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const sd =
    values.length > 1
      ? Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / (values.length - 1))
      : 0;
  return { mean, sd, min: Math.min(...values), max: Math.max(...values) };
}

const groups = new Map();
for (const row of rows) {
  const key = `${row.msg_size_bytes}/${row.rate_per_client}/${row.clients}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(row);
}
const configs = [...groups.values()]
  .map((runs) => ({
    size: runs[0].msg_size_bytes,
    rate: runs[0].rate_per_client,
    clients: runs[0].clients,
    runs,
  }))
  .sort((a, b) => a.size - b.size || a.rate - b.rate || a.clients - b.clients);

const MEASURES = [
  'latency_avg_ms',
  'latency_p95_ms',
  'latency_max_ms',
  'throughput_msg_s',
  'throughput_bytes_s',
  'generator_cpu_percent',
  'server_cpu_percent',
  'server_rss_max_mb',
];
const TOTALS = [
  'expected',
  'lost',
  'corrupted',
  'duplicated',
  'out_of_order',
  'error_replies',
  'disconnects',
];
const total = (runs, column) => runs.reduce((sum, r) => sum + r[column], 0);

// summary.csv: every statistic of every configuration.
const summary = [
  [
    'msg_size_bytes',
    'rate_per_client',
    'clients',
    'runs',
    'clean_runs',
    ...MEASURES.flatMap((m) => ['mean', 'sd', 'min', 'max'].map((s) => `${m}_${s}`)),
    ...TOTALS.map((t) => `${t}_total`),
  ].join(','),
];
for (const c of configs) {
  const measured = MEASURES.flatMap((m) => {
    const s = stats(c.runs, m);
    return s ? [s.mean, s.sd, s.min, s.max].map((v) => v.toFixed(3)) : ['', '', '', ''];
  });
  summary.push(
    [
      c.size,
      c.rate,
      c.clients,
      c.runs.length,
      c.runs.filter(isClean).length,
      ...measured,
      ...TOTALS.map((t) => total(c.runs, t)),
    ].join(','),
  );
}
writeFileSync(here('summary.csv'), `${summary.join('\n')}\n`);

// tables.md
const number = (v, digits) =>
  v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const spread = (runs, column, digits = 1) => {
  const s = stats(runs, column);
  if (!s) return '–';
  // One value has no spread, so no "± 0" that would suggest identical repeats.
  if (runs.filter(isClean).length < 2) return `${number(s.mean, digits)} (1 run)`;
  return `${number(s.mean, digits)} ± ${number(s.sd, digits)}`;
};
const rateName = (rate) => (rate === 0 ? 'no delay' : `${rate} msg/s per client`);
let tables =
  '# Load and scale results\n\nValues are mean ± sample standard deviation over the clean runs of each configuration. A run is clean if nothing was lost, damaged, refused or disconnected. Lost, errors and disconnects count all runs. Every run, including those with problems, is in results.csv.\n';
for (const loadKey of [...new Set(configs.map((c) => `${c.size}/${c.rate}`))]) {
  const [size, rate] = loadKey.split('/').map(Number);
  tables += `\n## ${size} B messages, ${rateName(rate)}\n\n`;
  tables +=
    '| Clients | Clean / total runs | Latency avg (ms) | Latency p95 (ms) | Deliveries/s | Lost / expected | Errors | Disconnects | Server CPU (%) | Generator CPU (%) | Server memory (MB) |\n' +
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n';
  for (const c of configs.filter((x) => x.size === size && x.rate === rate)) {
    tables += `| ${[
      c.clients,
      `${c.runs.filter(isClean).length} / ${c.runs.length}`,
      spread(c.runs, 'latency_avg_ms'),
      spread(c.runs, 'latency_p95_ms'),
      spread(c.runs, 'throughput_msg_s', 0),
      `${number(total(c.runs, 'lost'), 0)} / ${number(total(c.runs, 'expected'), 0)}`,
      total(c.runs, 'error_replies'),
      total(c.runs, 'disconnects'),
      spread(c.runs, 'server_cpu_percent'),
      spread(c.runs, 'generator_cpu_percent'),
      spread(c.runs, 'server_rss_max_mb'),
    ].join(' | ')} |\n`;
  }
}
writeFileSync(here('tables.md'), tables);

// Graphs: one line per series, points are means, bars show the min-max range.
const COLORS = ['#257de0', '#f47230', '#00b894'];

function niceStep(range) {
  const raw = range / 5;
  const power = 10 ** Math.floor(Math.log10(raw));
  return power * [1, 2, 5, 10].find((m) => m * power >= raw);
}

function chart(file, { title, yLabel, series }) {
  const present = series.filter((s) => s.points.length > 0);
  if (present.length === 0) return;
  const W = 760;
  const H = 460;
  const box = { left: 90, right: 730, top: 90, bottom: 390 };
  const xs = [...new Set(present.flatMap((s) => s.points.map((p) => p.x)))].sort((a, b) => a - b);
  const lows = present.flatMap((s) => s.points.map((p) => p.min));
  const highs = present.flatMap((s) => s.points.map((p) => p.max));
  // A log scale when the values differ too much to be read on a linear one.
  const log = Math.min(...lows) > 0 && Math.max(...highs) / Math.min(...lows) > 50;
  let yMin = 0;
  let yMax;
  const ticks = [];
  if (log) {
    yMin = 10 ** Math.floor(Math.log10(Math.min(...lows)));
    yMax = 10 ** Math.ceil(Math.log10(Math.max(...highs)));
    for (let t = yMin; t <= yMax * 1.001; t *= 10) ticks.push(t);
  } else {
    const step = niceStep(Math.max(...highs) || 1);
    yMax = step * Math.ceil((Math.max(...highs) || 1) / step);
    for (let t = 0; t <= yMax + step / 2; t += step) ticks.push(t);
  }
  const xMax = Math.max(...xs);
  const px = (x) => box.left + (x / (xMax * 1.04)) * (box.right - box.left);
  const py = (y) => {
    const f = log
      ? (Math.log10(y) - Math.log10(yMin)) / (Math.log10(yMax) - Math.log10(yMin))
      : (y - yMin) / (yMax - yMin);
    return box.bottom - f * (box.bottom - box.top);
  };
  const text = (x, y, content, extra = '') =>
    `<text x="${x}" y="${y}" fill="#666666" font-size="13" ${extra}>${content}</text>`;

  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="system-ui, sans-serif">`,
    `<rect width="${W}" height="${H}" fill="#ffffff"/>`,
    `<text x="20" y="28" fill="#191919" font-size="17" font-weight="600">${title}</text>`,
    text(
      20,
      48,
      `Mean of the clean runs; vertical bars show min to max${log ? '. Logarithmic y axis' : ''}`,
    ),
  ];
  if (present.length > 1) {
    present.forEach((s, i) => {
      const x = 20 + i * 200;
      out.push(
        `<line x1="${x}" y1="68" x2="${x + 22}" y2="68" stroke="${COLORS[i]}" stroke-width="2"/>`,
        `<circle cx="${x + 11}" cy="68" r="4" fill="${COLORS[i]}"/>`,
        text(x + 30, 72, s.name),
      );
    });
  }
  for (const t of ticks) {
    out.push(
      `<line x1="${box.left}" x2="${box.right}" y1="${py(t)}" y2="${py(t)}" stroke="#e5e5e5"/>`,
      text(
        box.left - 8,
        py(t) + 4,
        Number(t.toPrecision(6)).toLocaleString(
          'en-US',
          t >= 10_000 ? { notation: 'compact' } : {},
        ),
        'text-anchor="end"',
      ),
    );
  }
  for (const x of xs) out.push(text(px(x), box.bottom + 20, x, 'text-anchor="middle"'));
  out.push(
    `<line x1="${box.left}" x2="${box.right}" y1="${box.bottom}" y2="${box.bottom}" stroke="#999999"/>`,
    text((box.left + box.right) / 2, H - 22, 'Clients in one room', 'text-anchor="middle"'),
    text(
      0,
      0,
      yLabel,
      `text-anchor="middle" transform="translate(20 ${(box.top + box.bottom) / 2}) rotate(-90)"`,
    ),
  );
  present.forEach((s, i) => {
    const color = COLORS[i];
    out.push(
      `<polyline fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" points="${s.points.map((p) => `${px(p.x)},${py(p.y)}`).join(' ')}"/>`,
    );
    for (const p of s.points) {
      out.push(
        `<path d="M${px(p.x)} ${py(p.min)}V${py(p.max)}M${px(p.x) - 4} ${py(p.min)}h8M${px(p.x) - 4} ${py(p.max)}h8" stroke="${color}" stroke-width="1" fill="none"/>`,
        `<circle cx="${px(p.x)}" cy="${py(p.y)}" r="4" fill="${color}" stroke="#ffffff" stroke-width="1"><title>${s.name}, ${p.x} clients: ${p.y.toFixed(2)}</title></circle>`,
      );
    }
  });
  out.push('</svg>');
  writeFileSync(here(file), `${out.join('\n')}\n`);
}

/** The points of one load (size and rate) for one measure, by client count. */
const line = (name, size, rate, column) => ({
  name,
  points: configs
    .filter((c) => c.size === size && c.rate === rate)
    .map((c) => ({ x: c.clients, s: stats(c.runs, column) }))
    .filter((p) => p.s)
    .map(({ x, s }) => ({ x, y: s.mean, min: s.min, max: s.max })),
});

const byRate = (column) => [2, 10].map((r) => line(`${r} msg/s per client`, 100, r, column));
const bySize = (column) => [100, 1024, 8192].map((s) => line(`${s} B`, s, 2, column));

chart('latency-by-rate.svg', {
  title: 'p95 latency vs. clients, by send rate (100 B)',
  yLabel: 'p95 latency (ms)',
  series: byRate('latency_p95_ms'),
});
chart('latency-by-size.svg', {
  title: 'p95 latency vs. clients, by message size (2 msg/s per client)',
  yLabel: 'p95 latency (ms)',
  series: bySize('latency_p95_ms'),
});
chart('latency-no-delay.svg', {
  title: 'Latency vs. clients, no send delay (100 B)',
  yLabel: 'Latency (ms)',
  series: [line('Average', 100, 0, 'latency_avg_ms'), line('p95', 100, 0, 'latency_p95_ms')],
});
chart('throughput-by-rate.svg', {
  title: 'Throughput vs. clients, by send rate (100 B)',
  yLabel: 'Deliveries per second',
  series: byRate('throughput_msg_s'),
});
chart('throughput-by-size.svg', {
  title: 'Data throughput vs. clients, by message size (2 msg/s per client)',
  yLabel: 'Frame bytes delivered per second',
  series: bySize('throughput_bytes_s'),
});
chart('throughput-no-delay.svg', {
  title: 'Throughput vs. clients, no send delay (100 B)',
  yLabel: 'Deliveries per second',
  series: [line('No delay', 100, 0, 'throughput_msg_s')],
});
chart('cpu-no-delay.svg', {
  title: 'CPU use vs. clients, no send delay (100 B)',
  yLabel: 'CPU (% of one core)',
  series: [
    line('Server', 100, 0, 'server_cpu_percent'),
    line('Load generator', 100, 0, 'generator_cpu_percent'),
  ],
});
chart('cpu-by-size.svg', {
  title: 'Server CPU vs. clients, by message size (2 msg/s per client)',
  yLabel: 'Server CPU (% of one core)',
  series: bySize('server_cpu_percent'),
});
chart('memory-by-size.svg', {
  title: 'Server memory vs. clients, by message size (2 msg/s per client)',
  yLabel: 'Largest resident memory (MB)',
  series: bySize('server_rss_max_mb'),
});

const counts = new Set(configs.map((c) => c.runs.length));
if (counts.size > 1) {
  console.warn('warning: configurations have different numbers of runs (did a run fail?)');
}
console.log(
  `${rows.length} runs, ${configs.length} configurations: summary.csv, tables.md and graphs written`,
);
