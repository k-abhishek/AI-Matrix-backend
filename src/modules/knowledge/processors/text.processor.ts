import {
  DocumentProcessor,
  DocumentProcessorInput,
  ProcessedDocumentResult,
  ProcessedSegment,
} from './document-processor.interface';

export class TextDocumentProcessor implements DocumentProcessor {
  readonly name = 'text-markdown';

  canProcess(mimeType?: string, fileName?: string): boolean {
    const mt = (mimeType || '').toLowerCase();
    const ext = (fileName || '').toLowerCase();
    return (
      mt.includes('text/plain') ||
      mt.includes('text/markdown') ||
      mt.includes('text/csv') ||
      ext.endsWith('.txt') ||
      ext.endsWith('.md') ||
      ext.endsWith('.markdown')
    );
  }

  async process(input: DocumentProcessorInput): Promise<ProcessedDocumentResult> {
    const raw = input.text ?? (input.buffer ? input.buffer.toString('utf-8') : '');
    const normalized = raw.replace(/\r\n/g, '\n').trim();
    if (!normalized) {
      throw new Error('Text/Markdown processor requires non-empty content');
    }

    const isMarkdown =
      (input.mimeType || '').includes('markdown') ||
      /\.(md|markdown)$/i.test(input.fileName || '') ||
      /^#{1,6}\s+/m.test(normalized);

    const lines = normalized.split('\n');
    const segments: ProcessedSegment[] = [];
    const headings: string[] = [];
    const sectionStack: string[] = [];
    let bufferLines: string[] = [];
    let tablesCount = 0;

    const flush = () => {
      const text = bufferLines.join('\n').trim();
      if (text) {
        const isTable = /^\|.+\|/.test(text) && text.includes('---');
        if (isTable) tablesCount++;
        segments.push({
          text,
          heading: sectionStack[sectionStack.length - 1],
          sectionPath: sectionStack.length > 0 ? sectionStack.join(' > ') : 'Body',
          ...(isTable ? { metadata: { isTable: true } } : {}),
        });
      }
      bufferLines = [];
    };

    for (const line of lines) {
      const headingMatch = isMarkdown ? line.match(/^(#{1,6})\s+(.+)$/) : null;
      if (headingMatch) {
        flush();
        const level = headingMatch[1].length;
        const headingText = headingMatch[2].trim();
        headings.push(headingText);
        sectionStack.length = level - 1;
        sectionStack[level - 1] = headingText;
      } else if (line.trim() === '') {
        flush();
      } else {
        bufferLines.push(line);
      }
    }
    flush();

    return {
      extractedText: normalized,
      segments,
      metadata: {
        format: isMarkdown ? 'MARKDOWN' : 'TXT',
        headings,
        tablesCount,
        originalSourceRef: input.sourceUrl || input.fileName,
      },
    };
  }
}
