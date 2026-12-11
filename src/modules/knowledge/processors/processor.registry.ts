import { DocumentProcessor, DocumentProcessorInput, ProcessedDocumentResult } from './document-processor.interface';
import { PdfDocumentProcessor } from './pdf.processor';
import { DocxDocumentProcessor } from './docx.processor';
import { XlsxDocumentProcessor } from './xlsx.processor';
import { PptxDocumentProcessor } from './pptx.processor';
import { HtmlDocumentProcessor } from './html.processor';
import { TextDocumentProcessor } from './text.processor';
import { MediaDocumentProcessor } from './media.processor';

export class DocumentProcessorRegistry {
  private readonly processors: DocumentProcessor[] = [
    new PdfDocumentProcessor(),
    new DocxDocumentProcessor(),
    new XlsxDocumentProcessor(),
    new PptxDocumentProcessor(),
    new HtmlDocumentProcessor(),
    new MediaDocumentProcessor(),
    new TextDocumentProcessor(),
  ];

  resolve(mimeType?: string, fileName?: string): DocumentProcessor | undefined {
    return this.processors.find((p) => p.canProcess(mimeType, fileName));
  }

  async processDocument(input: DocumentProcessorInput): Promise<ProcessedDocumentResult> {
    const processor =
      this.resolve(input.mimeType, input.fileName) ||
      (input.text !== undefined ? new TextDocumentProcessor() : undefined);

    if (!processor) {
      throw new Error(
        `Unsupported document format (mimeType=${input.mimeType || 'unknown'}, fileName=${input.fileName || 'unknown'})`
      );
    }

    return processor.process(input);
  }
}

export const documentProcessorRegistry = new DocumentProcessorRegistry();
export default documentProcessorRegistry;
