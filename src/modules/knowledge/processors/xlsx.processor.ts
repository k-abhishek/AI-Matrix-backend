import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import {
  DocumentProcessor,
  DocumentProcessorInput,
  ProcessedDocumentResult,
  ProcessedSegment,
} from './document-processor.interface';

export class XlsxDocumentProcessor implements DocumentProcessor {
  readonly name = 'xlsx';

  canProcess(mimeType?: string, fileName?: string): boolean {
    const mt = (mimeType || '').toLowerCase();
    const ext = (fileName || '').toLowerCase();
    return (
      mt.includes('spreadsheetml.sheet') ||
      mt.includes('application/vnd.ms-excel') ||
      ext.endsWith('.xlsx')
    );
  }

  async process(input: DocumentProcessorInput): Promise<ProcessedDocumentResult> {
    if (!input.buffer) {
      throw new Error('XLSX processor requires a file buffer');
    }

    const zip = await JSZip.loadAsync(input.buffer);
    const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });

    // Load shared strings
    const sharedStrings: string[] = [];
    const ssFile = zip.file('xl/sharedStrings.xml');
    if (ssFile) {
      const ssXml = await ssFile.async('text');
      const ssObj = parser.parse(ssXml);
      const siList = Array.isArray(ssObj?.sst?.si)
        ? ssObj.sst.si
        : ssObj?.sst?.si
          ? [ssObj.sst.si]
          : [];
      for (const si of siList) {
        if (typeof si?.t === 'string') {
          sharedStrings.push(si.t);
        } else if (si?.t?.['#text'] !== undefined) {
          sharedStrings.push(String(si.t['#text']));
        } else if (Array.isArray(si?.r)) {
          sharedStrings.push(
            si.r.map((r: any) => (typeof r?.t === 'string' ? r.t : r?.t?.['#text'] || '')).join('')
          );
        } else {
          sharedStrings.push('');
        }
      }
    }

    // Load sheet names from workbook.xml
    const sheetNames: string[] = [];
    const wbFile = zip.file('xl/workbook.xml');
    if (wbFile) {
      const wbXml = await wbFile.async('text');
      const wbObj = parser.parse(wbXml);
      const sheets = wbObj?.workbook?.sheets?.sheet;
      const list = Array.isArray(sheets) ? sheets : sheets ? [sheets] : [];
      for (const s of list) {
        if (s?.['@_name']) sheetNames.push(String(s['@_name']));
      }
    }

    const sheetPaths = Object.keys(zip.files)
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort();

    const segments: ProcessedSegment[] = [];
    let tablesCount = 0;

    for (let idx = 0; idx < sheetPaths.length; idx++) {
      const sheetPath = sheetPaths[idx];
      const sheetName = sheetNames[idx] || `Sheet ${idx + 1}`;
      const xml = await zip.file(sheetPath)!.async('text');
      const obj = parser.parse(xml);
      const rowData = obj?.worksheet?.sheetData?.row;
      const rows = Array.isArray(rowData) ? rowData : rowData ? [rowData] : [];

      const tableLines: string[] = [];
      for (const row of rows) {
        const cellData = row?.c;
        const cells = Array.isArray(cellData) ? cellData : cellData ? [cellData] : [];
        const vals = cells.map((c: any) => {
          const t = c?.['@_t'];
          const v = c?.v;
          if (t === 's' && v !== undefined) {
            return sharedStrings[Number(v)] ?? '';
          }
          if (t === 'inlineStr') {
            return String(c?.is?.t ?? '');
          }
          return v !== undefined ? String(v) : '';
        });
        if (vals.some((v) => v.trim().length > 0)) {
          tableLines.push(vals.join(' | '));
        }
      }

      if (tableLines.length > 0) {
        tablesCount++;
        segments.push({
          text: `Sheet: ${sheetName}\n${tableLines.join('\n')}`,
          heading: sheetName,
          sectionPath: `Sheet:${sheetName}`,
          metadata: { sheetName, rowCount: tableLines.length, isTable: true },
        });
      }
    }

    return {
      extractedText: segments.map((s) => s.text).join('\n\n'),
      segments,
      metadata: {
        format: 'XLSX',
        sheetNames,
        tablesCount,
        originalSourceRef: input.sourceUrl || input.fileName,
      },
    };
  }
}
