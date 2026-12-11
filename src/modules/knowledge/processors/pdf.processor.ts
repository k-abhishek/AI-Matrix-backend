import {
  DocumentProcessor,
  DocumentProcessorInput,
  ProcessedDocumentResult,
  ProcessedSegment,
} from './document-processor.interface';

export class PdfDocumentProcessor implements DocumentProcessor {
  readonly name = 'pdf';

  canProcess(mimeType?: string, fileName?: string): boolean {
    const mt = (mimeType || '').toLowerCase();
    const ext = (fileName || '').toLowerCase();
    return mt.includes('application/pdf') || ext.endsWith('.pdf');
  }

  async process(input: DocumentProcessorInput): Promise<ProcessedDocumentResult> {
    if (!input.buffer) {
      throw new Error('PDF processor requires a file buffer');
    }

    // pdf-parse v2 exports PDFParse class; v1 exports a function
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pdfParseMod = require('pdf-parse');
    let fullText = '';
    let pageCount = 1;
    const segments: ProcessedSegment[] = [];

    if (typeof pdfParseMod.PDFParse === 'function') {
      const parser = new pdfParseMod.PDFParse({ data: input.buffer });
      const textResult = await parser.getText();
      fullText = String(textResult?.text || '').trim();
      const pages: any[] = Array.isArray(textResult?.pages) ? textResult.pages : [];
      pageCount = pages.length || textResult?.total || 1;

      if (pages.length > 0) {
        for (let i = 0; i < pages.length; i++) {
          const pText = String(pages[i]?.text || '').trim();
          if (pText) {
            segments.push({
              text: pText,
              pageNumber: pages[i]?.num ?? i + 1,
              sectionPath: `Page ${pages[i]?.num ?? i + 1}`,
            });
          }
        }
      }
      if (typeof parser.destroy === 'function') {
        await parser.destroy().catch(() => {});
      }
    } else if (typeof pdfParseMod === 'function') {
      const parsed = await pdfParseMod(input.buffer);
      fullText = String(parsed?.text || '').trim();
      pageCount = parsed?.numpages || 1;
    }

    if (segments.length === 0 && fullText) {
      const pageSplits = fullText.split(/\f+/);
      pageSplits.forEach((pText, idx) => {
        const trimmed = pText.trim();
        if (trimmed) {
          segments.push({
            text: trimmed,
            pageNumber: idx + 1,
            sectionPath: `Page ${idx + 1}`,
          });
        }
      });
      pageCount = Math.max(pageCount, segments.length || 1);
    }

    return {
      extractedText: segments.map((s) => s.text).join('\n\n') || fullText,
      segments,
      metadata: {
        format: 'PDF',
        pageCount,
        originalSourceRef: input.sourceUrl || input.fileName,
      },
    };
  }
}
