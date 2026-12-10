import { useCallback, useEffect, useState } from 'react';
import { IndianRupee, Plus, Wallet } from 'lucide-react';
import Card from '../ui/Card';
import Button from '../ui/Button';
import Modal from '../ui/Modal';
import FormField from '../ui/FormField';
import Input from '../ui/Input';
import Select from '../ui/Select';
import Textarea from '../ui/Textarea';
import Alert from '../ui/Alert';
import { apiClient } from '../../services/apiClient';
import { useToast } from '../../hooks/useToast';
import { formatCurrency, formatDateTime } from '../../utils/formatters';
import PaymentRequests from './PaymentRequests';

/**
 * Payments on one booking — what has been paid, how, and what is still due —
 * and "Record payment" for money taken directly (cash at the office, UPI to the
 * company number, bank transfer, card machine). Partial amounts are fine and
 * can be recorded as many times as needed until nothing is due.
 *
 *   GET  /admin/payments/bookings/:id/payments  the booking's payments
 *   POST /admin/payments/bookings/:id/manual    { amount, method, reference, note, paidAt }
 *
 * A recorded payment moves the booking's paid / balance figures, lands in the
 * ledger, appears on the payment receipt and sends the customer the usual
 * "Payment received" notification — exactly as an online payment does.
 */

const MODES = [
  { value: 'CASH', label: 'Cash' },
  { value: 'UPI', label: 'UPI' },
  { value: 'NETBANKING', label: 'Bank transfer / NEFT' },
  { value: 'CARD', label: 'Card (POS machine)' },
];
const MODE_LABEL = { CASH: 'Cash', UPI: 'UPI', NETBANKING: 'Bank transfer', CARD: 'Card', WALLET: 'Wallet' };

function sourceLabel(p) {
  if (p.provider === 'manual') return 'Recorded by staff';
  if (p.provider === 'cash') return 'Collected by driver';
  if (p.collectionType === 'LINK') return 'Payment link';
  if (p.collectionType === 'QR') return 'QR code';
  if (p.provider === 'mock') return 'Test payment';
  return 'Online';
}

const STATUS_STYLE = {
  CAPTURED: { bg: '#F0FDF4', fg: '#15803D', label: 'Received' },
  PARTIALLY_PAID: { bg: '#F0FDF4', fg: '#15803D', label: 'Part received' },
  REFUNDED: { bg: '#FEF2F2', fg: '#B91C1C', label: 'Refunded' },
  CREATED: { bg: '#F3F4F6', fg: '#6B7280', label: 'Awaiting payment' },
  AUTHORISED: { bg: '#FFFBEB', fg: '#92400E', label: 'Authorised' },
};

