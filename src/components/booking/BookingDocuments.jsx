import { useState } from 'react';
import { Download } from 'lucide-react';
import Card from '../ui/Card';
import Button from '../ui/Button';
import { apiClient } from '../../services/apiClient';
import { useToast } from '../../hooks/useToast';
import { printHtmlDocument } from '../../utils/printDocument';

/**
 * Documents — the SAME ticket, payment receipt and invoice the customer
 * downloads on the website and gets by email, fetched from the backend:
 *
 *   Ticket           GET /bookings/:id/confirmation/html   (always)
 *   Payment receipt  GET /bookings/:id/receipt/html        (once a payment is captured)
 *   Invoice          GET /bookings/:id/invoice/html        (once the trip is completed)
 *
 * Staff accounts may read any booking through these routes (the ownership
 * check only limits customers). Each opens the print window: "Save as PDF".
 */
const DOCS = [
  { key: 'ticket', label: 'Download Ticket', path: 'confirmation' },
  { key: 'receipt', label: 'Download Payment Receipt', path: 'receipt' },
  { key: 'invoice', label: 'Download Invoice', path: 'invoice' },
];

export default function BookingDocuments({ booking }) {
  const toast = useToast();
  const [busy, setBusy] = useState(null);
  if (!booking?.id) return null;

  const paid = Number(booking.advancePaid || 0) > 0 ||
    (booking.payments || []).some((p) => ['CAPTURED', 'PARTIALLY_PAID'].includes(String(p.status)));
  const completed = booking.status === 'COMPLETED';

  const download = async (d) => {
    setBusy(d.key);
    try {
      const res = await apiClient.get(`/bookings/${booking.id}/${d.path}/html`);
      const data = res?.data?.html ? res.data : res;
      if (!data?.html) throw new Error('The document came back empty');
      printHtmlDocument(data.html, data.fileName || `AbhiCabs-${d.key}-${booking.bookingNumber}`);
    } catch (e) {
      const code = e?.code || e?.data?.error?.code;
      if (code === 'NO_PAYMENT') toast.info('No payment has been captured for this booking yet.');
      else if (code === 'NO_INVOICE') toast.info('The invoice is created when the booking is marked Completed.');
      else toast.error(e?.message || 'Could not download the document');
    } finally {
      setBusy(null);
    }
  };

  const available = { ticket: true, receipt: paid, invoice: completed };
  const note = { receipt: 'After a payment is captured', invoice: 'After the trip is completed' };

  return (
    <Card>
      <h3 className="font-bold text-sm mb-1" style={{ color: '#1F2937' }}>Documents</h3>
      <p className="text-xs mb-3" style={{ color: '#6B7280' }}>The same documents the customer receives. Opens the print window: choose “Save as PDF”.</p>
      <div className="space-y-2">
        {DOCS.map((d) => (
          <div key={d.key}>
            <Button className="w-full" variant="secondary" icon={Download} loading={busy === d.key}
              disabled={!available[d.key] || (busy && busy !== d.key)} title={!available[d.key] ? note[d.key] : undefined}
              onClick={() => download(d)}>
              {d.label}
            </Button>
            {!available[d.key] && <p className="text-[11px] mt-1 text-center" style={{ color: '#9CA3AF' }}>{note[d.key]}</p>}
          </div>
        ))}
      </div>
    </Card>
  );
}
