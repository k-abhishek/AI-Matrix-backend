export interface ProcessedSegment {
  text: string;
  pageNumber?: number;
  slideNumber?: number;
  sectionPath?: string;
  heading?: string;
  timestampStart?: number;
  timestampEnd?: number;
  metadata?: Record<string, any>;
}

export interface ProcessedDocumentResult {
  extractedText: string;
  segments: ProcessedSegment[];
  metadata: {
    format: string;
    pageCount?: number;
    slideCount?: number;
    sheetNames?: string[];
    headings?: string[];
    tablesCount?: number;
    durationSeconds?: number;
    originalSourceRef?: string;
    [key: string]: any;
  };
}

export interface DocumentProcessorInput {
  buffer?: Buffer;
  text?: string;
  mimeType?: string;
  fileName?: string;
  sourceUrl?: string;
  metadata?: Record<string, any>;
}

export interface DocumentProcessor {
  readonly name: string;
  canProcess(mimeType?: string, fileName?: string): boolean;
  process(input: DocumentProcessorInput): Promise<ProcessedDocumentResult>;
}
