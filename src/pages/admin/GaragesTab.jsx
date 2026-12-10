import { useState, useEffect, useCallback, useMemo } from 'react';
import { Warehouse, Check, X } from 'lucide-react';
import Button from '../../components/ui/Button';
import Badge from '../../components/ui/Badge';
import Alert from '../../components/ui/Alert';
import SearchInput from '../../components/ui/SearchInput';
import LoadingState from '../../components/ui/LoadingState';
import PlaceInput from '../../components/booking/PlaceInput';
import { useToast } from '../../hooks/useToast';
import { cityService } from '../../services/cityService';

/**
 * Masters → Garages
 *
 * Where each city's cars start and end. A booking made "Garage to Garage" is
 * charged for the km from this garage to the pickup and from the drop back to
 * it, on top of the trip — the backend measures both legs when it quotes.
 * A city with no garage can still take point-to-point bookings; garage to
 * garage is refused there until one is set.
 *
 * PATCH /admin/cities/:id { garageAddress } — the backend finds the address on
 * the map; null clears it.
 */
function GarageRow({ city, onSaved }) {
  const [address, setAddress] = useState(city.garageAddress || '');
  const [saving, setSaving] = useState(false);
  const toast = useToast();
  const dirty = (address || '').trim() !== (city.garageAddress || '');

  const save = async (value) => {
    setSaving(true);
    try {
      const res = await cityService.update(city.id, { garageAddress: value ? value.trim() : null });
      onSaved(res?.city || { ...city, garageAddress: value || null });
      toast.success(value ? `Garage saved for ${city.name}` : `Garage removed for ${city.name}`);
      if (!value) setAddress('');
    } catch (e) {
      toast.error(e?.message || 'Could not save the garage');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-xl border p-4" style={{ borderColor: '#E5E7EB', background: '#fff' }}>
      <div className="flex items-center justify-between gap-3 mb-2">
        <div className="min-w-0">
          <p className="font-bold text-sm" style={{ color: '#111827' }}>{city.name}</p>
          <p className="text-xs" style={{ color: '#6B7280' }}>{city.state}</p>
        </div>
        {city.garageAddress
          ? <Badge tone="green">Garage to garage available</Badge>
          : <Badge tone="amber">No garage set</Badge>}
      </div>
      <div className="flex gap-2 items-start">
        <div className="flex-1 min-w-0">
          <PlaceInput value={address} onChange={setAddress} placeholder="Search the garage address…" />
        </div>
        <Button size="sm" icon={Check} loading={saving} disabled={!dirty || !address.trim()} onClick={() => save(address)}>Save</Button>
        {city.garageAddress && (
          <Button size="sm" variant="secondary" icon={X} disabled={saving} onClick={() => save(null)}>Remove</Button>
        )}
      </div>
      {city.garageLat != null && city.garageAddress && (
        <p className="text-[11px] mt-1.5" style={{ color: '#9CA3AF' }}>
          On the map at {Number(city.garageLat).toFixed(5)}, {Number(city.garageLng).toFixed(5)}
        </p>
      )}
    </div>
  );
}

export default function GaragesTab() {
  const [cities, setCities] = useState(null);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      const list = await cityService.list();
      setCities((list || []).filter((c) => c.isActive !== false).sort((a, b) => a.name.localeCompare(b.name)));
    } catch (e) {
      setError(e?.message || 'Could not load cities');
      setCities([]);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (cities || []).filter((c) => !t || `${c.name} ${c.state}`.toLowerCase().includes(t));
  }, [cities, q]);

  if (cities === null) return <LoadingState label="Loading cities…" />;

  const withGarage = cities.filter((c) => c.garageAddress).length;
  return (
    <div className="space-y-4">
      <Alert type="info">
        <strong><Warehouse size={14} className="inline mr-1" />Garage to garage</strong> bookings are charged from the city's garage to the pickup,
        through the trip, and from the drop back to the garage. Set the garage for each city where you offer it. {withGarage} of {cities.length} cities have one.
      </Alert>
      {error && <Alert type="error">{error}</Alert>}
      <SearchInput value={q} onChange={setQ} placeholder="Search cities…" style={{ maxWidth: 320 }} />
      <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(420px, 1fr))' }}>
        {shown.map((c) => (
          <GarageRow key={c.id} city={c} onSaved={(row) => setCities((all) => all.map((x) => (x.id === c.id ? { ...x, ...row } : x)))} />
        ))}
      </div>
    </div>
  );
}
