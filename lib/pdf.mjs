const MAX_PAGES = 250;

export class PdfExtractionError extends Error {
  constructor(message, code = 'INVALID_PDF') {
    super(message);
    this.name = 'PdfExtractionError';
    this.code = code;
  }
}

export function isPdfBuffer(buffer) {
  if (!buffer || buffer.length < 5) return false;
  const head = buffer.subarray(0, Math.min(buffer.length, 1024)).toString('latin1');
  return head.includes('%PDF-');
}

/**
 * Extract selectable text from a PDF using the PDF.js legacy build.
 * Returns page-separated text. Scanned image-only PDFs need OCR and are rejected.
 */
export async function extractPdfText(buffer) {
  if (!isPdfBuffer(buffer)) {
    throw new PdfExtractionError('This file is not a valid PDF.', 'INVALID_PDF');
  }

  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  let loadingTask = null;
  let pdf = null;

  try {
    loadingTask = getDocument({
      data: new Uint8Array(buffer),
      useSystemFonts: true,
      isEvalSupported: false,
      disableFontFace: true,
      useWorkerFetch: false,
      verbosity: 0,
    });

    try {
      pdf = await loadingTask.promise;
    } catch (error) {
      if (error?.name === 'PasswordException' || /password/i.test(String(error?.message ?? ''))) {
        throw new PdfExtractionError('This PDF is password-protected. Remove the password and try again.', 'PASSWORD');
      }
      throw new PdfExtractionError('Could not read this PDF. It may be damaged or not a valid PDF.', 'INVALID_PDF');
    }

    if (!pdf || pdf.numPages < 1) {
      throw new PdfExtractionError('This PDF has no pages.', 'EMPTY_PDF');
    }
    if (pdf.numPages > MAX_PAGES) {
      throw new PdfExtractionError(`This PDF has ${pdf.numPages} pages. Keep PDFs under ${MAX_PAGES} pages.`, 'TOO_MANY_PAGES');
    }

    const pages = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      let page;
      try {
        page = await pdf.getPage(pageNumber);
        const textContent = await page.getTextContent();
        const lines = [];
        let line = '';
        let lastY = null;

        for (const item of textContent.items) {
          if (typeof item.str !== 'string') continue;
          const y = Array.isArray(item.transform) ? item.transform[5] : null;

          // A jump in the vertical position starts a new line, even when the
          // PDF does not mark the end of the previous item with hasEOL.
          if (lastY !== null && y !== null && Math.abs(y - lastY) > 2 && line.trim()) {
            lines.push(line.trim());
            line = '';
          }

          line += item.str;
          if (!item.hasEOL && item.str && !/\s$/.test(item.str)) line += ' ';
          if (item.hasEOL) {
            if (line.trim()) lines.push(line.trim());
            line = '';
          }
          if (y !== null) lastY = y;
        }

        if (line.trim()) lines.push(line.trim());
        const pageText = lines
          .join('\n')
          .replace(/[ \t]+\n/g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        if (pageText) pages.push(pageText);
      } catch (error) {
        if (error instanceof PdfExtractionError) throw error;
        throw new PdfExtractionError(
          `Could not read page ${pageNumber} of this PDF. It may be damaged.`,
          'INVALID_PDF',
        );
      }
    }

    const text = pages
      .join('\n\n')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    if (!text) {
      throw new PdfExtractionError(
        'This PDF has no selectable text. It may be a scanned image; OCR is not supported.',
        'NO_TEXT',
      );
    }

    return { text, pages: pdf.numPages };
  } finally {
    try {
      if (pdf) await pdf.destroy();
      else if (loadingTask) await loadingTask.destroy();
    } catch {
      // Cleanup errors must not hide the extraction result.
    }
  }
}
