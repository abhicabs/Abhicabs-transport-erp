import { useCallback, useEffect, useState } from 'react';
import { Link2, QrCode, Copy, Send, MessageCircle, Pencil, XCircle, ExternalLink } from 'lucide-react';
import Button from '../ui/Button';
import Modal from '../ui/Modal';
import FormField from '../ui/FormField';
import Input from '../ui/Input';
import Select from '../ui/Select';
import Textarea from '../ui/Textarea';
import Alert from '../ui/Alert';
import { apiClient } from '../../services/apiClient';
import { adminPaymentsService } from '../../services';
import { useToast } from '../../hooks/useToast';
import { formatCurrency, formatDateTime } from '../../utils/formatters';

/**
 * Ask the customer to pay — a Razorpay payment link or a UPI QR, for the full
 * balance or a part amount the admin types — and keep track of what was sent.
 *
 *   POST /admin/payments/bookings/:id/link  { purpose, amount?, description?, notifyBySms, notifyByEmail, sendWhatsApp, expiresInHours }
 *   POST /admin/payments/bookings/:id/qr    { purpose, amount?, description?, sendWhatsApp, expiresInHours }
 *   GET  /admin/payments/bookings/:id/collections   links & QRs on the booking
 *   POST /admin/payments/:paymentId/cancel | /resend | /whatsapp
 *
 * "Change amount": a Razorpay link's amount is fixed once created, so the
 * unpaid link is CANCELLED and a new one sent for the new amount. Both open at
 * once would let the customer pay twice. The backend caps any amount at what
 * the booking still owes.
 *
 * When the customer pays, Razorpay's webhook records it — it then shows under
 * Payments with everything else, and the receipt includes it.
 */

const VALIDITY = [
  { value: '24', label: '24 hours' },
  { value: '72', label: '3 days' },
  { value: '168', label: '7 days' },
  { value: '720', label: '30 days' },
];

const LIVE = ['CREATED', 'AUTHORISED', 'PARTIALLY_PAID'];

function requestState(p) {
  if (p.status === 'CAPTURED') return { label: 'Paid', bg: '#F0FDF4', fg: '#15803D' };
  if (p.status === 'PARTIALLY_PAID') return { label: 'Part paid', bg: '#F0FDF4', fg: '#15803D' };
  if (p.status === 'CANCELLED') return { label: 'Cancelled', bg: '#F3F4F6', fg: '#6B7280' };
  if (p.expired || p.status === 'EXPIRED') return { label: 'Expired', bg: '#F3F4F6', fg: '#6B7280' };
  if (LIVE.includes(p.status)) return { label: 'Awaiting payment', bg: '#FFFBEB', fg: '#92400E' };
  return { label: p.status, bg: '#F3F4F6', fg: '#6B7280' };
}

