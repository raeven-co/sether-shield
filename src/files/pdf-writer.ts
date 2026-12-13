// Writes a PDF whose pages are pictures (JPEG) of the cleaned pages.
//
// Why pictures: a PDF keeps its text in a layer under what you see. A black
// box drawn over that text still leaves the text there to copy out, which is
// how most "redacted" PDFs leak. Flattening each page to an image means the
// only text left is what the picture shows. Pure: bytes in, bytes out.

export interface ImagePage {
  /** JPEG bytes of the page (baseline, 8-bit RGB, as a canvas encodes it). */
  jpeg: Uint8Array;
  /** Pixel size of the JPEG. */
  pixelWidth: number;
  pixelHeight: number;
  /** Page size in PDF points (1/72 in), so the PDF prints at the original size. */
  width: number;
  height: number;
}

const encoder = new TextEncoder();

/** A PDF made of `pages`, one image each. */
export function imagesToPdf(pages: readonly ImagePage[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  let length = 0;
  const offsets: number[] = [];
  const push = (part: string | Uint8Array): void => {
    const bytes = typeof part === 'string' ? encoder.encode(part) : part;
    chunks.push(bytes);
    length += bytes.length;
  };
  const object = (id: number, body: string, stream?: Uint8Array): void => {
    offsets[id] = length;
    push(`${id} 0 obj\n${body}\n`);
    if (stream) {
      push('stream\n');
      push(stream);
      push('\nendstream\n');
    }
    push('endobj\n');
  };

  // 1 = catalog, 2 = page tree, then three objects per page: page, image, content.
  const pageId = (i: number): number => 3 + i * 3;
  push('%PDF-1.4\n%\xC2\xB5\xC2\xB6\n');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  const kids = pages.map((_, i) => `${pageId(i)} 0 R`).join(' ');
  object(2, `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  pages.forEach((p, i) => {
    const id = pageId(i);
    const w = round(p.width);
    const h = round(p.height);
    const draw = encoder.encode(`q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`);
    object(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 ${id + 1} 0 R >> >> /Contents ${id + 2} 0 R >>`);
    object(
      id + 1,
      `<< /Type /XObject /Subtype /Image /Width ${p.pixelWidth} /Height ${p.pixelHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>`,
      p.jpeg,
    );
    object(id + 2, `<< /Length ${draw.length} >>`, draw);
  });

  const count = 3 + pages.length * 3;
  const xref = length;
  push(`xref\n0 ${count}\n0000000000 65535 f \n`);
  for (let id = 1; id < count; id++) push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

  const out = new Uint8Array(length);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function round(n: number): string {
  return (Math.round(n * 100) / 100).toString();
}
