import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import {
  DocumentProcessor,
  DocumentProcessorInput,
  ProcessedDocumentResult,
  ProcessedSegment,
} from './document-processor.interface';

function extractTextNodes(obj: unknown, out: string[] = []): string[] {
  if (typeof obj === 'string') {
    const t = obj.trim();
    if (t) out.push(t);
    return out;
  }
  if (Array.isArray(obj)) {
    for (const item of obj) extractTextNodes(item, out);
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'a:t' || k === '#text') {
        extractTextNodes(v, out);
      } else if (!k.startsWith('@_')) {
        extractTextNodes(v, out);
      }
    }
  }
  return out;
}

export class PptxDocumentProcessor implements DocumentProcessor {
  readonly name = 'pptx';

  canProcess(mimeType?: string, fileName?: string): boolean {
    const mt = (mimeType || '').toLowerCase();
    const ext = (fileName || '').toLowerCase();
    return (
      mt.includes('presentationml.presentation') ||
      mt.includes('application/vnd.ms-powerpoint') ||
      ext.endsWith('.pptx')
    );
  }

  async process(input: DocumentProcessorInput): Promise<ProcessedDocumentResult> {
    if (!input.buffer) {
      throw new Error('PPTX processor requires a file buffer');
    }

    const zip = await JSZip.loadAsync(input.buffer);
    const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });

    const slidePaths = Object.keys(zip.files)
      .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
      .sort((a, b) => {
        const na = Number(a.match(/slide(\d+)\.xml/i)?.[1] || 0);
        const nb = Number(b.match(/slide(\d+)\.xml/i)?.[1] || 0);
        return na - nb;
      });

    const segments: ProcessedSegment[] = [];
    const headings: string[] = [];

    for (let i = 0; i < slidePaths.length; i++) {
      const slideNumber = Number(slidePaths[i].match(/slide(\d+)\.xml/i)?.[1] || i + 1);
      const xml = await zip.file(slidePaths[i])!.async('text');
      const obj = parser.parse(xml);
      const texts = extractTextNodes(obj);
      if (texts.length === 0) continue;

      const slideTitle = texts[0];
      if (slideTitle) headings.push(slideTitle);

      segments.push({
        text: texts.join('\n'),
        slideNumber,
        heading: slideTitle,
        sectionPath: `Slide ${slideNumber}`,
      });
    }

    return {
      extractedText: segments.map((s) => `[Slide ${s.slideNumber}]\n${s.text}`).join('\n\n'),
      segments,
      metadata: {
        format: 'PPTX',
        slideCount: slidePaths.length,
        headings,
        originalSourceRef: input.sourceUrl || input.fileName,
      },
    };
  }
}
