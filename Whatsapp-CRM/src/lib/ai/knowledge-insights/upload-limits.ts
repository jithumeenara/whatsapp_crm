/**
 * What a knowledge upload may be, in one place the browser and the server
 * both read, so the screen's promise and the route's refusal agree.
 *
 * Pure: no server-only imports, so the Training tab can use it too.
 */

export const MB = 1024 * 1024
/** Any one file. Under the routes' 16 MB and nginx's 17 MB ceilings. */
export const MAX_UPLOAD_BYTES = 10 * MB
/** A picture is read by the model in one request; a phone photo above this is better shrunk first. */
export const MAX_IMAGE_BYTES = 5 * MB

export type UploadKind = 'pdf' | 'docx' | 'xlsx' | 'image' | 'html' | 'text' | 'old_office' | 'unknown'

export const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
}
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
export const DOCX_TYPE = DOCX_MIME
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
export const XLSX_TYPE = XLSX_MIME

const TEXT_EXTENSIONS = ['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.log']

/** The file input's accept attribute. */
export const UPLOAD_ACCEPT = '.pdf,.docx,.xlsx,.png,.jpg,.jpeg,.webp,.txt,.md,.csv,.json,.html'
export const UPLOAD_HINT = 'PDF, Word (DOCX), Excel (XLSX), PNG, JPG, WebP, TXT, MD, CSV, JSON or HTML'

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot).toLowerCase()
}

export function classifyUpload(name: string, mime: string): UploadKind {
  const ext = extensionOf(name)
  const type = mime.toLowerCase()
  if (ext === '.pdf' || type === 'application/pdf') return 'pdf'
  if (ext === '.docx' || type === DOCX_MIME) return 'docx'
  if (ext === '.xlsx' || type === XLSX_MIME) return 'xlsx'
  if (ext in IMAGE_TYPES) return 'image'
  if (ext === '.html' || ext === '.htm' || type === 'text/html') return 'html'
  if (TEXT_EXTENSIONS.includes(ext) || type.startsWith('text/') || type === 'application/json') return 'text'
  if (['.doc', '.xls', '.xlsm', '.xlsb', '.pptx', '.ppt'].includes(ext)) return 'old_office'
  return 'unknown'
}

/** A clear message when the file is too big for its kind, else null. */
export function uploadSizeProblem(name: string, mime: string, size: number): string | null {
  const kind = classifyUpload(name, mime)
  const limit = kind === 'image' ? MAX_IMAGE_BYTES : MAX_UPLOAD_BYTES
  if (size > limit) {
    const mb = (size / MB).toFixed(1)
    return kind === 'image'
      ? `That picture is ${mb} MB. Pictures can be up to ${MAX_IMAGE_BYTES / MB} MB. Resize or compress it and try again.`
      : `That file is ${mb} MB. Files can be up to ${MAX_UPLOAD_BYTES / MB} MB. Split it into parts and add them separately.`
  }
  return null
}
