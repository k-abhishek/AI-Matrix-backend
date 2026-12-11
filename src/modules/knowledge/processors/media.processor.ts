import {
  DocumentProcessor,
  DocumentProcessorInput,
  ProcessedDocumentResult,
  ProcessedSegment,
} from './document-processor.interface';

function parseTimestampToSeconds(ts: string): number {
  const parts = ts.trim().replace(',', '.').split(':').map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return Number(parts[0]) || 0;
}

export class MediaDocumentProcessor implements DocumentProcessor {
  readonly name = 'media';

  canProcess(mimeType?: string, fileName?: string): boolean {
    const mt = (mimeType || '').toLowerCase();
    const ext = (fileName || '').toLowerCase();
    return (
      mt.startsWith('image/') ||
      mt.startsWith('audio/') ||
      mt.startsWith('video/') ||
      mt.includes('text/vtt') ||
      /\.(png|jpe?g|webp|gif|mp3|wav|m4a|mp4|webm|mov|vtt|srt)$/i.test(ext)
    );
  }

  async process(input: DocumentProcessorInput): Promise<ProcessedDocumentResult> {
    const mt = (input.mimeType || '').toLowerCase();
    const ext = (input.fileName || '').toLowerCase();

    const isImage = mt.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(ext);
    const isVideo = mt.startsWith('video/') || /\.(mp4|webm|mov)$/i.test(ext);

    // 1. Images: extract provided OCR/caption/alt text or structured metadata description
    if (isImage) {
      const providedText =
        input.text?.trim() ||
        String(input.metadata?.ocrText || input.metadata?.caption || input.metadata?.altText || '').trim();
      const extractedText =
        providedText ||
        `[Image: ${input.fileName || 'uploaded-image'} (${input.mimeType || 'image/*'}, ${input.buffer?.length || 0} bytes)]`;

      return {
        extractedText,
        segments: [
          {
            text: extractedText,
            sectionPath: 'Image',
            metadata: { mediaType: 'IMAGE', fileName: input.fileName },
          },
        ],
        metadata: {
          format: 'IMAGE',
          originalSourceRef: input.sourceUrl || input.fileName,
        },
      };
    }

    // 2. Audio / Video Transcripts (VTT, SRT, timestamped text, or JSON transcript)
    const rawTranscript =
      input.text?.trim() ||
      String(input.metadata?.transcript || '').trim() ||
      (input.buffer && /\.(vtt|srt|txt|json)$/i.test(ext) ? input.buffer.toString('utf-8').trim() : '');

    if (!rawTranscript) {
      const placeholder = `[${isVideo ? 'Video' : 'Audio'}: ${input.fileName || 'media-file'} - awaiting transcript]`;
      return {
        extractedText: placeholder,
        segments: [{ text: placeholder, timestampStart: 0, sectionPath: isVideo ? 'Video' : 'Audio' }],
        metadata: {
          format: isVideo ? 'VIDEO_TRANSCRIPT' : 'AUDIO_TRANSCRIPT',
          originalSourceRef: input.sourceUrl || input.fileName,
        },
      };
    }

    const segments: ProcessedSegment[] = [];
    const cueRegex =
      /(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)[^\n]*\n([\s\S]*?)(?=\n\s*\n|\n\d+\s*\n|$)/g;

    let match: RegExpExecArray | null;
    while ((match = cueRegex.exec(rawTranscript)) !== null) {
      const timestampStart = parseTimestampToSeconds(match[1]);
      const timestampEnd = parseTimestampToSeconds(match[2]);
      const cueText = match[3].replace(/\n+/g, ' ').trim();
      if (cueText) {
        segments.push({
          text: cueText,
          timestampStart,
          timestampEnd,
          sectionPath: `${match[1]} - ${match[2]}`,
        });
      }
    }

    // Fallback: [HH:MM:SS] inline timestamps
    if (segments.length === 0) {
      const lines = rawTranscript.split('\n');
      for (const line of lines) {
        const inlineMatch = line.match(/^\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?\s+(.+)$/);
        if (inlineMatch) {
          const timestampStart = parseTimestampToSeconds(inlineMatch[1]);
          segments.push({
            text: inlineMatch[2].trim(),
            timestampStart,
            sectionPath: inlineMatch[1],
          });
        }
      }
    }

    if (segments.length === 0) {
      segments.push({
        text: rawTranscript,
        timestampStart: 0,
        sectionPath: isVideo ? 'Video Transcript' : 'Audio Transcript',
      });
    }

    const maxEnd = segments.reduce((max, s) => Math.max(max, s.timestampEnd ?? s.timestampStart ?? 0), 0);

    return {
      extractedText: segments.map((s) => s.text).join('\n'),
      segments,
      metadata: {
        format: isVideo ? 'VIDEO_TRANSCRIPT' : 'AUDIO_TRANSCRIPT',
        durationSeconds: maxEnd > 0 ? maxEnd : undefined,
        originalSourceRef: input.sourceUrl || input.fileName,
      },
    };
  }
}
