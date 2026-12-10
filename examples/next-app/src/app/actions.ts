'use server';

import { AppFolio } from 'appfolio-sdk';
import { revalidatePath } from 'next/cache';
import { practice } from '@/lib/appfolio';

export interface NoteResult {
  ok: boolean;
  message: string;
}

/** Adds a vendor note in the practice database (never production). */
export async function addVendorNote(_previous: NoteResult | null, form: FormData): Promise<NoteResult> {
  if (!practice) return { ok: false, message: 'Set APPFOLIO_PRACTICE_DATABASE_ID to enable writes.' };
  const vendorId = String(form.get('vendorId') ?? '');
  const body = String(form.get('body') ?? '').trim();
  if (!vendorId || !body) return { ok: false, message: 'Pick a vendor and write a note.' };
  try {
    const { Id } = await practice.vendors.notes.create(vendorId, { Body: body });
    revalidatePath('/');
    return { ok: true, message: `Note ${Id} created in the practice database.` };
  } catch (error) {
    if (error instanceof AppFolio.APIError) return { ok: false, message: error.hint ?? error.message };
    throw error;
  }
}
