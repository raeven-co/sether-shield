// What kind of file this is, and how big Sether lets it be. Tiny on purpose:
// the content script imports it to decide which pasted or dropped files to
// check, without pulling in the OCR and PDF code.

export type FileKind = 'image' | 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'text';

export const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
export const MAX_TEXT_BYTES = 5 * 1024 * 1024;
export const MAX_PDF_BYTES = 60 * 1024 * 1024;
export const MAX_OFFICE_BYTES = 25 * 1024 * 1024;

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'log', 'xml', 'yaml', 'yml', 'ini', 'env', 'conf', 'cfg',
  'toml', 'sql', 'html', 'htm', 'js', 'mjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'php', 'java', 'kt', 'go', 'rs', 'c',
  'h', 'cpp', 'cs', 'swift', 'sh', 'ps1', 'rtf', 'srt', 'vtt', 'eml',
]);
/** Images Chrome can decode. HEIC and SVG are not read (SVG text is code, not pixels). */
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp', 'image/avif']);
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif']);

function extension(name: string): string {
  return /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
}

/** What Sether can do with this file, or null when it cannot read it. */
export function fileKind(file: { name: string; type: string }): FileKind | null {
  const ext = extension(file.name);
  if (IMAGE_TYPES.has(file.type) || IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (file.type === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (ext === 'docx' || ext === 'xlsx' || ext === 'pptx') return ext;
  if (file.type.startsWith('text/') || TEXT_EXTENSIONS.has(ext)) return 'text';
  return null;
}

/** Size limit per kind, in bytes. */
export function maxBytes(kind: FileKind): number {
  if (kind === 'image') return MAX_IMAGE_BYTES;
  if (kind === 'pdf') return MAX_PDF_BYTES;
  if (kind === 'text') return MAX_TEXT_BYTES;
  return MAX_OFFICE_BYTES;
}

