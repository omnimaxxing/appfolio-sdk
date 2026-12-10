/**
 * Uploads. Attachment and photo endpoints take a multipart body whose file part is
 * named `File` (verified in production for bills; to be re-verified live for the others).
 *
 *   await appfolio.bills.attachments.create(billId, { File: await toFile(pdfBytes, 'invoice.pdf') });
 *
 * For file paths on Node use `toFile` from 'appfolio-sdk/node'.
 */
import { AppFolioConfigError } from './errors.ts';

/** Anything the SDK can upload as a file part. `File` carries its own name; use `toFile()` for raw bytes. */
export type Uploadable = Blob | File;

export type ToFileInput = Blob | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array> | Response;

const TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  txt: 'text/plain',
  csv: 'text/csv',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export function contentTypeFor(filename: string): string | undefined {
  return TYPES[filename.split('.').pop()?.toLowerCase() ?? ''];
}

/** Wraps bytes, a Blob, a stream or a Response as a named `File`. */
export async function toFile(
  input: ToFileInput,
  filename: string,
  options: { contentType?: string } = {},
): Promise<File> {
  if (typeof input === 'string') {
    throw new AppFolioConfigError("toFile() got a string. For a file path use toFile from 'appfolio-sdk/node'.");
  }
  if (!filename) throw new AppFolioConfigError('toFile() needs a filename (AppFolio shows it on the attachment).');
  const type =
    options.contentType ?? (input instanceof Blob && input.type ? input.type : contentTypeFor(filename)) ?? '';
  let data: BlobPart;
  if (input instanceof Blob) data = input;
  else if (input instanceof Response) data = await input.arrayBuffer();
  else if (input instanceof ReadableStream) data = await new Response(input).arrayBuffer();
  else data = input as ArrayBuffer | ArrayBufferView<ArrayBuffer>;
  return new File([data], filename, { type });
}