function nowLocal() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function RecordPaymentModal({ open, onClose, booking, due, onRecorded }) {
  const toast = useToast();
  const [f, setF] = useState({ amount: '', method: 'CASH', reference: '', paidAt: nowLocal(), note: '' });
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  const [key, setKey] = useState('');

  useEffect(() => {
    if (open) {
      setF({ amount: due > 0 ? String(Math.round(due * 100) / 100) : '', method: 'CASH', reference: '', paidAt: nowLocal(), note: '' });
      setErr('');
      // One key per opening of the form: a double click, or a retry after a
      // dropped connection, records the payment once.
      setKey(`manual-${booking.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    }
  }, [open, due, booking.id]);

  const set = (k) => (e) => { setErr(''); setF((s) => ({ ...s, [k]: e.target.value })); };
  const amount = Number(f.amount);

  const submit = async () => {
    setErr('');
    if (!(amount > 0)) { setErr('Enter the amount received.'); return; }
    if (amount > due + 0.009) { setErr(`Only ${formatCurrency(due)} is due on this booking.`); return; }
    if (f.method !== 'CASH' && !f.reference.trim()) {
      setErr('Add the UTR / transaction reference so the payment can be matched with the bank statement.');
      return;
    }
    setSaving(true);
    try {
      const res = await apiClient.post(`/admin/payments/bookings/${booking.id}/manual`, {
        amount: Math.round(amount * 100) / 100,
        method: f.method,
        reference: f.reference.trim() || null,
        note: f.note.trim() || null,
        paidAt: f.paidAt ? new Date(f.paidAt).toISOString() : null,
      }, { headers: { 'Idempotency-Key': key } });
      toast.success(res?.message || 'Payment recorded');
      onRecorded();
      onClose();
    } catch (e) {
      setErr(e?.message || 'Could not record the payment');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Record payment" size="sm"
      footer={<>
        <Button variant="secondary" size="sm" onClick={onClose} disabled={saving}>Cancel</Button>
        <Button size="sm" icon={IndianRupee} loading={saving} onClick={submit}>Record {amount > 0 ? formatCurrency(amount) : 'payment'}</Button>
      </>}>
      <div className="space-y-3">
        <p className="text-xs" style={{ color: '#6B7280' }}>
          For money taken directly. <strong>{formatCurrency(due)}</strong> is due on {booking.bookingNumber}. A part payment is fine; record the rest later.
        </p>
        <div className="grid grid-cols-2 gap-3">
          <FormField label="Amount received (₹)" required>
            <Input type="number" min="1" step="0.01" value={f.amount} onChange={set('amount')} />
          </FormField>
          <FormField label="Payment mode" required>
            <Select value={f.method} onChange={set('method')} options={MODES} />
          </FormField>
        </div>
        <FormField label={f.method === 'CASH' ? 'Receipt / reference no. (optional)' : 'UTR / transaction reference'} required={f.method !== 'CASH'}>
          <Input value={f.reference} onChange={set('reference')} maxLength={120}
            placeholder={f.method === 'UPI' ? 'e.g. 434512345678' : f.method === 'NETBANKING' ? 'e.g. NEFT UTR' : f.method === 'CARD' ? 'POS approval code' : 'Optional'} />
        </FormField>
        <FormField label="Received on">
          <Input type="datetime-local" value={f.paidAt} onChange={set('paidAt')} />
        </FormField>
        <FormField label="Note" hint="Kept with the payment — e.g. who paid, where, or why it was taken directly.">
          <Textarea rows={2} value={f.note} onChange={set('note')} maxLength={500} placeholder="e.g. Paid at Hebbal office by the customer's brother" />
        </FormField>
        {err && <Alert type="error">{err}</Alert>}
      </div>
    </Modal>
  );
}

export default function BookingPayments({ booking, canRecord, onChanged }) {
  const [items, setItems] = useState(null);
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await apiClient.get(`/admin/payments/bookings/${booking.id}/payments`);
      // Money actually received. Links/QRs still waiting (or expired/cancelled)
      // are listed under "Payment requests" instead.
      setItems((res?.items || res?.data?.items || []).filter((p) => ['CAPTURED', 'PARTIALLY_PAID', 'REFUNDED'].includes(p.status) && p.purpose !== 'REFUND'));
    } catch {
      setItems([]);
    }
  }, [booking.id]);
  useEffect(() => { load(); }, [load, booking.advancePaid]);

  const fare = Number(booking.finalFare ?? booking.estimatedFare ?? 0);
  const paid = Number(booking.advancePaid || 0);
  const due = Math.max(0, Math.round((fare - paid) * 100) / 100);
  const payable = !['ATTEMPTED', 'CANCELLED'].includes(booking.status);

  return (
    <Card>
      <div className="flex items-center justify-between mb-3">
        <h3 className="font-bold text-sm" style={{ color: '#1F2937' }}>
          <Wallet size={14} className="inline mr-1.5" style={{ color: '#6B7280' }} />Payments
        </h3>
        {canRecord && payable && due > 0.009 && (
          <Button size="sm" icon={Plus} onClick={() => setOpen(true)}>Record payment</Button>
        )}
      </div>

      <div className="grid grid-cols-3 gap-2 mb-3">
        {[['Fare', fare, '#1F2937'], ['Paid', paid, '#15803D'], ['Balance due', due, due > 0.009 ? '#B45309' : '#15803D']].map(([l, v, c]) => (
          <div key={l} className="rounded-lg p-2.5" style={{ backgroundColor: '#F9FAFB' }}>
            <p className="text-[11px]" style={{ color: '#6B7280' }}>{l}</p>
            <p className="text-sm font-bold" style={{ color: c }}>{formatCurrency(v)}</p>
          </div>
        ))}
      </div>

      {items === null ? (
        <p className="text-xs" style={{ color: '#9CA3AF' }}>Loading payments…</p>
      ) : items.length === 0 ? (
        <p className="text-xs" style={{ color: '#6B7280' }}>No payments yet.</p>
      ) : (
        <ul className="space-y-2">
          {items.map((p) => {
            const st = STATUS_STYLE[p.status] || STATUS_STYLE.CREATED;
            const ref = p.provider === 'manual' ? p.providerPaymentId : null;
            return (
              <li key={p.id} className="rounded-lg border p-2.5" style={{ borderColor: '#F3F4F6' }}>
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-bold" style={{ color: '#1F2937' }}>
                    {formatCurrency(Number(p.amount))}
                    <span className="text-xs font-semibold ml-1.5" style={{ color: '#6B7280' }}>
                      {MODE_LABEL[p.method] || ''}{p.method ? ' · ' : ''}{sourceLabel(p)}
                    </span>
                  </p>
                  <span className="text-[10.5px] font-bold px-1.5 py-0.5 rounded" style={{ backgroundColor: st.bg, color: st.fg }}>{st.label}</span>
                </div>
                <p className="text-[11.5px] mt-0.5" style={{ color: '#6B7280' }}>
                  {formatDateTime(p.paidAt || p.createdAt)}{ref ? ` · Ref ${ref}` : ''}
                </p>
                {p.description && <p className="text-[12px] mt-1" style={{ color: '#374151' }}>📝 {p.description}</p>}
              </li>
            );
          })}
        </ul>
      )}

      <PaymentRequests booking={booking} due={due} canManage={canRecord} refreshKey={booking.advancePaid}
        onChanged={() => { load(); onChanged?.(); }} />

      {open && (
        <RecordPaymentModal open={open} onClose={() => setOpen(false)} booking={booking} due={due}
          onRecorded={() => { load(); onChanged?.(); }} />
      )}
    </Card>
  );
}
