import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request, Response } from 'express';
import { stringify } from 'csv-stringify';
import { ZipFile } from 'yazl';

type Cell = string | number | null | undefined;
export interface Table {
  /** File name without the extension. */
  name: string;
  columns: string[];
  rows: AsyncIterable<Cell[]>;
}

/** Stops spreadsheet apps from running a typed value like "=HYPERLINK(...)" as a formula when they open a CSV. */
const safeCsv = (v: Cell) => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : (v ?? ''));

const xml = (s: string) =>
  s
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const xlsxCell = (v: Cell, style = '') =>
  v == null || v === '' ? '<c/>' : typeof v === 'number' ? `<c><v>${v}</v></c>` : `<c t="inlineStr"${style}><is><t xml:space="preserve">${xml(v)}</t></is></c>`;

/** One worksheet with a bold, frozen header row. Typed text is stored as text, so it can never run as a formula. */
async function* sheetXml(t: Table) {
  yield '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
    `<cols><col min="1" max="${t.columns.length}" width="18" customWidth="1"/></cols><sheetData>` +
    `<row>${t.columns.map((c) => xlsxCell(c, ' s="1"')).join('')}</row>`;
  for await (const row of t.rows) yield `<row>${row.map((v) => xlsxCell(v)).join('')}</row>`;
  yield '</sheetData></worksheet>';
}

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const SHEET = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
const XLSX_PARTS: Record<string, string> = {
  '[Content_Types].xml': `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${SHEET}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${SHEET}.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="${SHEET}.styles+xml"/></Types>`,
  '_rels/.rels': `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  'xl/workbook.xml': `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><sheets><sheet name="Report" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/styles" Target="styles.xml"/></Relationships>`,
  'xl/styles.xml': `${HEAD}<styleSheet xmlns="${MAIN}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
};

/** Excel cannot open a sheet with more rows than this. */
export const XLSX_MAX_ROWS = 1_000_000;

/** Streams a table as a CSV or Excel download; memory stays flat however many rows there are. */
export async function sendTable(req: Request, res: Response, format: 'csv' | 'xlsx', table: Table) {
  res.setHeader('Content-Disposition', `attachment; filename="${`${table.name}.${format}`.replace(/[^\w.-]/g, '_')}"`);
  try {
    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.write('\uFEFF'); // BOM so Excel reads UTF-8
      const rows = async function* () {
        for await (const row of table.rows) yield row.map(safeCsv);
      };
      await pipeline(Readable.from(rows()), stringify({ header: true, columns: table.columns }), res);
      return;
    }
    res.setHeader('Content-Type', `${SHEET}.sheet`);
    const zip = new ZipFile();
    for (const [name, body] of Object.entries(XLSX_PARTS)) zip.addBuffer(Buffer.from(body), name);
    const sheet = Readable.from(sheetXml(table));
    const out = new PassThrough();
    // An error while reading rows must break the download, not end it early looking complete
    sheet.on('error', (err) => out.destroy(err));
    zip.on('error', (err) => out.destroy(err as Error));
    zip.addReadStream(sheet.pipe(new PassThrough()), 'xl/worksheets/sheet1.xml');
    zip.end();
    zip.outputStream.pipe(out);
    try {
      await pipeline(out, res);
    } finally {
      sheet.destroy(); // stops the database query if the person cancelled
    }
  } catch (err: any) {
    if (err?.code !== 'ERR_STREAM_PREMATURE_CLOSE') req.log?.error({ err }, 'export failed');
    res.destroy();
  }
}
