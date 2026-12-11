import mammoth from 'mammoth';
import * as cheerio from 'cheerio';
import {
  DocumentProcessor,
  DocumentProcessorInput,
  ProcessedDocumentResult,
  ProcessedSegment,
} from './document-processor.interface';

export class DocxDocumentProcessor implements DocumentProcessor {
  readonly name = 'docx';

  canProcess(mimeType?: string, fileName?: string): boolean {
    const mt = (mimeType || '').toLowerCase();
    const ext = (fileName || '').toLowerCase();
    return (
      mt.includes('wordprocessingml.document') ||
      mt.includes('application/msword') ||
      ext.endsWith('.docx')
    );
  }

  async process(input: DocumentProcessorInput): Promise<ProcessedDocumentResult> {
    if (!input.buffer) {
      throw new Error('DOCX processor requires a file buffer');
    }

    const htmlRes = await mammoth.convertToHtml({ buffer: input.buffer });
    const $ = cheerio.load(htmlRes.value || '');
    const segments: ProcessedSegment[] = [];
    const headings: string[] = [];
    let currentHeading: string | undefined;
    let tablesCount = 0;

    $('h1, h2, h3, h4, p, li, table').each((_, el) => {
      const tag = (el as any).tagName?.toLowerCase();
      if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4') {
        const hText = $(el).text().trim();
        if (hText) {
          currentHeading = hText;
          headings.push(hText);
        }
      } else if (tag === 'table') {
        tablesCount++;
        const rows: string[] = [];
        $(el)
          .find('tr')
          .each((__, tr) => {
            const cells = $(tr)
              .find('th, td')
              .map((___, td) => $(td).text().trim())
              .get();
            if (cells.length > 0) rows.push(cells.join(' | '));
          });
        if (rows.length > 0) {
          segments.push({
            text: rows.join('\n'),
            heading: currentHeading,
            sectionPath: currentHeading || 'Table',
            metadata: { isTable: true },
          });
        }
      } else {
        const pText = $(el).text().trim();
        if (pText) {
          segments.push({
            text: pText,
            heading: currentHeading,
            sectionPath: currentHeading || 'Body',
          });
        }
      }
    });

    const extractedText = segments.map((s) => s.text).join('\n\n');
    return {
      extractedText,
      segments,
      metadata: {
        format: 'DOCX',
        headings,
        tablesCount,
        originalSourceRef: input.sourceUrl || input.fileName,
      },
    };
  }
}
