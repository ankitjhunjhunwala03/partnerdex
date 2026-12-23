/** A leading = + - or @ is a formula to a spreadsheet, and store names are anyone's text. */
function cell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** Saves rows, the header first, as a CSV file. */
export function downloadCsv(rows: string[][], name: string): void {
  const text = rows.map((row) => row.map(cell).join(',')).join('\r\n');
  // The mark tells Excel the file is UTF-8.
  const url = URL.createObjectURL(new Blob(['\uFEFF', text], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}
