/**
 * src/pages/admin/Dispatch.jsx
 *
 * FIX: board.data?.vehicles?.vehicles was always [] because the backend's
 * dispatch.service.board() returns:
 *   { pending: { count, bookings }, live: { count, trips }, vehicles: { count, available } }
 * The key is `available`, not `vehicles`. Changed line:
 *   board.data?.vehicles?.vehicles  →  board.data?.vehicles?.available
 */
import { Fragment, useState, useCallback, useEffect, useRef } from 'react';
import { Truck, Radio, AlertCircle, User, RefreshCw, UserPlus, ChevronDown, PlusCircle } from 'lucide-react';
import PageHeader   from '../../components/ui/PageHeader';
import Card         from '../../components/ui/Card';
import Select       from '../../components/ui/Select';
import Input        from '../../components/ui/Input';
import FormField    from '../../components/ui/FormField';
import Button       from '../../components/ui/Button';
import StatusBadge  from '../../components/ui/StatusBadge';
import EmptyState   from '../../components/ui/EmptyState';
import LoadingState from '../../components/ui/LoadingState';
import ErrorState   from '../../components/ui/ErrorState';
import Badge        from '../../components/ui/Badge';
import VehicleFormDrawer from '../../components/vehicle/VehicleFormDrawer';
import { useApi }   from '../../hooks/useApi';
import { useToast } from '../../hooks/useToast';
import { useAdminRealtimeContext } from '../../context/AdminRealtimeContext';
import { apiClient } from '../../services/apiClient';
import { dispatchService } from '../../services/dispatchService';
import { bookingOpsService } from '../../services/bookingOpsService';
import { vehicleService } from '../../services';
import { vehicleCatalogService } from '../../services/vehicleCatalogService';
import { sameClass, canonicalClass, alignClasses, fareChoiceError } from '../../utils/vehicleClass';
import { announceBookingChange, onBookingChange } from '../../utils/bookingSync';
import FareChoice, { DEFAULT_FARE_CHOICE } from '../../components/booking/FareChoice';
import { approveTemporaryDriver } from '../../services/compatService';

// Giving a hired driver a car that is already in the fleet needs the newer
// backend (the current one refuses with "vehicle already on the fleet").
const ALLOW_FLEET_VEHICLE_FOR_HIRE = false;
import { formatCurrency, formatDateTime, titleCase } from '../../utils/formatters';

function addr(val) {
  if (!val) return '—';
  if (typeof val === 'string') return val;
  return val.address || val.formattedAddress || '—';
}

