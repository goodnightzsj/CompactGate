/** Shared UTF-8 BOM CSV serialization and download helpers for Studio exports. */

/** RFC 4180 field: quote only when the text carries a delimiter, quote or newline. */
export function csvField(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvDocument(
  header: readonly string[],
  rows: Array<Array<string | number | null | undefined>>
): string {
  return `﻿${[header, ...rows].map((row) => row.map(csvField).join(",")).join("\n")}\n`;
}

export function downloadCsv(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}
