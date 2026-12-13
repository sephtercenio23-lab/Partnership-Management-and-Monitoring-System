import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import {
  REPORT_HEADERS, moaReportRows, createMoaWorkbook, reportFileName
} from '../public/report-export.js';

const filteredRows=[
  {
    title:'Academic Partnership Agreement',name:'Demo Partner 150',dept:'PUMMA',
    category:'Local',signed:'2024-12-07',expiry:'2026-07-10',status:'Inactive'
  },
  {
    title:'International Exchange',name:'A much longer university partner name',dept:'PGS',
    category:'International',signed:'2024-12-08',expiry:null,status:'Active'
  }
];

assert.deepEqual(REPORT_HEADERS,[
  'MOA Title','Partner','Department','Category','Signed','Expires','Status'
]);
const rows=moaReportRows(filteredRows);
assert.equal(rows.length,2,'export must contain only the supplied filtered rows');
assert.equal(rows[0][4],'2024-12-07');
assert.equal(rows[1][5],'','blank expiration must stay blank');
assert.equal(moaReportRows([{signed:'07/12/2024'}])[0][4],'','locale strings must not become dates');
assert.equal(reportFileName('2026-12-13'),'MOA-Report-2026-12-13.xlsx');

const {buffer}=await createMoaWorkbook(ExcelJS,filteredRows);
assert.ok(buffer.length>1000,'workbook must be a real xlsx payload');
assert.equal(buffer.subarray(0,2).toString(),'PK','xlsx is a ZIP-based workbook');

const workbook=new ExcelJS.Workbook();
await workbook.xlsx.load(buffer);
const sheet=workbook.getWorksheet('MOA Report');
assert.ok(sheet);
assert.equal(sheet.rowCount,3,'header plus two filtered data rows');
const header=sheet.getRow(1);
assert.equal(header.getCell(1).font.bold,true,'header row must be bold');
assert.equal(header.getCell(7).value,'Status');
assert.ok(sheet.getColumn(2).width>=12,'columns must be auto-fitted');
assert.ok(sheet.getColumn(2).width>sheet.getColumn(4).width,'long partner names widen their column');
assert.equal(sheet.getRow(2).getCell(5).value,'2024-12-07');
assert.equal(sheet.getRow(3).getCell(6).value,'');
assert.equal(sheet.getRow(2).getCell(7).value,'Inactive');

console.log('Excel report workbook checks passed');
