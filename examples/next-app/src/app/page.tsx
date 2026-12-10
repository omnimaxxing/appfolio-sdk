import { AppFolio } from 'appfolio-sdk';
import { appfolio, usingMock } from '@/lib/appfolio';
import { NoteForm } from './note-form';

export const dynamic = 'force-dynamic';

export default async function Home() {
  const vendors = await appfolio.vendors
    .list({ filters: { LastUpdatedAtFrom: AppFolio.EPOCH, IncludeHidden: true } })
    .toArray({ limit: 25 });
  const options = vendors.map((v) => ({ id: v.Id ?? '', name: v.CompanyName ?? v.Id ?? 'Vendor' }));
  return (
    <main>
      <h1>AppFolio vendors</h1>
      <p>
        {usingMock ? 'Running against the mock AppFolio (synthetic data).' : 'Running against the live AppFolio API.'}{' '}
        SDK {AppFolio.VERSION}, spec {AppFolio.SPEC_VERSION}.
      </p>
      <ol>
        {vendors.map((v) => (
          <li key={v.Id}>
            {v.CompanyName ?? v.Id} <small>(updated {v.LastUpdatedAt})</small>
          </li>
        ))}
      </ol>
      <h2>Add a vendor note</h2>
      <NoteForm vendors={options} />
      <h2>Routes</h2>
      <ul>
        <li>
          <code>POST /api/appfolio/webhook</code>: verifies the X-JWS-Signature, dedupes, re-fetches the record
        </li>
        <li>
          <code>GET /api/sync/vendors</code>: incremental sync with a cursor
        </li>
      </ul>
    </main>
  );
}
