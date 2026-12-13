/* ============================================================================
   MOA report workbook builder.

   This module deliberately has no DOM dependencies: the browser passes the
   vendored ExcelJS global to it, and the Node tests pass the npm package. Dates
   stay ISO yyyy-mm-dd strings so Excel cannot reinterpret a locale-formatted
   value or shift a day because of the reader's time zone.
   ============================================================================ */
export const REPORT_HEADERS = [
  'MOA Title',
  'Partner',
  'Department',
  'Category',
  'Signed',
  'Expires',
  'Status'
];

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const text = value => String(value ?? '').trim();
const isoDate = value => {
  const v = text(value);
  return ISO_DATE.test(v) ? v : '';
};

export function moaReportRows(records) {
  return (records || []).map(r => [
    text(r.title) || '—',
    text(r.name),
    text(r.dept),
    text(r.category),
    isoDate(r.signed),
    isoDate(r.expiry),
    text(r.status)
  ]);
}

export function autoFitColumns(worksheet, headers, rows) {
  headers.forEach((header, index) => {
    const longest = rows.reduce(
      (max, row) => Math.max(max, String(row[index] ?? '').length),
      String(header).length
    );
    worksheet.getColumn(index + 1).width = Math.min(Math.max(longest + 2, 12), 60);
  });
}

export async function createMoaWorkbook(ExcelJS, records) {
  if (!ExcelJS?.Workbook) throw Error('Excel export library is unavailable. Reload and try again.');
  const rows = moaReportRows(records);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Panpacific University Partnership Portal';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet('MOA Report', {
    views: [{state: 'frozen', ySplit: 1}]
  });
  sheet.columns = REPORT_HEADERS.map((header, index) => ({
    header,
    key: `column${index}`,
    width: 14
  }));
  rows.forEach(row => sheet.addRow(row));

  const header = sheet.getRow(1);
  header.font = {bold: true};
  header.alignment = {vertical: 'middle'};
  header.eachCell(cell => {
    cell.fill = {type: 'pattern', pattern: 'solid', fgColor: {argb: 'FFE8F1E3'}};
    cell.border = {bottom: {style: 'thin', color: {argb: 'FFD1DDD0'}}};
  });
  autoFitColumns(sheet, REPORT_HEADERS, rows);

  return {buffer: await workbook.xlsx.writeBuffer(), rows, headers: REPORT_HEADERS};
}

export function reportFileName(isoToday) {
  return `MOA-Report-${isoToday}.xlsx`;
}
