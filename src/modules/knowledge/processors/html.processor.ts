import * as cheerio from 'cheerio';
import {
  DocumentProcessor,
  DocumentProcessorInput,
  ProcessedDocumentResult,
  ProcessedSegment,
} from './document-processor.interface';

export class HtmlDocumentProcessor implements DocumentProcessor {
  readonly name = 'html';

  canProcess(mimeType?: string, fileName?: string): boolean {
    const mt = (mimeType || '').toLowerCase();
    const ext = (fileName || '').toLowerCase();
    return mt.includes('text/html') || mt.includes('xhtml') || ext.endsWith('.html') || ext.endsWith('.htm');
  }

  async process(input: DocumentProcessorInput): Promise<ProcessedDocumentResult> {
    const html = input.text ?? (input.buffer ? input.buffer.toString('utf-8') : '');
    if (!html.trim()) {
      throw new Error('HTML processor requires non-empty content');
    }

    const $ = cheerio.load(html);
    $('script, style, noscript, iframe, svg, nav, footer').remove();

    const title = $('title').first().text().trim() || $('h1').first().text().trim() || undefined;
    const canonicalUrl = $('link[rel="canonical"]').attr('href') || input.sourceUrl;

    const segments: ProcessedSegment[] = [];
    const headings: string[] = [];
    let currentHeading: string | undefined = title;
    let tablesCount = 0;

    $('h1, h2, h3, h4, p, li, pre, blockquote, table').each((_, el) => {
      const tag = (el as any).tagName?.toLowerCase();
      if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4') {
        const hText = $(el).text().replace(/\s+/g, ' ').trim();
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
              .map((___, td) => $(td).text().replace(/\s+/g, ' ').trim())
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
        const text = $(el).text().replace(/\s+/g, ' ').trim();
        if (text) {
          segments.push({
            text,
            heading: currentHeading,
            sectionPath: currentHeading || 'Body',
          });
        }
      }
    });

    if (segments.length === 0) {
      const bodyText = $('body').text().replace(/\s+/g, ' ').trim() || $.text().replace(/\s+/g, ' ').trim();
      if (bodyText) {
        segments.push({ text: bodyText, heading: title, sectionPath: 'Body' });
      }
    }

    return {
      extractedText: segments.map((s) => s.text).join('\n\n'),
      segments,
      metadata: {
        format: 'HTML',
        title,
        headings,
        tablesCount,
        originalSourceRef: canonicalUrl || input.fileName,
      },
    };
  }
}
