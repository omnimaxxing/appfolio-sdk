# Create a bill with an attachment

```ts
import { AppFolio, toFile } from 'appfolio-sdk';
import { appfolio } from '@/lib/appfolio';

export async function enterInvoice(invoice: Invoice, pdf: Uint8Array): Promise<string> {
  const lineItems = invoice.lines.map((line) => ({
    GlAccountId: line.glAccountId,
    Amount: line.amount, // a string like "120.00"
    Description: line.description,
  }));

  const { Id } = await appfolio.bills.create(
    {
      VendorId: invoice.vendorId,
      PropertyId: invoice.propertyId, // required
      InvoiceDate: invoice.date, // Date or 'YYYY-MM-DD'
      DueDate: invoice.dueDate, // required
      TotalAmount: invoice.total, // required, a string
      Reference: invoice.number,
      LineItems: lineItems,
    },
    // Same key → AppFolio replays the first response instead of creating a duplicate (24h).
    { idempotencyKey: `invoice-${invoice.id}` },
  );
  if (!Id) throw new Error('AppFolio returned no bill Id');

  await appfolio.bills.attachments.create(Id, { File: await toFile(pdf, `invoice-${invoice.number}.pdf`) });
  return Id;
}
```

## Notes

- **Idempotency**: every write gets an Idempotency-Key automatically and reuses it across retries of that call, so
  network retries never duplicate. Passing your own key (from your invoice ID) also makes *re-submitting later*
  safe for 24 hours. Reusing a key with a different body throws `IdempotencyKeyReuseError`.
- **Money is a string.** Keep amounts as strings (`"120.00"`); sum with `parseAmountCents`.
- **Attachments**: the multipart part is named `File`. `toFile()` takes bytes, a `Blob`, a stream or a `Response`.
  On Node, `toFile('./invoice.pdf')` from `appfolio-sdk/node` reads a path.
- **If the attachment fails** after the bill was created, the bill still exists: retry the attachment alone with
  the bill `Id`.
- **Re-submits and attachments**: `const { data, idempotentReplayed } = await appfolio.bills.create(body, { idempotencyKey }).withResponse()`.
  `idempotentReplayed: true` means the bill already existed. Bill attachments can't be listed (Developer Space grants
  the scope as create-only), so record the attachment `Id` that `bills.attachments.create()` returns next to your
  invoice, and upload again only if you have none. Automatic retries of one upload resend identical bytes with the
  same key, but a *new* upload call is re-encoded with a new multipart boundary: don't pass your own key to uploads,
  or a re-submit may be rejected as a different body.
- **After the 24h key window**: `Reference` is meant to be unique per vendor, but bills can't be listed by
  `Reference`, so keep your own invoice → bill `Id` mapping.
- **Updating line items**: `appfolio.bills.update(billId, { LineItems: [{ Id, Amount }] })`. Line items with an
  `Id` are updated in place; without one they replace all line items.
- **Errors**: `UnprocessableEntityError` carries AppFolio's messages in `error.errors` (e.g. an unknown vendor).
