'use client';

import { useActionState } from 'react';
import { addVendorNote, type NoteResult } from './actions';

export function NoteForm({ vendors }: { vendors: { id: string; name: string }[] }) {
  const [result, action, pending] = useActionState<NoteResult | null, FormData>(addVendorNote, null);
  return (
    <form action={action} style={{ display: 'grid', gap: '0.5rem', maxWidth: 420 }}>
      <select name="vendorId" defaultValue="">
        <option value="" disabled>
          Vendor…
        </option>
        {vendors.map((v) => (
          <option key={v.id} value={v.id}>
            {v.name}
          </option>
        ))}
      </select>
      <textarea name="body" rows={3} placeholder="Note" />
      <button type="submit" disabled={pending}>
        {pending ? 'Saving…' : 'Add note (practice database)'}
      </button>
      {result && <p style={{ color: result.ok ? 'green' : 'crimson' }}>{result.message}</p>}
    </form>
  );
}