function SendRequestModal({ open, onClose, booking, due, replacing, onSent }) {
  const toast = useToast();
  const [f, setF] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [key, setKey] = useState('');

  useEffect(() => {
    if (!open) return;
    const partAmount = replacing ? Number(replacing.amount) : null;
    setF({
      kind: replacing ? (replacing.collectionType === 'QR' ? 'QR' : 'LINK') : 'LINK',
      howMuch: replacing && partAmount < due - 0.009 ? 'PART' : 'FULL',
      amount: partAmount != null ? String(partAmount) : '',
      sms: true, email: true, whatsapp: true,
      validity: '72',
      note: replacing?.description || '',
    });
    setErr(''); setResult(null);
    setKey(`req-${booking.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  }, [open, replacing, due, booking.id]);

  if (!f) return null;
  // Closing after something was sent refreshes the booking's payment lists.
  const close = () => { if (result || replacing) onSent(); onClose(); };
  const set = (k, v) => { setErr(''); setF((s) => ({ ...s, [k]: v })); };
  const amount = f.howMuch === 'FULL' ? due : Number(f.amount);
  const isLink = f.kind === 'LINK';

  const submit = async () => {
    setErr('');
    if (!(amount > 0)) { setErr('Enter the amount to ask for.'); return; }
    if (amount > due + 0.009) { setErr(`Only ${formatCurrency(due)} is due on this booking.`); return; }
    // Ledger purpose: before the trip it is an advance (or the FULL fare if
    // nothing is paid and this covers all of it); afterwards, the balance.
    const afterTrip = ['ARRIVED', 'COMPLETED'].includes(booking.status);
    const nothingPaid = Number(booking.advancePaid || 0) <= 0.009;
    const fare = Number(booking.finalFare ?? booking.estimatedFare ?? 0);
    const purpose = afterTrip ? 'BALANCE' : nothingPaid && amount >= fare - 0.009 ? 'FULL' : 'ADVANCE';

    setBusy(true);
    try {
      // Change amount: retire the old unpaid request first, so only one can be paid.
      if (replacing && LIVE.includes(replacing.status)) {
        await adminPaymentsService.cancelPayment(replacing.id);
      }
      const body = {
        purpose,
        // Always explicit, so the request is exactly the figure on screen.
        amount: (Math.round(amount * 100) / 100).toFixed(2),
        ...(f.note.trim() ? { description: f.note.trim() } : {}),
        sendWhatsApp: !!f.whatsapp,
        expiresInHours: Number(f.validity),
        ...(isLink ? { notifyBySms: !!f.sms, notifyByEmail: !!f.email } : {}),
      };
      const res = await apiClient.post(`/admin/payments/bookings/${booking.id}/${isLink ? 'link' : 'qr'}`, body,
        { headers: { 'Idempotency-Key': key } });
      const payment = res?.payment || res?.data?.payment || res;
      setResult({ ...payment, reused: res?.reused, whatsapp: res?.whatsapp });
      toast.success(res?.reused
        ? `An unpaid ${isLink ? 'link' : 'QR'} for this amount already exists — showing it`
        : `${isLink ? 'Payment link' : 'QR code'} for ${formatCurrency(amount)} ${replacing ? 'sent with the new amount' : 'created'}`);
      // The page refreshes when this window closes (close()), not now — a
      // refresh re-renders the booking and would take the link with it.
    } catch (e) {
      setErr(e?.message || 'Could not create the payment request');
    } finally {
      setBusy(false);
    }
  };

  const copy = async (text) => {
    try { await navigator.clipboard.writeText(text); toast.success('Copied'); } catch { toast.error('Copy failed — select and copy it'); }
  };

  return (
    <Modal open={open} onClose={close} size="sm"
      title={replacing ? 'Change payment request amount' : 'Send payment link / QR'}
      footer={result
        ? <Button size="sm" onClick={close}>Done</Button>
        : <>
            <Button variant="secondary" size="sm" onClick={onClose} disabled={busy}>Cancel</Button>
            <Button size="sm" icon={Send} loading={busy} onClick={submit}>
              {replacing ? 'Cancel old & send new' : isLink ? 'Create & send link' : 'Create QR'}{amount > 0 ? ` · ${formatCurrency(amount)}` : ''}
            </Button>
          </>}>
      {result ? (
        <div className="space-y-3">
          <Alert type="success">
            {isLink ? 'Payment link' : 'UPI QR'} for <strong>{formatCurrency(Number(result.amount))}</strong> is ready
            {result.whatsapp?.sent ? ' and was sent on WhatsApp' : ''}{isLink && (f.sms || f.email) && !result.reused ? '. Razorpay is sending it by ' + [f.sms && 'SMS', f.email && 'email'].filter(Boolean).join(' and ') : ''}.
          </Alert>
          {result.collectionType === 'QR' && result.shareUrl && (
            <div className="text-center">
              <img src={result.shareUrl} alt="UPI QR code" style={{ width: 220, height: 220, objectFit: 'contain', margin: '0 auto', border: '1px solid #E5E7EB', borderRadius: 12 }} />
              <p className="text-xs mt-1" style={{ color: '#6B7280' }}>Show this to the customer, or send it to them.</p>
            </div>
          )}
          {result.shareUrl && (
            <div className="flex gap-2">
              <Input readOnly value={result.shareUrl} onFocus={(e) => e.target.select()} />
              <Button size="sm" variant="secondary" icon={Copy} onClick={() => copy(result.shareUrl)}>Copy</Button>
            </div>
          )}
          {result.whatsappUrl && !result.whatsapp?.sent && (
            <a href={result.whatsappUrl} target="_blank" rel="noreferrer">
              <Button size="sm" variant="secondary" icon={MessageCircle} className="w-full">Open in WhatsApp to send</Button>
            </a>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {replacing && (
            <Alert type="info">
              A link's amount can't be changed once sent. The unpaid {formatCurrency(Number(replacing.amount))} request will be cancelled and a new one sent, so the customer can't pay both.
            </Alert>
          )}
          <div className="grid grid-cols-2 gap-2">
            {[['LINK', Link2, 'Razorpay link', 'Customer pays on a Razorpay page (UPI, card, netbanking)'],
              ['QR', QrCode, 'UPI QR code', 'Customer scans with any UPI app']].map(([k, Icon, t, d]) => (
              <button key={k} type="button" onClick={() => set('kind', k)} disabled={!!replacing}
                className="text-left rounded-lg border p-2.5"
                style={{ borderColor: f.kind === k ? '#F59E0B' : '#E5E7EB', background: f.kind === k ? '#FFFBEB' : '#fff', opacity: replacing && f.kind !== k ? 0.5 : 1 }}>
                <p className="text-sm font-bold flex items-center gap-1.5" style={{ color: '#111827' }}><Icon size={14} />{t}</p>
                <p className="text-[11px] mt-0.5" style={{ color: '#6B7280' }}>{d}</p>
              </button>
            ))}
          </div>

          <FormField label="Amount">
            <div className="space-y-2">
              <label className="flex items-center gap-2 text-sm cursor-pointer">
                <input type="radio" checked={f.howMuch === 'FULL'} onChange={() => set('howMuch', 'FULL')} />
                Full balance due — <strong>{formatCurrency(due)}</strong>
              </label>
              <label className="flex items-center gap-2 text-sm cursor-pointer">
                <input type="radio" checked={f.howMuch === 'PART'} onChange={() => set('howMuch', 'PART')} />
                Part payment
              </label>
              {f.howMuch === 'PART' && (
                <Input type="number" min="1" step="0.01" value={f.amount} placeholder={`Up to ${due}`} autoFocus
                  onChange={(e) => set('amount', e.target.value)} />
              )}
            </div>
          </FormField>

          <FormField label="Send to the customer" hint={`${booking.guestName || 'Customer'} · ${booking.guestPhone || booking.customer?.user?.phone || 'no phone on file'}`}>
            <div className="flex flex-wrap gap-x-4 gap-y-1.5">
              {isLink && <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={f.sms} onChange={(e) => set('sms', e.target.checked)} />SMS</label>}
              {isLink && <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={f.email} onChange={(e) => set('email', e.target.checked)} />Email</label>}
              <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={f.whatsapp} onChange={(e) => set('whatsapp', e.target.checked)} />WhatsApp</label>
            </div>
          </FormField>

          <div className="grid grid-cols-2 gap-3">
            <FormField label="Valid for">
              <Select value={f.validity} onChange={(e) => set('validity', e.target.value)} options={VALIDITY} searchable={false} />
            </FormField>
          </div>

          <FormField label="Message to the customer (optional)" hint="Shown on the payment page.">
            <Textarea rows={2} maxLength={500} value={f.note} onChange={(e) => set('note', e.target.value)}
              placeholder="e.g. Advance for your Mysuru trip on 12 Dec" />
          </FormField>

          {err && <Alert type="error">{err}</Alert>}
        </div>
      )}
    </Modal>
  );
}

/** The booking's links & QRs, newest first, with what can still be done to each. */
export default function PaymentRequests({ booking, due, canManage, refreshKey, onChanged }) {
  const toast = useToast();
  const [items, setItems] = useState(null);
  const [modal, setModal] = useState(null); // { replacing } | null
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await adminPaymentsService.getCollections(booking.id);
      const list = res?.items || res?.data?.items || [];
      setItems([...list].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)));
    } catch { setItems([]); }
  }, [booking.id]);
  useEffect(() => { load(); }, [load, refreshKey]);

  const act = async (p, fn, done) => {
    setBusyId(p.id);
    try { await fn(); toast.success(done); load(); onChanged?.(); }
    catch (e) { toast.error(e?.message || 'Failed'); }
    finally { setBusyId(null); }
  };

  const payable = !['ATTEMPTED', 'CANCELLED'].includes(booking.status) && due > 0.009;

  return (
    <div className="mt-4 pt-3" style={{ borderTop: '1px solid #F3F4F6' }}>
      <div className="flex items-center justify-between mb-2">
        <p className="text-xs font-bold uppercase tracking-wide" style={{ color: '#6B7280' }}>Payment requests</p>
        {canManage && payable && (
          <Button size="sm" variant="secondary" icon={Link2} onClick={() => setModal({ replacing: null })}>Send link / QR</Button>
        )}
      </div>
      {items === null ? (
        <p className="text-xs" style={{ color: '#9CA3AF' }}>Loading…</p>
      ) : items.length === 0 ? (
        <p className="text-xs" style={{ color: '#6B7280' }}>No payment link or QR sent yet.</p>
      ) : (
        <ul className="space-y-2">
          {items.map((p) => {
            const st = requestState(p);
            const live = LIVE.includes(p.status) && !p.expired;
            return (
              <li key={p.id} className="rounded-lg border p-2.5" style={{ borderColor: '#F3F4F6' }}>
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-bold" style={{ color: '#1F2937' }}>
                    {p.collectionType === 'QR' ? <QrCode size={13} className="inline mr-1" /> : <Link2 size={13} className="inline mr-1" />}
                    {formatCurrency(Number(p.amount))}
                    <span className="text-xs font-semibold ml-1.5" style={{ color: '#6B7280' }}>
                      {p.collectionType === 'QR' ? 'UPI QR' : 'Payment link'} · sent {formatDateTime(p.createdAt)}
                    </span>
                  </p>
                  <span className="text-[10.5px] font-bold px-1.5 py-0.5 rounded" style={{ background: st.bg, color: st.fg }}>{st.label}</span>
                </div>
                {live && p.expiresAt && <p className="text-[11px] mt-0.5" style={{ color: '#6B7280' }}>Valid till {formatDateTime(p.expiresAt)}</p>}
                {p.description && <p className="text-[12px] mt-0.5" style={{ color: '#374151' }}>{p.description}</p>}
                {live && canManage && (
                  <div className="flex flex-wrap gap-1.5 mt-2">
                    {p.shareUrl && (
                      <Button size="sm" variant="ghost" icon={Copy}
                        onClick={async () => { try { await navigator.clipboard.writeText(p.shareUrl); toast.success('Copied'); } catch { toast.error('Copy failed'); } }}>Copy</Button>
                    )}
                    {p.shareUrl && (
                      <a href={p.shareUrl} target="_blank" rel="noreferrer"><Button size="sm" variant="ghost" icon={ExternalLink}>Open</Button></a>
                    )}
                    {p.whatsappUrl && (
                      <a href={p.whatsappUrl} target="_blank" rel="noreferrer"><Button size="sm" variant="ghost" icon={MessageCircle}>WhatsApp</Button></a>
                    )}
                    {p.collectionType !== 'QR' && (
                      <Button size="sm" variant="ghost" icon={Send} loading={busyId === p.id}
                        onClick={() => act(p, () => adminPaymentsService.resendPayment(p.id, 'sms'), 'Link sent again by SMS')}>Resend SMS</Button>
                    )}
                    <Button size="sm" variant="ghost" icon={Pencil} onClick={() => setModal({ replacing: p })}>Change amount</Button>
                    <Button size="sm" variant="ghost" icon={XCircle} loading={busyId === p.id}
                      onClick={() => { if (window.confirm(`Cancel this ${formatCurrency(Number(p.amount))} request? The customer will no longer be able to pay with it.`)) act(p, () => adminPaymentsService.cancelPayment(p.id), 'Payment request cancelled'); }}>
                      Cancel
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {modal && (
        <SendRequestModal open onClose={() => setModal(null)} booking={booking} due={due}
          replacing={modal.replacing} onSent={() => { load(); onChanged?.(); }} />
      )}
    </div>
  );
}
