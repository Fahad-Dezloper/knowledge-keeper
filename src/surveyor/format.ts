/** The printed survey table. It names no person: ownership is shown as the main author's share. */
import type { SurveyResult } from "./survey.ts";

const percent = (share: number | undefined): string => (share === undefined ? "-" : `${String(Math.round(share * 100))}%`);

export function formatTable(result: SurveyResult, top: number): string {
  const { coverage, sonar, ownership } = result.sources;
  const coverageLine = coverage.available
    ? `the target's own tests${coverage.unmatchedFiles.length > 0 ? `, not matched for ${coverage.unmatchedFiles.join(", ")}` : ""}`
    : `unavailable: ${coverage.reason}`;
  const lines = [
    `Commit ${result.commit}`,
    `Ownership: git blame, ${String(ownership.people)} people after merging names, ${String(ownership.botLinesLeftOut)} bot lines left out`,
    `Coverage: ${coverageLine}`,
    `SonarQube: ${sonar.available ? "available" : `unavailable: ${sonar.reason}`}`,
    "Score = main author's share x complexity x (1 - coverage) x (1 + open issues), each factor only if measured",
    "",
  ];
  const rows = result.items.slice(0, top).map((item, index) => {
    const where = result.locations[item.id];
    const s = item.signals;
    return [
      String(index + 1),
      item.id,
      `${item.file}:${String(where?.startLine ?? "?")}-${String(where?.endLine ?? "?")}`,
      percent(s.ownershipShare),
      String(s.complexity ?? "-"),
      percent(s.lineCoverage),
      String(s.openIssues ?? "-"),
      item.score.toFixed(2),
    ];
  });
  const header = ["#", "item", "where", "main author", "complexity", "coverage", "issues", "score"];
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column]?.length ?? 0)));
  const format = (row: readonly string[]): string => row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join("  ").trimEnd();
  return [...lines, format(header), ...rows.map(format)].join("\n");
}
