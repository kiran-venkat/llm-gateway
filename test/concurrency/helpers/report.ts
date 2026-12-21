/**
 * Markdown tables for the concurrency suite's output. Written straight to
 * stdout (not console.log) so jest does not wrap every line.
 */
export function markdownTable(
  headers: string[],
  rows: Array<Array<string | number | bigint>>,
): string {
  const cells = rows.map((r) => r.map((c) => c.toString()));
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...cells.map((r) => r[i].length)),
  );
  const line = (r: string[]): string =>
    `| ${r.map((c, i) => c.padEnd(widths[i])).join(' | ')} |`;
  return [
    line(headers),
    `| ${widths.map((w) => '-'.repeat(w)).join(' | ')} |`,
    ...cells.map(line),
  ].join('\n');
}

export function printBlock(title: string, body: string): void {
  process.stdout.write(`\n### ${title}\n\n${body}\n\n`);
}
