// Static SVG charts. Values also appear in the tables of results.md.
const INK = "#191919", MUTED = "#666666", GRID = "#e6e6e6", SURFACE = "#ffffff";
/** Validated categorical order. A detector keeps its colour in every chart. */
export const SERIES = { flagged: ["Model: flagged", "#257de0"], suspected: ["Model: flagged or suspected", "#f47230"],
  b1: ["B1: fail, then pass", "#00b894"], b2: ["B2: any contradiction", "#f2a600"] } as const;
const RAMP = ["#ffffff", "#cce3fd", "#9dc8f7", "#6aabf1", "#338ced", "#2370cd", "#1757ac"];
const FONT = `font-family="system-ui, -apple-system, 'Segoe UI', sans-serif"`;

const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const text = (x: number, y: number, value: string, options = "") => `<text x="${x}" y="${y}" ${options}>${escape(value)}</text>`;

function frame(width: number, height: number, title: string, subtitle: string, body: string[]) {
  return [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escape(title)}" ${FONT}>`,
    `<rect width="${width}" height="${height}" fill="${SURFACE}"/>`,
    text(24, 32, title, `font-size="17" font-weight="600" fill="${INK}"`),
    text(24, 53, subtitle, `font-size="13" fill="${MUTED}"`),
    ...body, "</svg>", ""].join("\n");
}

export interface Row { series: keyof typeof SERIES; estimate: number; lower: number | null; upper: number | null }

/** Dots with 95% intervals, one group per condition. Every row is named, so colour is never the only cue. */
export function intervalChart(title: string, subtitle: string, groups: { name: string; rows: Row[] }[], max: number, ticks: number[], digits: number) {
  const left = 236, right = 740, top = 78, rowHeight = 22, head = 26, gap = 14, body: string[] = [];
  const x = (value: number) => left + (right - left) * value / max;
  const bottom = top + groups.reduce((sum, group) => sum + head + group.rows.length * rowHeight + gap, 0);
  for (const tick of ticks) {
    body.push(`<line x1="${x(tick)}" x2="${x(tick)}" y1="${top}" y2="${bottom}" stroke="${GRID}"/>`);
    body.push(text(x(tick), bottom + 18, `${+(tick * 100).toFixed(1)}%`, `font-size="12" fill="${MUTED}" text-anchor="middle"`));
  }
  let y = top;
  for (const group of groups) {
    body.push(text(24, y + 16, group.name, `font-size="13" font-weight="600" fill="${INK}"`));
    y += head;
    for (const row of group.rows) {
      const [name, colour] = SERIES[row.series], middle = y + rowHeight / 2;
      body.push(text(36, middle + 4, name, `font-size="13" fill="${INK}"`), "<g>");
      const range = row.lower === null ? "no interval" : `95% ${(row.lower * 100).toFixed(digits)}–${(row.upper! * 100).toFixed(digits)}%`;
      body.push(`<title>${escape(`${group.name}, ${name}: ${(row.estimate * 100).toFixed(digits)}% (${range})`)}</title>`);
      if (row.lower !== null) body.push(`<line x1="${x(row.lower)}" x2="${x(row.upper!)}" y1="${middle}" y2="${middle}" stroke="${colour}" stroke-width="2" stroke-linecap="round"/>`);
      body.push(`<circle cx="${x(row.estimate)}" cy="${middle}" r="5" fill="${colour}" stroke="${SURFACE}" stroke-width="2"/>`, "</g>");
      body.push(text(right + 16, middle + 4, `${(row.estimate * 100).toFixed(digits)}%`, `font-size="13" fill="${INK}" style="font-variant-numeric: tabular-nums"`));
      y += rowHeight;
    }
    y += gap;
  }
  return frame(820, bottom + 36, title, subtitle, body);
}

export function confusionChart(title: string, subtitle: string, panels: { name: string; matrix: Record<string, Record<string, number>> }[]) {
  const cell = 62, height = 40, label = 62, panelWidth = label + 4 * cell + 34, body: string[] = [];
  const columns = 2, panelHeight = 44 + 3 * height + 30;
  for (const [i, { name, matrix }] of panels.entries()) {
    const x0 = 24 + (i % columns) * panelWidth, y0 = 76 + Math.floor(i / columns) * panelHeight;
    body.push(text(x0, y0 + 14, name, `font-size="13" font-weight="600" fill="${INK}"`));
    for (const [c, predicted] of ["stable", "broken", "flaky", "unknown"].entries()) {
      body.push(text(x0 + label + c * cell + cell / 2, y0 + 36, predicted, `font-size="12" fill="${MUTED}" text-anchor="middle"`));
      for (const [r, truth] of ["stable", "broken", "flaky"].entries()) {
        const total = Object.values(matrix[truth]!).reduce((a, b) => a + b, 0), value = matrix[truth]![predicted]!, share = value / total;
        const x = x0 + label + c * cell, y = y0 + 44 + r * height;
        const step = share === 0 ? 0 : Math.min(RAMP.length - 1, 1 + Math.floor(share * (RAMP.length - 1) * 0.999));
        if (c === 0) body.push(text(x0 + label - 8, y + height / 2 + 4, truth, `font-size="12" fill="${MUTED}" text-anchor="end"`));
        body.push(`<g><title>${escape(`${name}: truly ${truth}, labelled ${predicted}: ${value} of ${total}`)}</title>` +
          `<rect x="${x + 1}" y="${y + 1}" width="${cell - 2}" height="${height - 2}" rx="4" fill="${step ? RAMP[step] : "#f6f6f6"}"/>` +
          text(x + cell / 2, y + height / 2 + 5, String(value), `font-size="14" fill="${step >= 5 ? "#ffffff" : step ? INK : MUTED}" text-anchor="middle"`) + "</g>");
      }
    }
  }
  return frame(24 + columns * panelWidth, 76 + Math.ceil(panels.length / columns) * panelHeight, title, subtitle, body);
}