export default function Dispatch() {
  const toast = useToast();
  const { lastBookingEventId, unassignedSoon = [], refreshUnassigned } = useAdminRealtimeContext();
  const urgentById = new Map(unassignedSoon.map((u) => [u.id, u]));
  const timeLeft = (m) => (m <= 0 ? `${Math.abs(m)} min late` : m < 60 ? `in ${m} min` : `in ${Math.floor(m / 60)} h ${m % 60 ? `${m % 60} min` : ''}`.trim());

  const [assignments, setAssignments] = useState({});
  const [assigning,   setAssigning]   = useState({});
  const [suggestions, setSuggestions] = useState({}); // bookingId -> { loading, items, error }

  // Manual entry mode — per-booking toggle between dropdown & free-text
  const [manualMode, setManualMode] = useState({});
  const [manualData, setManualData] = useState({});
  const [addingTemp, setAddingTemp] = useState({});

  const setManualField = (bookingId, key, value) =>
    setManualData((p) => ({ ...p, [bookingId]: { ...p[bookingId], [key]: value } }));

  const toggleManual = (bookingId) => {
    setManualMode((p) => ({ ...p, [bookingId]: !p[bookingId] }));
  };

  const board = useApi(() => apiClient.get('/admin/dispatch/board'), []);

  // ALL verified drivers — every page, not just the first 100.
  const driversApi = useApi(async () => {
    const all = [];
    let page = 1, totalPages = 1;
    do {
      const res = await apiClient.get('/admin/drivers', { params: { kycStatus: 'VERIFIED', limit: 100, page } });
      all.push(...(res?.data ?? res?.items ?? []));
      totalPages = res?.meta?.totalPages ?? res?.pagination?.totalPages ?? 1;
      page += 1;
    } while (page <= totalPages && page <= 20);
    return { data: all };
  }, []);

  // Available vehicles straight from the fleet. The board's own vehicle list
  // is cached by the backend for up to a minute, so a vehicle whose class was
  // just corrected under Vehicles kept showing its old class here. Falls back
  // to the board list if the fleet can't be read (no vehicle permission).
  const [fleetTick, setFleetTick] = useState(0);
  const fleetApi = useApi(async () => {
    try {
      const all = await vehicleService.listAll();
      return all.filter((v) => v.isActive !== false && v.status === 'AVAILABLE');
    } catch { return null; }
  }, [fleetTick]);

  // Vehicle classes from the catalogue (for the manual-entry dropdown and to
  // spell classes the way bookings / rate cards do).
  const catalogueApi = useApi(() => vehicleCatalogService.classOptions({ includeInactive: true }), []);
  const classOptions  = catalogueApi.data || [];
  const catalogueKeys = classOptions.map((o) => o.value);

  const refreshAll = () => { board.refetch(); driversApi.refetch(); setFleetTick((t) => t + 1); refreshUnassigned?.(); };

  // A booking changed elsewhere (the booking page, another tab, another staff
  // member via the socket) — reload the board so it never shows a stale class,
  // fare or assignment. Debounced: one change can fire several events.
  const refreshAllRef = useRef(refreshAll);
  refreshAllRef.current = refreshAll;
  useEffect(() => {
    let timer = null;
    const off = onBookingChange(() => {
      clearTimeout(timer);
      timer = setTimeout(() => refreshAllRef.current(), 400);
    });
    return () => { off(); clearTimeout(timer); };
  }, []);

  // What each class would cost per booking (for the fare choice), fetched the
  // first time a different-class vehicle is picked for that booking.
  const [classQuotes, setClassQuotes] = useState({});
  const loadQuotes = useCallback((bookingId) => {
    if (!bookingId || classQuotes[bookingId]) return;
    setClassQuotes((p) => ({ ...p, [bookingId]: { loading: true, options: [] } }));
    apiClient.get(`/admin/bookings/${bookingId}/vehicle-options`)
      .then((r) => setClassQuotes((p) => ({ ...p, [bookingId]: { options: r?.options || [] } })))
      .catch(() => setClassQuotes((p) => ({ ...p, [bookingId]: { options: [], failed: true } })));
  }, [classQuotes]);
  const quotedFareFor = (bookingId, cls) => {
    const q = classQuotes[bookingId];
    if (!q || q.loading || q.failed) return undefined; // unknown
    const o = q.options.find((x) => sameClass(x.vehicleClass, cls));
    return o ? Number(o.total) : null;               // null = no rate card
  };

  useEffect(() => {
    if (!lastBookingEventId) return;
    board.refetch();
    setFleetTick((t) => t + 1);
  }, [lastBookingEventId]);

  const pendingBookings = board.data?.pending?.bookings || [];
  const liveTrips       = board.data?.live?.trips || [];

  // Upcoming bookings first, soonest pickup at the top. The backend returns
  // the queue oldest-pickup-first, so bookings whose pickup time had already
  // passed sat above the ones dispatch actually has to act on next. Those
  // past-pickup bookings now go below, most recent first, under their own
  // divider — still visible, never hidden.
  const pickupMs = (b) => {
    const t = new Date(b.pickupAt).getTime();
    return Number.isNaN(t) ? Infinity : t;
  };
  const nowMs = Date.now();
  const upcomingPending = pendingBookings
    .filter((b) => pickupMs(b) >= nowMs)
    .sort((a, b) => pickupMs(a) - pickupMs(b));
  const pastPending = pendingBookings
    .filter((b) => pickupMs(b) < nowMs)
    .sort((a, b) => pickupMs(b) - pickupMs(a));
  const orderedPending = [...upcomingPending, ...pastPending];
  const firstPastId = pastPending[0]?.id;

  // FIXED: backend returns `available`, not `vehicles`, inside the vehicles object
  // dispatch.service.board() → { vehicles: { count, available: [...] } }
  const availableVehicles = fleetApi.data ?? board.data?.vehicles?.available ?? [];

  const allDrivers    = driversApi.data?.items ?? driversApi.data?.data ?? [];
  const sortedDrivers = [...allDrivers].sort((a, b) => {
    if (a.isOnline && !b.isOnline) return -1;
    if (!a.isOnline && b.isOnline) return 1;
    return 0;
  });

  const assignedVehicleIds = new Set(
    Object.values(assignments).filter((a) => a.done).map((a) => a.vehicleId)
  );
  const assignedDriverIds = new Set(
    Object.values(assignments).filter((a) => a.done && a.driverId).map((a) => a.driverId)
  );

  // Create a temporary driver + vehicle via backend, then auto-assign
  const addAndAssign = useCallback(async (bookingId) => {
    const m = manualData[bookingId] || {};
    if (!m.driverName?.trim()) { toast.error('Enter driver name'); return; }
    if (!m.mobile?.trim()) { toast.error('Enter mobile number'); return; }

    // The hired driver can bring their OWN car (type its number) or drive one
    // that is already in the fleet (pick it).
    const useFleet = m.vehicleSource === 'fleet';
    const fleetVehicle = useFleet ? availableVehicles.find((v) => v.id === m.fleetVehicleId) : null;
    if (useFleet && !fleetVehicle) { toast.error('Select a fleet vehicle'); return; }
    if (!useFleet && !m.vehicleNumber?.trim()) { toast.error('Enter vehicle number'); return; }

    const booking = pendingBookings.find((b) => b.id === bookingId);
    const vehicleClass = useFleet
      ? fleetVehicle.vehicleClass
      : (m.vehicleClass?.trim() || canonicalClass(booking?.vehicleClass, catalogueKeys) || '');
    if (!vehicleClass) { toast.error('Select a vehicle class'); return; }

    setAddingTemp((p) => ({ ...p, [bookingId]: true }));
    try {
      const res = await apiClient.post('/admin/temporary-drivers', {
        name: m.driverName.trim(),
        mobile: m.mobile.trim(),
        ...(useFleet
          ? { vehicleId: fleetVehicle.id }
          : { vehicleNumber: m.vehicleNumber.trim(), vehicleClass }),
      });
      const tempDriver = res?.data?.driver || res?.driver || res?.data || {};
      const vehicleId = tempDriver.vehicle?.id;
      const driverId = tempDriver.userId;

      if (!vehicleId) throw new Error('Temporary driver created but no vehicle ID returned');
      // Let them into the driver app straight away (the backend saves hires as KYC Pending).
      await approveTemporaryDriver(driverId);

      const aligned = await alignClasses({
        booking,
        vehicle: { id: vehicleId, vehicleClass: tempDriver.vehicle?.vehicleClass || vehicleClass },
        catalogueKeys,
      });
      if (aligned.bookingChangedTo) toast.success(`Booking changed to ${titleCase(aligned.bookingChangedTo)} — fare re-quoted`);

      await apiClient.post(`/admin/dispatch/bookings/${bookingId}/assign`, {
        vehicleId,
        ...(driverId ? { driverId } : {}),
      });

      setAssignments((p) => ({ ...p, [bookingId]: { vehicleId, driverId, done: true } }));
      announceBookingChange(bookingId);
      toast.success(`${m.driverName.trim()} (${useFleet ? fleetVehicle.registrationNumber : m.vehicleNumber.trim()}) added and assigned`);
      setTimeout(refreshAll, 800);
    } catch (e) {
      toast.error(e.message || 'Failed to add driver');
    } finally {
      setAddingTemp((p) => ({ ...p, [bookingId]: false }));
    }
  }, [manualData, pendingBookings, toast, refreshAll, catalogueKeys, availableVehicles]);

  // ── Add a brand-new vehicle to the fleet without leaving Dispatch ──
  // `target` is the assignment key to pre-select it on (a booking id, or
  // `reassign-<id>` for a live trip), or null from the page header.
  const [vehicleDrawer, setVehicleDrawer] = useState({ open: false, target: null });
  const createdVehicleRef = useRef(null);
  const openNewVehicle = (target = null) => { createdVehicleRef.current = null; setVehicleDrawer({ open: true, target }); };
  const createVehicle = async (values) => {
    const result = await vehicleService.create(values);
    const vehicle = result?.vehicle || result;
    createdVehicleRef.current = vehicle;
    toast.success(`${vehicle?.registrationNumber || 'Vehicle'} added to the fleet`);
    return vehicle; // VehicleFormDrawer uploads documents against this id
  };
  // Called once the drawer has finished (vehicle saved + any uploads).
  const closeNewVehicle = () => {
    const created = createdVehicleRef.current;
    const target = vehicleDrawer.target;
    setVehicleDrawer({ open: false, target: null });
    if (!created?.id) return;
    setFleetTick((t) => t + 1);
    if (target && target.startsWith('manual-')) {
      const bookingId = target.slice('manual-'.length);
      setManualData((p) => ({ ...p, [bookingId]: { ...p[bookingId], vehicleSource: 'fleet', fleetVehicleId: created.id } }));
    } else if (target) {
      setAssignments((p) => ({ ...p, [target]: { ...p[target], vehicleId: created.id } }));
    }
  };

  // Every free vehicle is offered — nothing is locked to the booking's class.
  // Same-class vehicles (compared ignoring case / spaces / hyphens) come
  // first; any other class can still be picked, and the booking is moved to
  // that class (fare re-quoted) when you press Assign.
  function vehiclesForBooking(booking) {
    return availableVehicles
      .filter((v) => !assignedVehicleIds.has(v.id))
      .map((v) => ({ ...v, _match: !booking.vehicleClass || sameClass(v.vehicleClass, booking.vehicleClass) }))
      .sort((a, b) => (b._match - a._match)
        || String(a.registrationNumber || '').localeCompare(String(b.registrationNumber || '')));
  }

  const vehicleLabel = (v) =>
    [v.registrationNumber, v.makeModel, titleCase(v.vehicleClass || ''), v.seatingCapacity ? `${v.seatingCapacity} seats` : null]
      .filter(Boolean).join(' · ') + (v._match ? '' : '  (different class)');

  // Who will actually get the trip in their driver app. With no driver picked,
  // the backend gives it to the driver who drives that vehicle; if the vehicle
  // has none, the trip reaches NO driver app and staff would have to move it
  // along by hand (Mark En Route, Start Trip…).
  const driverNote = (vehicleId, driverId) => {
    if (!vehicleId || driverId) return null;
    const own = sortedDrivers.find((d) => d.assignedVehicleId === vehicleId);
    return own ? (
      <p className="text-xs" style={{ color: '#15803D' }}>
        Driver: <strong>{own.user?.name}</strong> (drives this vehicle) — the trip will appear in their app.
      </p>
    ) : (
      <p className="text-xs rounded-lg px-3 py-2" style={{ backgroundColor: '#FEF2F2', border: '1px solid #FECACA', color: '#B91C1C' }}>
        This vehicle has no driver. Pick one above — otherwise the trip won't appear in any driver app and you'll have to update its status yourself.
      </p>
    );
  };

  // Warning + fare choice under the vehicle select when the pick is another class.
  // `key` is the assignments key (booking id, or reassign-<id>).
  const isOtherClass = (booking, vehicleId) => {
    const v = availableVehicles.find((x) => x.id === vehicleId);
    return !!(v && booking?.vehicleClass && !sameClass(v.vehicleClass, booking.vehicleClass));
  };
  const classChangeNote = (booking, vehicleId, key = booking.id) => {
    const v = availableVehicles.find((x) => x.id === vehicleId);
    if (!isOtherClass(booking, vehicleId)) return null;
    return (
      <div className="space-y-2">
        <p className="text-xs rounded-lg px-3 py-2" style={{ backgroundColor: '#FFFBEB', border: '1px solid #FDE68A', color: '#92400E' }}>
          Booking is <strong>{titleCase(booking.vehicleClass)}</strong>, this vehicle is <strong>{titleCase(v.vehicleClass)}</strong>.
          Assigning will change the booking to {titleCase(v.vehicleClass)}.
        </p>
        <FareChoice
          value={assignments[key]?.fare || DEFAULT_FARE_CHOICE}
          onChange={(fare) => setAssignments((p) => ({ ...p, [key]: { ...p[key], fare } }))}
          newClass={titleCase(v.vehicleClass)}
          currentFare={booking.estimatedFare != null ? Number(booking.estimatedFare) : null}
          quotedFare={quotedFareFor(booking.id, v.vehicleClass)}
        />
      </div>
    );
  };

  function driversForBooking() {
    return sortedDrivers.filter((d) => !assignedDriverIds.has(d.userId));
  }

  const setField = (bookingId, key, value) => {
    // Fetch per-class fares for the fare choice the first time a vehicle is picked.
    if (key === 'vehicleId' && value) loadQuotes(String(bookingId).replace(/^reassign-/, ''));
    setAssignments((p) => ({
      ...p,
      [bookingId]: { ...p[bookingId], [key]: value, ...(key === 'vehicleId' ? { fare: DEFAULT_FARE_CHOICE } : {}) },
    }));
  };

  const assign = useCallback(async (bookingId) => {
    const a = assignments[bookingId];
    if (!a?.vehicleId) { toast.error('Select a vehicle before assigning.'); return; }
    const bookingRow = pendingBookings.find((b) => b.id === bookingId);
    const fare = isOtherClass(bookingRow, a.vehicleId) ? (a.fare || DEFAULT_FARE_CHOICE) : null;
    const fareErr = fareChoiceError(fare);
    if (fareErr) { toast.error(fareErr); return; }
    setAssigning((p) => ({ ...p, [bookingId]: true }));
    try {
      const aligned = await alignClasses({
        booking: bookingRow,
        vehicle: availableVehicles.find((v) => v.id === a.vehicleId),
        catalogueKeys,
        fare,
      });
      if (aligned.bookingChangedTo) {
        toast.success(`Booking changed to ${titleCase(aligned.bookingChangedTo)} — ${fare?.fareMode === 'keep' ? 'fare kept' : fare?.fareMode === 'custom' ? 'fare set' : 'fare re-quoted'}`);
        announceBookingChange(bookingId);
      }

      // No driver picked: send the vehicle's own driver. Without a driver on the
      // assignment the trip never appears in any driver app, and staff end up
      // pressing Mark En Route / Start Trip for them.
      const driverId = a.driverId || sortedDrivers.find((d) => d.assignedVehicleId === a.vehicleId)?.userId || null;
      await apiClient.post(`/admin/dispatch/bookings/${bookingId}/assign`, {
        vehicleId: a.vehicleId,
        ...(driverId ? { driverId } : {}),
      });
      setAssignments((p) => ({ ...p, [bookingId]: { ...p[bookingId], driverId, done: true } }));
      announceBookingChange(bookingId);
      const vehicle = availableVehicles.find((v) => v.id === a.vehicleId);
      const driver  = sortedDrivers.find((d) => d.userId === driverId);
      toast.success(
        `${vehicle?.registrationNumber || 'Vehicle'} assigned` +
        (driver ? ` to ${driver.user?.name}` : '')
      );
      setTimeout(refreshAll, 800);
    } catch (e) {
      toast.error(e.message || 'Assignment failed');
    } finally {
      setAssigning((p) => ({ ...p, [bookingId]: false }));
    }
  }, [assignments, availableVehicles, sortedDrivers, toast, refreshAll, pendingBookings, catalogueKeys]);

  const reassign = useCallback(async (bookingId) => {
    const a = assignments[`reassign-${bookingId}`];
    if (!a?.vehicleId && !a?.driverId) {
      toast.error('Select a new vehicle or driver to reassign.');
      return;
    }
    setAssigning((p) => ({ ...p, [`reassign-${bookingId}`]: true }));
    try {
      // The backend's reassign requires a vehicleId (assignSchema). When the
      // dispatcher is only swapping the DRIVER, reuse the booking's current
      // vehicle so the request validates instead of failing with a 400.
      let vehicleId = a.vehicleId || null;
      if (vehicleId) {
        const trip = liveTrips.find((t) => t.id === bookingId);
        const fare = isOtherClass(trip, vehicleId) ? (a.fare || DEFAULT_FARE_CHOICE) : null;
        const fareErr = fareChoiceError(fare);
        if (fareErr) {
          toast.error(fareErr);
          setAssigning((p) => ({ ...p, [`reassign-${bookingId}`]: false }));
          return;
        }
        const aligned = await alignClasses({
          booking: trip,
          vehicle: availableVehicles.find((v) => v.id === vehicleId),
          catalogueKeys,
          fare,
        });
        if (aligned.bookingChangedTo) {
          toast.success(`Booking changed to ${titleCase(aligned.bookingChangedTo)} — ${fare?.fareMode === 'keep' ? 'fare kept' : fare?.fareMode === 'custom' ? 'fare set' : 'fare re-quoted'}`);
          announceBookingChange(bookingId);
        }
      }
      if (!vehicleId) {
        const alloc = await dispatchService.allocation(bookingId);
        vehicleId = alloc?.allocation?.vehicleId ?? alloc?.vehicleId ?? null;
        if (!vehicleId) {
          toast.error('Select a vehicle to reassign.');
          setAssigning((p) => ({ ...p, [`reassign-${bookingId}`]: false }));
          return;
        }
      }
      // "Keep current driver" must be sent explicitly: the backend writes the new
      // assignment with no driver otherwise, and the trip vanishes from the
      // driver's app. A new vehicle brings its own driver if it has one.
      const currentAlloc = liveTrips.find((t) => t.id === bookingId)?.allocations?.[0];
      const vehicleChanged = currentAlloc?.vehicleId && vehicleId !== currentAlloc.vehicleId;
      const driverId = a.driverId
        || (vehicleChanged ? sortedDrivers.find((d) => d.assignedVehicleId === vehicleId)?.userId : null)
        || currentAlloc?.driverId
        || null;
      await apiClient.patch(`/admin/dispatch/bookings/${bookingId}/reassign`, {
        vehicleId,
        ...(driverId ? { driverId } : {}),
      });
      setAssignments((p) => ({ ...p, [`reassign-${bookingId}`]: { ...p[`reassign-${bookingId}`], done: true } }));
      announceBookingChange(bookingId);
      toast.success('Booking reassigned successfully');
      setTimeout(refreshAll, 800);
    } catch (e) {
      toast.error(e.message || 'Reassignment failed');
    } finally {
      setAssigning((p) => ({ ...p, [`reassign-${bookingId}`]: false }));
    }
  }, [assignments, toast, refreshAll, liveTrips, availableVehicles, catalogueKeys, sortedDrivers]);

  // Read-only suggestions — nearest available, matching-class vehicle+driver.
  // Built entirely from existing endpoints (no backend change):
  //   1. availableVehicles + sortedDrivers — already loaded on this page
  //   2. GET /admin/bookings/:id            — pickupLat/pickupLng
  //   3. GET /admin/location/nearby         — live driver distances (Redis GEO)
  // This NEVER assigns anything by itself; it only fills the Vehicle/Driver
  // selects below so the Admin can review and confirm with the Assign button.
  // There is deliberately no auto-assign action anywhere in this screen.
  const suggestDrivers = useCallback(async (bookingId) => {
    setSuggestions((p) => ({ ...p, [bookingId]: { loading: true, items: [], error: null } }));
    try {
      const booking = pendingBookings.find((b) => b.id === bookingId);
      const candidateVehicles = booking ? vehiclesForBooking(booking) : [];

      // Vehicle -> assigned driver, from the drivers list already fetched
      // for this page (GET /admin/drivers).
      const driverByVehicleId = new Map(
        sortedDrivers
          .filter((d) => d.assignedVehicleId)
          .map((d) => [d.assignedVehicleId, d])
      );

      // Distance ranking is best-effort: needs pickup coordinates and a live
      // Redis GEO position for the driver. Either can legitimately be
      // missing (no ping yet, Redis down) — that just means "distance
      // unknown", never a reason to fail the whole suggestion list.
      let distanceByDriverId = new Map();
      try {
        const detail = await bookingOpsService.getOne(bookingId);
        const bk = detail?.data?.booking || detail?.booking || detail?.data || null;
        const lat = bk?.pickupLat, lng = bk?.pickupLng;
        if (lat != null && lng != null) {
          const nearby = await dispatchService.nearbyDrivers(Number(lat), Number(lng), { radiusKm: 25, limit: 50 });
          const list = nearby?.data?.drivers || nearby?.drivers || [];
          distanceByDriverId = new Map(list.map((d) => [d.driverId, d.distanceKm]));
        }
      } catch (_) {
        // Live location unavailable — suggestions still work, just unranked.
      }

      const items = candidateVehicles.map((v) => {
        const driver = driverByVehicleId.get(v.id) || null;
        const distanceKm = driver ? distanceByDriverId.get(driver.userId) : undefined;
        return {
          vehicleId: v.id,
          vehicleType: v.vehicleClass,
          classMatch: v._match,
          registrationNumber: v.registrationNumber,
          driverId: driver?.userId || null,
          driverName: driver?.user?.name || null,
          distanceKm: typeof distanceKm === 'number' ? Number(distanceKm.toFixed(2)) : null,
          locationUnavailable: !!driver && typeof distanceKm !== 'number',
          recommended: false,
        };
      });

      items.sort((a, b) => {
        if (a.classMatch !== b.classMatch) return a.classMatch ? -1 : 1;
        if (a.distanceKm == null && b.distanceKm == null) return 0;
        if (a.distanceKm == null) return 1;
        if (b.distanceKm == null) return -1;
        return a.distanceKm - b.distanceKm;
      });
      if (items.length && items[0].distanceKm != null && items[0].classMatch) items[0].recommended = true;

      setSuggestions((p) => ({ ...p, [bookingId]: { loading: false, items, error: null } }));
      if (items.length === 0) toast.error('No vehicles are free right now.');
    } catch (e) {
      setSuggestions((p) => ({ ...p, [bookingId]: { loading: false, items: [], error: e.message || 'Could not load suggestions' } }));
      toast.error(e.message || 'Could not load driver suggestions');
    }
  }, [pendingBookings, sortedDrivers, toast]);

  // Selecting a suggestion only fills the form fields — it is still the
  // Admin who has to press "Assign" to actually commit it.
  const applySuggestion = useCallback((bookingId, s) => {
    setField(bookingId, 'vehicleId', s.vehicleId);
    if (s.driverId) setField(bookingId, 'driverId', s.driverId);
  }, []);

  if (board.status === 'loading') return <LoadingState label="Loading dispatch board…" />;
  if (board.status === 'error')   return <ErrorState message={board.error?.message} onRetry={board.refetch} />;

  return (
    <div>
      <PageHeader
        title="Dispatch Board"
        description="Assign vehicles and drivers to bookings — select from fleet or enter a temporary driver manually."
        actions={
          <div className="flex items-center gap-3">
            {availableVehicles.length > 0 && (
              <Badge tone="green">{availableVehicles.length} vehicle{availableVehicles.length > 1 ? 's' : ''} available</Badge>
            )}
            {liveTrips.length > 0 && (
              <Badge tone="blue">{liveTrips.length} live trip{liveTrips.length > 1 ? 's' : ''}</Badge>
            )}
            <Button size="sm" variant="secondary" icon={PlusCircle} onClick={() => openNewVehicle(null)}>Add vehicle</Button>
            <button onClick={refreshAll}
              className="text-xs font-medium flex items-center gap-1" style={{ color: '#3B65DB' }}>
              <RefreshCw size={12} /> Refresh
            </button>
          </div>
        }
      />

      {unassignedSoon.length > 0 && (
        <div className="rounded-xl px-4 py-3 mb-4" style={{ backgroundColor: '#FEF2F2', border: '1px solid #FECACA' }}>
          <p className="text-sm font-semibold flex items-center gap-2" style={{ color: '#B91C1C' }}>
            <AlertCircle size={16} /> {unassignedSoon.length} trip{unassignedSoon.length > 1 ? 's' : ''} picking up within 3 hours still need{unassignedSoon.length > 1 ? '' : 's'} a vehicle or driver
          </p>
          <div className="mt-2 flex flex-col gap-1">
            {unassignedSoon.slice(0, 8).map((u) => (
              <div key={u.id} className="text-xs flex flex-wrap gap-x-2" style={{ color: '#7F1D1D' }}>
                <span className="font-mono font-semibold">{u.bookingNumber}</span>
                <span>· pickup {timeLeft(u.minutesToPickup)} ({formatDateTime(u.pickupAt)})</span>
                <span>· {u.needsConfirmation ? 'not confirmed yet' : u.missing === 'DRIVER' ? `no driver (vehicle ${u.vehicleNumber || 'assigned'})` : 'no vehicle or driver'}</span>
                <span>· {u.customerName}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {availableVehicles.length === 0 && pendingBookings.length > 0 && (
        <div className="flex items-start gap-3 rounded-xl px-4 py-3 mb-4"
          style={{ backgroundColor: '#FEF3C7', border: '1px solid #FCD34D' }}>
          <AlertCircle size={16} style={{ color: '#92400E', marginTop: 1, flexShrink: 0 }} />
          <div>
            <p className="text-sm font-semibold" style={{ color: '#92400E' }}>No vehicles currently available</p>
            <p className="text-xs mt-0.5" style={{ color: '#B45309' }}>
              All vehicles are on trips or inactive. Reassign a live trip's vehicle below once one frees up.
            </p>
          </div>
        </div>
      )}

      {pendingBookings.length === 0 && liveTrips.length === 0 ? (
        <Card>
          <EmptyState icon={Radio} title="Dispatch queue is clear"
            description="No pending bookings need assignment right now." />
        </Card>
      ) : (
        <div className="space-y-3">
          {orderedPending.map((b) => {
            const a               = assignments[b.id] || {};
            const matchingVehicles = vehiclesForBooking(b);
            const availableDrivers = driversForBooking();
            const isDone          = a.done;

            return (
              <Fragment key={b.id}>
              {b.id === firstPastId && (
                <div className="flex items-center gap-3 mt-4 mb-2">
                  <div style={{ flex: 1, height: 1, backgroundColor: '#E5E7EB' }} />
                  <span className="text-xs font-semibold" style={{ color: '#B45309' }}>
                    PICKUP TIME PASSED — STILL UNASSIGNED
                  </span>
                  <div style={{ flex: 1, height: 1, backgroundColor: '#E5E7EB' }} />
                </div>
              )}
              <Card>
                <div className="flex flex-col gap-3">
                  <div className="flex items-start justify-between gap-2 flex-wrap">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-1 flex-wrap">
                        <p className="font-semibold text-sm" style={{ color: '#1F2937' }}>
                          {b.customer?.user?.name || 'Unknown customer'}
                        </p>
                        <StatusBadge status={isDone ? 'ALLOCATED' : b.status} />
                        <span className="font-mono text-xs" style={{ color: '#9CA3AF' }}>{b.bookingNumber}</span>
                        {!isDone && urgentById.has(b.id) && (
                          <Badge tone="red">⏰ Pickup {timeLeft(urgentById.get(b.id).minutesToPickup)}</Badge>
                        )}
                      </div>
                      <p className="text-sm" style={{ color: '#6B7280' }}>
                        {addr(b.pickupAddress)} → {addr(b.dropAddress)}
                      </p>
                      <div className="flex items-center gap-2 mt-1 text-xs flex-wrap" style={{ color: '#6B7280' }}>
                        <span>{titleCase(b.vehicleClass || '—')}</span>
                        <span style={{ color: '#D1D5DB' }}>·</span>
                        <span>{b.tripType?.replace('_', ' ')}</span>
                        <span style={{ color: '#D1D5DB' }}>·</span>
                        <span className="font-semibold" style={{ color: '#1F2937' }}>{formatCurrency(b.estimatedFare)}</span>
                        <span style={{ color: '#D1D5DB' }}>·</span>
                        <span>{formatDateTime(b.pickupAt)}</span>
                        {b.customer?.user?.phone && (
                          <><span style={{ color: '#D1D5DB' }}>·</span><span>{b.customer.user.phone}</span></>
                        )}
                      </div>
                    </div>
                  </div>

                  {isDone ? (
                    <div className="flex items-center gap-2 rounded-lg px-3 py-2"
                      style={{ backgroundColor: '#f0fdf4', border: '1px solid #bbf7d0' }}>
                      <Truck size={15} style={{ color: '#16a34a' }} />
                      <span className="text-sm font-semibold" style={{ color: '#16a34a' }}>Assigned successfully</span>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {suggestions[b.id]?.items?.length > 0 && (
                        <div className="rounded-lg px-3 py-2" style={{ backgroundColor: '#F5F7FF', border: '1px solid #DCE3FB' }}>
                          <p className="text-xs font-semibold mb-1.5" style={{ color: '#3B65DB' }}>Suggested drivers</p>
                          <div className="flex flex-col gap-1">
                            {suggestions[b.id].items.map((s) => (
                              <button
                                key={s.vehicleId}
                                type="button"
                                onClick={() => applySuggestion(b.id, s)}
                                className="flex items-center justify-between gap-2 text-xs rounded-md px-2 py-1.5 text-left"
                                style={{ backgroundColor: '#fff', border: '1px solid #E5E7EB' }}
                              >
                                <span className="flex items-center gap-2">
                                  <span className="font-medium" style={{ color: '#1F2937' }}>
                                    {s.driverName || 'Vehicle only (no driver assigned)'}
                                  </span>
                                  <span style={{ color: '#9CA3AF' }}>{s.registrationNumber} · {titleCase(s.vehicleType || '')}</span>
                                  {!s.classMatch && <Badge tone="amber">Other class</Badge>}
                                </span>
                                <span className="flex items-center gap-2 flex-shrink-0">
                                  <span style={{ color: '#6B7280' }}>
                                    {s.distanceKm != null ? `${s.distanceKm} KM away` : 'Location unavailable'}
                                  </span>
                                  {s.recommended && <Badge tone="green">Recommended</Badge>}
                                </span>
                              </button>
                            ))}
                          </div>
                          <p className="text-[11px] mt-1.5" style={{ color: '#6B7280' }}>
                            These are suggestions only — nothing is assigned until you select one below and click Assign.
                          </p>
                        </div>
                      )}
                      {/* ── Mode toggle ── */}
                      <div className="flex items-center gap-2 mb-1">
                        <button type="button" onClick={() => toggleManual(b.id)}
                          className="flex items-center gap-1.5 text-xs font-bold"
                          style={{
                            padding: '6px 14px', borderRadius: 10, cursor: 'pointer',
                            border: manualMode[b.id] ? '1.5px solid #3B82F6' : '1.5px solid #FFC107',
                            backgroundColor: manualMode[b.id] ? '#EFF6FF' : '#FFFBEB',
                            color: manualMode[b.id] ? '#1D4ED8' : '#92400E',
                            boxShadow: manualMode[b.id] ? 'none' : '0 1px 4px rgba(255,193,7,0.25)',
                            transition: 'all 0.15s ease',
                          }}>
                          {manualMode[b.id]
                            ? <><ChevronDown size={12} /> Select from fleet</>
                            : <><UserPlus size={12} /> Enter driver manually</>}
                        </button>
                        {manualMode[b.id] && <Badge tone="blue">Temporary hire</Badge>}
                      </div>

                      {manualMode[b.id] ? (
                        /* ── Manual entry mode ── */
                        <>
                          <div className="grid grid-cols-2 gap-2">
                            <FormField label="Driver name" required style={{ margin: 0 }}>
                              <Input value={manualData[b.id]?.driverName || ''}
                                onChange={(e) => setManualField(b.id, 'driverName', e.target.value)}
                                placeholder="Ramesh Kumar" />
                            </FormField>
                            <FormField label="Mobile number" required style={{ margin: 0 }}>
                              <Input value={manualData[b.id]?.mobile || ''}
                                onChange={(e) => setManualField(b.id, 'mobile', e.target.value)}
                                placeholder="9876543210" />
                            </FormField>
                          </div>
                          {ALLOW_FLEET_VEHICLE_FOR_HIRE && <div className="flex items-center gap-2">
                            <span className="text-xs font-semibold" style={{ color: '#6B7280' }}>Vehicle:</span>
                            {[['new', 'Their own car (enter number)'], ['fleet', 'Fleet vehicle']].map(([k, label]) => {
                              const active = (manualData[b.id]?.vehicleSource || 'new') === k;
                              return (
                                <button key={k} type="button" onClick={() => setManualField(b.id, 'vehicleSource', k)}
                                  className="text-xs font-semibold rounded-full px-3 py-1 border"
                                  style={{ backgroundColor: active ? '#1F2937' : '#fff', color: active ? '#fff' : '#374151', borderColor: active ? '#1F2937' : '#E5E7EB' }}>
                                  {label}
                                </button>
                              );
                            })}
                          </div>}
                          {ALLOW_FLEET_VEHICLE_FOR_HIRE && manualData[b.id]?.vehicleSource === 'fleet' ? (
                            <div className="flex gap-2 items-end">
                              <FormField label="Fleet vehicle" required style={{ margin: 0, flex: 1 }}
                                hint={matchingVehicles.length === 0 ? 'No free vehicles — add one with New vehicle.' : undefined}>
                                <Select
                                  value={manualData[b.id]?.fleetVehicleId || ''}
                                  placeholder="Select a vehicle"
                                  onChange={(e) => setManualField(b.id, 'fleetVehicleId', e.target.value)}
                                  options={matchingVehicles.map((v) => ({ value: v.id, label: vehicleLabel(v) }))}
                                />
                              </FormField>
                              <Button size="sm" variant="secondary" icon={PlusCircle} onClick={() => openNewVehicle(`manual-${b.id}`)}>New vehicle</Button>
                            </div>
                          ) : (
                          <div className="grid grid-cols-2 gap-2">
                            <FormField label="Vehicle number" required style={{ margin: 0 }}>
                              <Input value={manualData[b.id]?.vehicleNumber || ''}
                                onChange={(e) => setManualField(b.id, 'vehicleNumber', e.target.value)}
                                placeholder="KA 01 AB 1234" />
                            </FormField>
                            <FormField label="Vehicle class" style={{ margin: 0 }}
                              hint={b.vehicleClass ? `Booking: ${titleCase(b.vehicleClass)}` : ''}>
                              <Select
                                value={manualData[b.id]?.vehicleClass || canonicalClass(b.vehicleClass, catalogueKeys) || ''}
                                onChange={(e) => setManualField(b.id, 'vehicleClass', e.target.value)}
                                placeholder="Select vehicle class"
                                options={classOptions.map((o) => ({ value: o.value, label: o.label && o.label !== o.value ? `${o.label} (${o.value})` : o.value }))}
                              />
                            </FormField>
                          </div>
                          )}
                          <div className="flex justify-end">
                            <Button size="sm" icon={UserPlus} loading={addingTemp[b.id]}
                              onClick={() => addAndAssign(b.id)}>
                              Add Driver & Assign
                            </Button>
                          </div>
                        </>
                      ) : (
                        /* ── Dropdown selection mode ── */
                        <>
                          <div className="flex gap-2 items-center">
                            <Truck size={15} style={{ color: '#6B7280', flexShrink: 0 }} />
                            {matchingVehicles.length === 0 ? (
                              <div className="flex-1 rounded-lg px-3 py-2 text-xs"
                                style={{ backgroundColor: '#FEF9C3', border: '1px solid #FDE047', color: '#854D0E' }}>
                                No vehicles available
                              </div>
                            ) : (
                              <Select
                                value={a.vehicleId || ''}
                                placeholder={(() => {
                                  const same = matchingVehicles.filter((v) => v._match).length;
                                  const other = matchingVehicles.length - same;
                                  return `Vehicle — ${same} ${titleCase(b.vehicleClass || '')}${other ? ` · ${other} other class` : ''}`;
                                })()}
                                onChange={(e) => setField(b.id, 'vehicleId', e.target.value)}
                                options={matchingVehicles.map((v) => ({ value: v.id, label: vehicleLabel(v) }))}
                              />
                            )}
                            <Button size="sm" variant="secondary" icon={PlusCircle} onClick={() => openNewVehicle(b.id)}>New vehicle</Button>
                          </div>
                          {classChangeNote(b, a.vehicleId)}

                          <div className="flex gap-2 items-center">
                            <User size={15} style={{ color: '#6B7280', flexShrink: 0 }} />
                            <Select
                              value={a.driverId || ''}
                              placeholder={
                                availableDrivers.length === 0
                                  ? 'No verified drivers available'
                                  : `Driver (optional) — ${availableDrivers.filter((d) => d.isOnline).length} online · ${availableDrivers.filter((d) => !d.isOnline).length} offline`
                              }
                              onChange={(e) => setField(b.id, 'driverId', e.target.value || undefined)}
                              options={[
                                { value: '', label: "Vehicle's own driver (automatic)" },
                                ...availableDrivers.map((d) => ({
                                  value: d.userId,
                                  label: `${d.user?.name}${d.isOnline ? ' 🟢 Online' : ' ⚪ Offline'} · ${d.user?.phone || ''}`,
                                })),
                              ]}
                            />
                          </div>
                          {driverNote(a.vehicleId, a.driverId)}

                          <div className="flex gap-2 justify-end">
                            <Button size="sm" variant="secondary"
                              loading={suggestions[b.id]?.loading}
                              onClick={() => suggestDrivers(b.id)}>
                              Suggest drivers
                            </Button>
                            <Button size="sm"
                              disabled={!a.vehicleId}
                              loading={assigning[b.id]}
                              onClick={() => assign(b.id)}>
                              Assign
                            </Button>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </Card>
              </Fragment>
            );
          })}

          {liveTrips.length > 0 && (
            <>
              <div className="flex items-center gap-3 mt-4 mb-2">
                <div style={{ flex: 1, height: 1, backgroundColor: '#E5E7EB' }} />
                <span className="text-xs font-semibold" style={{ color: '#6B7280' }}>
                  LIVE TRIPS — REASSIGN IF NEEDED
                </span>
                <div style={{ flex: 1, height: 1, backgroundColor: '#E5E7EB' }} />
              </div>

              {liveTrips.map((t) => {
                const aKey         = `reassign-${t.id}`;
                const a            = assignments[aKey] || {};
                const isDone       = a.done;
                const currentAlloc = t.allocations?.[0];
                const currentDriver  = currentAlloc?.driver?.user;
                const currentVehicle = currentAlloc?.vehicle;
                const matchingVehicles = vehiclesForBooking(t);
                const availableDrivers = driversForBooking().filter(
                  (d) => d.userId !== currentAlloc?.driverId
                );

                return (
                  <Card key={t.id} style={{ borderLeft: '3px solid #3B65DB' }}>
                    <div className="flex flex-col gap-3">
                      <div>
                        <div className="flex items-center gap-2 mb-1 flex-wrap">
                          <p className="font-semibold text-sm" style={{ color: '#1F2937' }}>
                            {t.customer?.user?.name || 'Unknown customer'}
                          </p>
                          <StatusBadge status={t.status} />
                          <span className="font-mono text-xs" style={{ color: '#9CA3AF' }}>{t.bookingNumber}</span>
                          {!isDone && urgentById.has(t.id) && (
                            <Badge tone="red">⏰ No driver · pickup {timeLeft(urgentById.get(t.id).minutesToPickup)}</Badge>
                          )}
                        </div>
                        <p className="text-sm" style={{ color: '#6B7280' }}>
                          {addr(t.pickupAddress)} → {addr(t.dropAddress)}
                        </p>
                        <div className="flex items-center gap-3 mt-2 text-xs flex-wrap">
                          {currentVehicle && (
                            <span className="flex items-center gap-1" style={{ color: '#374151' }}>
                              <Truck size={11} />
                              <strong>{currentVehicle.registrationNumber}</strong> {currentVehicle.makeModel}
                            </span>
                          )}
                          {currentDriver && (
                            <span className="flex items-center gap-1" style={{ color: '#374151' }}>
                              <User size={11} />
                              <strong>{currentDriver.name}</strong> {currentDriver.phone}
                            </span>
                          )}
                        </div>
                      </div>

                      {isDone ? (
                        <div className="flex items-center gap-2 rounded-lg px-3 py-2"
                          style={{ backgroundColor: '#f0fdf4', border: '1px solid #bbf7d0' }}>
                          <Truck size={15} style={{ color: '#16a34a' }} />
                          <span className="text-sm font-semibold" style={{ color: '#16a34a' }}>Reassigned successfully</span>
                        </div>
                      ) : (
                        <div className="flex flex-col gap-2">
                          <p className="text-xs font-semibold" style={{ color: '#6B7280' }}>
                            Reassign to a different driver or vehicle:
                          </p>
                          <div className="flex gap-2 items-center">
                            <Truck size={15} style={{ color: '#6B7280', flexShrink: 0 }} />
                            <Select
                              value={a.vehicleId || ''}
                              placeholder={matchingVehicles.length > 0
                                ? `New vehicle (${matchingVehicles.length} available) — optional`
                                : 'No other vehicles available'}
                              onChange={(e) => setField(aKey, 'vehicleId', e.target.value || undefined)}
                              options={[
                                { value: '', label: 'Keep current vehicle' },
                                ...matchingVehicles.map((v) => ({ value: v.id, label: vehicleLabel(v) })),
                              ]}
                            />
                            <Button size="sm" variant="secondary" icon={PlusCircle} onClick={() => openNewVehicle(aKey)}>New vehicle</Button>
                          </div>
                          {classChangeNote(t, a.vehicleId, `reassign-${t.id}`)}
                          <div className="flex gap-2 items-center">
                            <User size={15} style={{ color: '#6B7280', flexShrink: 0 }} />
                            <Select
                              value={a.driverId || ''}
                              placeholder={availableDrivers.length > 0
                                ? `New driver (${availableDrivers.filter((d) => d.isOnline).length} online)`
                                : 'No other drivers available'}
                              onChange={(e) => setField(aKey, 'driverId', e.target.value || undefined)}
                              options={[
                                { value: '', label: 'Keep current driver' },
                                ...availableDrivers.map((d) => ({
                                  value: d.userId,
                                  label: `${d.user?.name}${d.isOnline ? ' 🟢 Online' : ' ⚪ Offline'} · ${d.user?.phone || ''}`,
                                })),
                              ]}
                            />
                          </div>
                          <div className="flex justify-end">
                            <Button size="sm" variant="secondary"
                              disabled={!a.vehicleId && !a.driverId}
                              loading={assigning[aKey]}
                              onClick={() => reassign(t.id)}>
                              Reassign
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>
                  </Card>
                );
              })}
            </>
          )}
        </div>
      )}
      <VehicleFormDrawer open={vehicleDrawer.open} onClose={closeNewVehicle} initial={null} onSubmit={createVehicle} />
    </div>
  );
}