/**
 * Node-only helpers: `appfolio-sdk/node`. Everything else in the SDK runs on any runtime.
 *
 *   import { toFile } from 'appfolio-sdk/node';
 *   await appfolio.bills.attachments.create(billId, { File: await toFile('./invoice.pdf') });
 */
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { toFile as coreToFile, type ToFileInput } from '../core/uploads.ts';

/** Like the root `toFile`, but also accepts a file path (the filename defaults to its basename). */
export async function toFile(
  input: ToFileInput | string,
  filename?: string,
  options: { contentType?: string } = {},
): Promise<File> {
  if (typeof input === 'string') {
    const bytes = await readFile(input);
    return coreToFile(new Uint8Array(bytes), filename ?? basename(input), options);
  }
  if (!filename) throw new TypeError('toFile() needs a filename when given bytes.');
  return coreToFile(input, filename, options);
}
