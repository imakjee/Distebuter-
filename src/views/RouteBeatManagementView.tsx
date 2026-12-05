import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Calendar,
  ChevronDown,
  ChevronUp,
  Compass,
  MapPin,
  Plus,
  RefreshCw,
  Route,
  Search,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api.ts';
import { useAuth } from '../context/AuthContext.tsx';
import { formatNumber, formatPKR } from '../lib/pk-validators.ts';

interface Beat {
  id: string;
  code: string;
  name: string;
  description: string | null;
  marketCluster: string | null;
  status: string;
  branchId: string | null;
  territoryId: string;
  territoryName: string;
  territoryCode: string;
  city: string;
  routeCount: number;
}

interface RouteItem {
  id: string;
  routeCode: string;
  routeName: string;
  visitDay: string;
  salesmanId: string;
  salesmanCode: string;
  salesmanName: string;
  salesmanPhone: string;
  territoryId: string | null;
  territoryName: string;
  territoryCity: string;
  beatId: string | null;
  beatName: string;
  beatCode: string;
  targetCalls: number;
  customerStopCount: number;
  estimatedDistanceKm: number;
  estimatedDurationMinutes: number;
  isActive: boolean;
}

interface CustomerStop {
  id?: string;
  customerId: string;
  shopName: string;
  ownerName?: string;
  phone?: string;
  address?: string;
  currentBalance?: string;
  stopSequence: number;
  expectedDurationMinutes: number;
}

const DAYS_OF_WEEK = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'] as const;

export function RouteBeatManagementView() {
  const { erpUser, companyBranches, can } = useAuth();

  const [activeTab, setActiveTab] = useState<'analytics' | 'beats' | 'routes' | 'schedules' | 'visits'>('analytics');
  const [loading, setLoading] = useState(false);
  const [msg, setMsg] = useState<{ text: string; type: 'success' | 'error' } | null>(null);

  // Core Data
  const [beatsList, setBeatsList] = useState<Beat[]>([]);
  const [routesList, setRoutesList] = useState<RouteItem[]>([]);
  const [territoriesSummary, setTerritoriesSummary] = useState<any[]>([]);
  const [salesmenList, setSalesmenList] = useState<any[]>([]);
  const [customersList, setCustomersList] = useState<any[]>([]);

  // Analytics tab state
  const [analyticsDate, setAnalyticsDate] = useState<string>(new Date().toISOString().slice(0, 10));
  const [analyticsSalesmanId, setAnalyticsSalesmanId] = useState<string>('');
  const [plannedVsActual, setPlannedVsActual] = useState<any>(null);
  const [salesmanLeaderboard, setSalesmanLeaderboard] = useState<any[]>([]);

  // Schedules tab state
  const [schedulesMonth, setSchedulesMonth] = useState<string>(new Date().toISOString().slice(0, 7));
  const [schedulesList, setSchedulesList] = useState<any[]>([]);
  const [scheduleStatusFilter, setScheduleStatusFilter] = useState<string>('');

  // Visits tab state
  const [visitsList, setVisitsList] = useState<any[]>([]);
  const [activityLogs, setActivityLogs] = useState<any[]>([]);
  const [visitOutcomeFilter, setVisitOutcomeFilter] = useState<string>('');
  const [visitDateFilter, setVisitDateFilter] = useState<string>(new Date().toISOString().slice(0, 10));

  // Modals
  const [openBeatModal, setOpenBeatModal] = useState(false);
  const [beatForm, setBeatForm] = useState({
    code: '',
    name: '',
    territoryId: '',
    branchId: '',
    marketCluster: '',
    description: '',
  });

  const [openRouteModal, setOpenRouteModal] = useState(false);
  const [editingRouteId, setEditingRouteId] = useState<string | null>(null);
  const [routeForm, setRouteForm] = useState({
    routeName: '',
    routeCode: '',
    salesmanId: '',
    beatId: '',
    territoryId: '',
    visitDay: 'MONDAY',
    targetCalls: 10,
    estimatedDistanceKm: 15,
    estimatedDurationMinutes: 120,
    customerStops: [] as CustomerStop[],
  });

  const [customerSearchQuery, setCustomerSearchQuery] = useState('');

  // Mobile API simulator modal
  const [openMobileSim, setOpenMobileSim] = useState(false);
  const [simSalesmanId, setSimSalesmanId] = useState('');
  const [simCustomerId, setSimCustomerId] = useState('');
  const [simRouteId, setSimRouteId] = useState('');
  const [simLat, setSimLat] = useState('31.5204');
  const [simLng, setSimLng] = useState('74.3587');
  const [simOutcome, setSimOutcome] = useState('ORDER_BOOKED');
  const [simNonProdReason, setSimNonProdReason] = useState('SHOP_CLOSED');
  const [simActiveVisit, setSimActiveVisit] = useState<any>(null);
  const [simOrderAmount, setSimOrderAmount] = useState('25000');
  const [simResult, setSimResult] = useState<any>(null);

  // Load initial reference data
  const loadReferenceData = async () => {
    try {
      const [b, r, t, sm, c] = await Promise.all([
        apiFetch<Beat[]>('/api/v1/beats'),
        apiFetch<RouteItem[]>('/api/v1/routes'),
        apiFetch<any[]>('/api/v1/territories-summary'),
        apiFetch<any[]>('/api/v1/salesmen'),
        apiFetch<any[]>('/api/v1/customers'),
      ]);
      setBeatsList(b);
      setRoutesList(r);
      setTerritoriesSummary(t);
      setSalesmenList(sm);
      setCustomersList(c);
      if (sm.length > 0 && !simSalesmanId) setSimSalesmanId(sm[0].id);
      if (c.length > 0 && !simCustomerId) setSimCustomerId(c[0].id);
      if (r.length > 0 && !simRouteId) setSimRouteId(r[0].id);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  // Load Planned vs Actual Analytics
  const loadAnalytics = async () => {
    setLoading(true);
    try {
      let qs = `?date=${analyticsDate}`;
      if (analyticsSalesmanId) qs += `&salesmanId=${analyticsSalesmanId}`;
      const [pva, lb] = await Promise.all([
        apiFetch<any>(`/api/v1/routes/analytics/planned-vs-actual${qs}`),
        apiFetch<any[]>(`/api/v1/routes/analytics/salesman-performance?startDate=${analyticsDate}&endDate=${analyticsDate}`),
      ]);
      setPlannedVsActual(pva);
      setSalesmanLeaderboard(lb);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setLoading(false);
    }
  };

  // Load Schedules
  const loadSchedules = async () => {
    try {
      let qs = `?month=${schedulesMonth}`;
      if (scheduleStatusFilter) qs += `&status=${scheduleStatusFilter}`;
      const s = await apiFetch<any[]>(`/api/v1/routes/schedules/list${qs}`);
      setSchedulesList(s);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  // Load Visits & Activity Breadcrumbs
  const loadVisits = async () => {
    try {
      let qs = `?date=${visitDateFilter}&limit=100`;
      if (visitOutcomeFilter) qs += `&outcome=${visitOutcomeFilter}`;
      const [v, logs] = await Promise.all([
        apiFetch<any[]>(`/api/v1/routes/visits/list${qs}`),
        apiFetch<any[]>(`/api/v1/routes/activity-logs?date=${visitDateFilter}`),
      ]);
      setVisitsList(v);
      setActivityLogs(logs);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  useEffect(() => {
    loadReferenceData();
  }, [erpUser?.companyId]);

  useEffect(() => {
    if (activeTab === 'analytics') loadAnalytics();
    else if (activeTab === 'schedules') loadSchedules();
    else if (activeTab === 'visits') loadVisits();
  }, [activeTab, analyticsDate, analyticsSalesmanId, schedulesMonth, scheduleStatusFilter, visitDateFilter, visitOutcomeFilter]);

  // Handle Beat Creation
  const handleCreateBeat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!beatForm.code || !beatForm.name || !beatForm.territoryId) {
      setMsg({ text: 'Please fill all required beat fields.', type: 'error' });
      return;
    }
    try {
      await apiFetch('/api/v1/beats', {
        method: 'POST',
        body: JSON.stringify(beatForm),
      });
      setMsg({ text: `Beat "${beatForm.name}" created successfully.`, type: 'success' });
      setOpenBeatModal(false);
      setBeatForm({ code: '', name: '', territoryId: '', branchId: '', marketCluster: '', description: '' });
      loadReferenceData();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  // Open Route Modal for New Route or Edit
  const openNewRoute = () => {
    setEditingRouteId(null);
    setRouteForm({
      routeName: '',
      routeCode: `RT-${Date.now().toString().slice(-4)}`,
      salesmanId: salesmenList[0]?.id || '',
      beatId: beatsList[0]?.id || '',
      territoryId: beatsList[0]?.territoryId || territoriesSummary[0]?.id || '',
      visitDay: 'MONDAY',
      targetCalls: 10,
      estimatedDistanceKm: 15,
      estimatedDurationMinutes: 120,
      customerStops: [],
    });
    setOpenRouteModal(true);
  };

  const openEditRoute = async (routeId: string) => {
    try {
      const details = await apiFetch<any>(`/api/v1/routes/${routeId}`);
      setEditingRouteId(routeId);
      setRouteForm({
        routeName: details.routeName,
        routeCode: details.routeCode || '',
        salesmanId: details.salesmanId,
        beatId: details.beatId || '',
        territoryId: details.territoryId || '',
        visitDay: details.visitDay,
        targetCalls: details.targetCalls || details.stops.length,
        estimatedDistanceKm: Number(details.estimatedDistanceKm || 0),
        estimatedDurationMinutes: Number(details.estimatedDurationMinutes || 0),
        customerStops: details.stops.map((s: any) => ({
          customerId: s.customerId,
          shopName: s.shopName,
          ownerName: s.ownerName,
          phone: s.phone,
          address: s.address,
          currentBalance: s.currentBalance,
          stopSequence: s.stopSequence,
          expectedDurationMinutes: s.expectedDurationMinutes,
        })),
      });
      setOpenRouteModal(true);
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  // Add customer stop to route form
  const addCustomerStop = (customer: any) => {
    if (routeForm.customerStops.some((s) => s.customerId === customer.id)) {
      setMsg({ text: 'Customer is already assigned to this route.', type: 'error' });
      return;
    }
    const nextSeq = routeForm.customerStops.length + 1;
    setRouteForm({
      ...routeForm,
      customerStops: [
        ...routeForm.customerStops,
        {
          customerId: customer.id,
          shopName: customer.shopName,
          ownerName: customer.ownerName,
          phone: customer.phone,
          address: customer.address,
          currentBalance: customer.currentBalance,
          stopSequence: nextSeq,
          expectedDurationMinutes: 15,
        },
      ],
      targetCalls: routeForm.customerStops.length + 1,
    });
  };

  const removeCustomerStop = (customerId: string) => {
    const updated = routeForm.customerStops
      .filter((s) => s.customerId !== customerId)
      .map((s, idx) => ({ ...s, stopSequence: idx + 1 }));
    setRouteForm({ ...routeForm, customerStops: updated, targetCalls: updated.length });
  };

  const moveCustomerStop = (idx: number, direction: 'up' | 'down') => {
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= routeForm.customerStops.length) return;
    const stops = [...routeForm.customerStops];
    const temp = stops[idx];
    stops[idx] = stops[targetIdx];
    stops[targetIdx] = temp;
    // update stopSequence numbers
    stops.forEach((s, i) => {
      s.stopSequence = i + 1;
    });
    setRouteForm({ ...routeForm, customerStops: stops });
  };

  // Save Route
  const handleSaveRoute = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!routeForm.routeName || !routeForm.salesmanId || !routeForm.visitDay) {
      setMsg({ text: 'Please fill all required route fields.', type: 'error' });
      return;
    }

    try {
      if (editingRouteId) {
        await apiFetch(`/api/v1/routes/${editingRouteId}`, {
          method: 'PUT',
          body: JSON.stringify({
            routeName: routeForm.routeName,
            salesmanId: routeForm.salesmanId,
            beatId: routeForm.beatId || null,
            territoryId: routeForm.territoryId || null,
            visitDay: routeForm.visitDay,
            targetCalls: routeForm.customerStops.length,
            estimatedDistanceKm: routeForm.estimatedDistanceKm,
            estimatedDurationMinutes: routeForm.estimatedDurationMinutes,
            customerStops: routeForm.customerStops,
          }),
        });
        setMsg({ text: `Route "${routeForm.routeName}" updated successfully.`, type: 'success' });
      } else {
        await apiFetch('/api/v1/routes', {
          method: 'POST',
          body: JSON.stringify({
            routeName: routeForm.routeName,
            routeCode: routeForm.routeCode,
            salesmanId: routeForm.salesmanId,
            beatId: routeForm.beatId || null,
            territoryId: routeForm.territoryId || null,
            visitDay: routeForm.visitDay,
            targetCalls: routeForm.customerStops.length,
            estimatedDistanceKm: routeForm.estimatedDistanceKm,
            estimatedDurationMinutes: routeForm.estimatedDurationMinutes,
            customerStops: routeForm.customerStops,
          }),
        });
        setMsg({ text: `Route "${routeForm.routeName}" created with ${routeForm.customerStops.length} stops.`, type: 'success' });
      }
      setOpenRouteModal(false);
      loadReferenceData();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  // Generate Monthly Schedule Batch
  const handleGenerateMonthlySchedules = async () => {
    if (!window.confirm(`Generate recurring monthly schedule batch for all active routes in ${schedulesMonth}?`)) {
      return;
    }
    setLoading(true);
    try {
      const res = await apiFetch<any>('/api/v1/routes/schedules/generate-monthly', {
        method: 'POST',
        body: JSON.stringify({ periodMonth: schedulesMonth }),
      });
      setMsg({ text: res.message, type: 'success' });
      loadSchedules();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    } finally {
      setLoading(false);
    }
  };

  // Simulator actions
  const handleSimCheckin = async () => {
    try {
      const res = await apiFetch<any>('/api/v1/mobile/salesman/checkin', {
        method: 'POST',
        body: JSON.stringify({
          idempotencyKey: `SIM-CHK-${Date.now()}`,
          salesmanId: simSalesmanId,
          customerId: simCustomerId,
          routeId: simRouteId || null,
          gpsLat: parseFloat(simLat),
          gpsLng: parseFloat(simLng),
          batteryLevel: 88,
          isMockGps: false,
          visitOutcome: simOutcome,
          notes: 'Mobile check-in via ERP Beat & Route Console',
        }),
      });
      setSimActiveVisit(res.visit);
      setSimResult(res);
      setMsg({ text: `GPS Check-in successful at stop. Active visit ID: ${res.visit.id.slice(0, 8)}`, type: 'success' });
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  const handleSimCheckout = async () => {
    if (!simActiveVisit) {
      setMsg({ text: 'No active visit found. Please check in first.', type: 'error' });
      return;
    }
    try {
      const isProd = simOutcome === 'ORDER_BOOKED' || simOutcome === 'PAYMENT_COLLECTED';
      const res = await apiFetch<any>('/api/v1/mobile/salesman/checkout', {
        method: 'POST',
        body: JSON.stringify({
          visitId: simActiveVisit.id,
          gpsLat: parseFloat(simLat) + 0.0005,
          gpsLng: parseFloat(simLng) + 0.0005,
          visitOutcome: simOutcome,
          isProductive: isProd,
          nonProductiveReason: isProd ? null : simNonProdReason,
          orderTotal: isProd ? parseFloat(simOrderAmount) : 0,
          batteryLevel: 82,
          notes: `Check-out recorded (${isProd ? 'Productive call' : simNonProdReason})`,
        }),
      });
      setSimActiveVisit(null);
      setSimResult(res);
      setMsg({ text: `Check-out recorded successfully. Duration: ${res.durationSeconds}s.`, type: 'success' });
      loadAnalytics();
      loadVisits();
    } catch (err: any) {
      setMsg({ text: err.message, type: 'error' });
    }
  };

  // Filter customers for stop addition
  const filteredCustomersForModal = useMemo(() => {
    if (!customerSearchQuery.trim()) return customersList.slice(0, 15);
    const q = customerSearchQuery.toLowerCase();
    return customersList.filter(
      (c) =>
        c.shopName.toLowerCase().includes(q) ||
        c.code.toLowerCase().includes(q) ||
        (c.city && c.city.toLowerCase().includes(q))
    ).slice(0, 25);
  }, [customersList, customerSearchQuery]);

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      {/* Toast Alert */}
      {msg && (
        <div
          className={`px-4 py-3 text-sm flex items-center justify-between border ${
            msg.type === 'success'
              ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
              : 'bg-rose-50 border-rose-300 text-rose-900'
          }`}
        >
          <span>{msg.text}</span>
          <button onClick={() => setMsg(null)} className="text-slate-400 hover:text-slate-700">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Header & Controls */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-200 pb-5">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
              Sales Force Beat & Route Management
            </h1>
            <span className="text-xs px-2 py-0.5 bg-emerald-100 text-emerald-800 font-medium">
              National Field ERP
            </span>
          </div>
          <p className="text-sm text-slate-600 mt-0.5">
            Territory master, market beat clustering, customer stop sequencing, GPS tracking, and strike-rate analytics.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => setOpenMobileSim(true)}
            className="px-3 py-2 text-xs font-semibold bg-slate-900 text-white hover:bg-slate-800 flex items-center gap-1.5 transition-colors"
          >
            <Smartphone className="w-3.5 h-3.5 text-emerald-400" />
            Field GPS Simulator
          </button>

          {can('routes', 'create') && (
            <>
              <button
                onClick={() => setOpenBeatModal(true)}
                className="px-3 py-2 text-xs font-semibold bg-white border border-slate-300 text-slate-700 hover:bg-slate-50 flex items-center gap-1.5 transition-colors"
              >
                <Plus className="w-3.5 h-3.5 text-slate-500" />
                New Beat
              </button>

              <button
                onClick={openNewRoute}
                className="px-3.5 py-2 text-xs font-semibold bg-emerald-700 text-white hover:bg-emerald-800 flex items-center gap-1.5 transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                New Route
              </button>
            </>
          )}

          <button
            onClick={() => {
              loadReferenceData();
              if (activeTab === 'analytics') loadAnalytics();
              else if (activeTab === 'schedules') loadSchedules();
              else if (activeTab === 'visits') loadVisits();
            }}
            className="p-2 border border-slate-300 bg-white text-slate-600 hover:text-slate-900 transition-colors"
            title="Refresh data"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="flex border-b border-slate-200 overflow-x-auto gap-1">
        <button
          onClick={() => setActiveTab('analytics')}
          className={`px-4 py-2.5 text-xs font-semibold border-b-2 flex items-center gap-2 transition-colors whitespace-nowrap ${
            activeTab === 'analytics'
              ? 'border-emerald-700 text-emerald-800 bg-emerald-50/50'
              : 'border-transparent text-slate-600 hover:text-slate-900'
          }`}
        >
          <Activity className="w-4 h-4" />
          Route Performance & Analytics
        </button>

        <button
          onClick={() => setActiveTab('beats')}
          className={`px-4 py-2.5 text-xs font-semibold border-b-2 flex items-center gap-2 transition-colors whitespace-nowrap ${
            activeTab === 'beats'
              ? 'border-emerald-700 text-emerald-800 bg-emerald-50/50'
              : 'border-transparent text-slate-600 hover:text-slate-900'
          }`}
        >
          <MapPin className="w-4 h-4" />
          Beats & Territories ({beatsList.length})
        </button>

        <button
          onClick={() => setActiveTab('routes')}
          className={`px-4 py-2.5 text-xs font-semibold border-b-2 flex items-center gap-2 transition-colors whitespace-nowrap ${
            activeTab === 'routes'
              ? 'border-emerald-700 text-emerald-800 bg-emerald-50/50'
              : 'border-transparent text-slate-600 hover:text-slate-900'
          }`}
        >
          <Route className="w-4 h-4" />
          Daily & Weekly Routes ({routesList.length})
        </button>

        <button
          onClick={() => setActiveTab('schedules')}
          className={`px-4 py-2.5 text-xs font-semibold border-b-2 flex items-center gap-2 transition-colors whitespace-nowrap ${
            activeTab === 'schedules'
              ? 'border-emerald-700 text-emerald-800 bg-emerald-50/50'
              : 'border-transparent text-slate-600 hover:text-slate-900'
          }`}
        >
          <Calendar className="w-4 h-4" />
          Monthly Schedules
        </button>

        <button
          onClick={() => setActiveTab('visits')}
          className={`px-4 py-2.5 text-xs font-semibold border-b-2 flex items-center gap-2 transition-colors whitespace-nowrap ${
            activeTab === 'visits'
              ? 'border-emerald-700 text-emerald-800 bg-emerald-50/50'
              : 'border-transparent text-slate-600 hover:text-slate-900'
          }`}
        >
          <Compass className="w-4 h-4" />
          Live GPS Visit Audit
        </button>
      </div>

      {/* ==================================================================== */}
      {/* TAB 1: ROUTE PERFORMANCE & ANALYTICS                                 */}
      {/* ==================================================================== */}
      {activeTab === 'analytics' && (
        <div className="space-y-6">
          {/* Filters Bar */}
          <div className="bg-white p-4 border border-slate-200 flex flex-wrap items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-3">
              <div>
                <label className="block text-[11px] font-semibold text-slate-500 uppercase">Run Date (PKT)</label>
                <input
                  type="date"
                  value={analyticsDate}
                  onChange={(e) => setAnalyticsDate(e.target.value)}
                  className="mt-1 px-2.5 py-1.5 text-xs border border-slate-300 bg-slate-50 focus:bg-white"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-500 uppercase">Salesman</label>
                <select
                  value={analyticsSalesmanId}
                  onChange={(e) => setAnalyticsSalesmanId(e.target.value)}
                  className="mt-1 px-2.5 py-1.5 text-xs border border-slate-300 bg-slate-50 focus:bg-white min-w-[180px]"
                >
                  <option value="">All Salesmen</option>
                  {salesmenList.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.salesmanCode} - {s.fullName}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="text-right">
              <span className="text-xs text-slate-500">Analytics calculated in real time against Cloud SQL</span>
            </div>
          </div>

          {/* Key Metrics Grid */}
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
            <div className="bg-white p-4 border border-slate-200">
              <div className="text-[11px] uppercase tracking-wider font-semibold text-slate-500">Planned Calls</div>
              <div className="text-2xl font-bold font-mono text-slate-900 mt-1">
                {formatNumber(plannedVsActual?.totalPlannedCalls || 0)}
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">Assigned stops</div>
            </div>

            <div className="bg-white p-4 border border-slate-200">
              <div className="text-[11px] uppercase tracking-wider font-semibold text-slate-500">Actual Visits</div>
              <div className="text-2xl font-bold font-mono text-slate-900 mt-1">
                {formatNumber(plannedVsActual?.totalActualVisits || 0)}
              </div>
              <div className="text-[11px] text-emerald-700 font-semibold mt-0.5">
                {plannedVsActual?.coveragePercent || 0}% coverage
              </div>
            </div>

            <div className="bg-white p-4 border border-slate-200">
              <div className="text-[11px] uppercase tracking-wider font-semibold text-emerald-800">Productive Calls</div>
              <div className="text-2xl font-bold font-mono text-emerald-700 mt-1">
                {formatNumber(plannedVsActual?.productiveCalls || 0)}
              </div>
              <div className="text-[11px] text-emerald-700 font-semibold mt-0.5">
                {plannedVsActual?.strikeRatePercent || 0}% Strike Rate
              </div>
            </div>

            <div className="bg-white p-4 border border-slate-200">
              <div className="text-[11px] uppercase tracking-wider font-semibold text-amber-700">Non-Productive</div>
              <div className="text-2xl font-bold font-mono text-amber-700 mt-1">
                {formatNumber(plannedVsActual?.nonProductiveCalls || 0)}
              </div>
              <div className="text-[11px] text-amber-600 mt-0.5">Unproductive calls</div>
            </div>

            <div className="bg-white p-4 border border-slate-200">
              <div className="text-[11px] uppercase tracking-wider font-semibold text-rose-700">Missed Visits</div>
              <div className="text-2xl font-bold font-mono text-rose-700 mt-1">
                {formatNumber(plannedVsActual?.missedCallsCount || 0)}
              </div>
              <div className="text-[11px] text-rose-600 mt-0.5">Pending check-in</div>
            </div>

            <div className="bg-white p-4 border border-slate-200">
              <div className="text-[11px] uppercase tracking-wider font-semibold text-slate-500">Booked Value</div>
              <div className="text-lg font-bold font-mono text-emerald-800 mt-1 truncate">
                {formatPKR(plannedVsActual?.totalBookedAmount || 0)}
              </div>
              <div className="text-[11px] text-slate-500 mt-0.5">Total orders booked</div>
            </div>
          </div>

          {/* Planned vs Actual Route Breakdown & Non-Productive Reasons */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Route Progress Breakdown */}
            <div className="lg:col-span-2 bg-white border border-slate-200">
              <div className="p-4 border-b border-slate-200 flex items-center justify-between">
                <h3 className="font-semibold text-sm text-slate-900">Planned vs Actual Beat Run Breakdown</h3>
                <span className="text-xs font-mono text-slate-500">{analyticsDate}</span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                    <tr>
                      <th className="py-2.5 px-3 font-semibold">Route & Salesman</th>
                      <th className="py-2.5 px-3 font-semibold text-center">Planned</th>
                      <th className="py-2.5 px-3 font-semibold text-center">Actual</th>
                      <th className="py-2.5 px-3 font-semibold text-center">Productive</th>
                      <th className="py-2.5 px-3 font-semibold text-center">Strike %</th>
                      <th className="py-2.5 px-3 font-semibold text-right">Booked Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {plannedVsActual?.routeBreakdown && plannedVsActual.routeBreakdown.length > 0 ? (
                      plannedVsActual.routeBreakdown.map((rb: any) => (
                        <tr key={rb.scheduleId} className="hover:bg-slate-50/70">
                          <td className="py-2.5 px-3">
                            <div className="font-medium text-slate-900">{rb.routeName}</div>
                            <div className="text-[11px] text-slate-500">
                              {rb.salesmanCode} · {rb.salesmanName}
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-center font-mono font-medium">{rb.plannedCalls}</td>
                          <td className="py-2.5 px-3 text-center font-mono font-medium">{rb.actualCalls}</td>
                          <td className="py-2.5 px-3 text-center font-mono text-emerald-700 font-semibold">
                            {rb.productiveCalls}
                          </td>
                          <td className="py-2.5 px-3 text-center">
                            <span
                              className={`px-1.5 py-0.5 font-mono text-[11px] font-semibold ${
                                rb.strikeRate >= 70
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : rb.strikeRate >= 40
                                  ? 'bg-amber-100 text-amber-800'
                                  : 'bg-rose-100 text-rose-800'
                              }`}
                            >
                              {rb.strikeRate}%
                            </span>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono font-medium text-slate-900">
                            {formatPKR(rb.totalBookedAmount)}
                          </td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={6} className="py-6 text-center text-slate-400">
                          No scheduled routes for this date. Check monthly schedule or generate roster.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Non-Productive Reasons Breakdown */}
            <div className="bg-white border border-slate-200 flex flex-col">
              <div className="p-4 border-b border-slate-200">
                <h3 className="font-semibold text-sm text-slate-900">Non-Productive Call Reasons</h3>
                <p className="text-xs text-slate-500 mt-0.5">Field objections and store unavailability</p>
              </div>

              <div className="p-4 flex-1 space-y-3">
                {plannedVsActual?.nonProductiveBreakdown &&
                Object.keys(plannedVsActual.nonProductiveBreakdown).length > 0 ? (
                  Object.entries(plannedVsActual.nonProductiveBreakdown).map(([reason, count]) => (
                    <div key={reason} className="flex items-center justify-between text-xs border-b border-slate-100 pb-2">
                      <span className="font-medium text-slate-700">
                        {reason.replace(/_/g, ' ')}
                      </span>
                      <span className="font-mono font-bold bg-slate-100 text-slate-800 px-2 py-0.5">
                        {count as number} calls
                      </span>
                    </div>
                  ))
                ) : (
                  <div className="py-8 text-center text-slate-400 text-xs">
                    No non-productive calls recorded for this date.
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Missed Visits Alert Panel */}
          {plannedVsActual?.missedCustomers && plannedVsActual.missedCustomers.length > 0 && (
            <div className="bg-amber-50/70 border border-amber-200 p-4">
              <div className="flex items-center gap-2 mb-3">
                <AlertTriangle className="w-4 h-4 text-amber-700" />
                <h3 className="text-xs font-bold text-amber-900 uppercase tracking-wider">
                  Pending / Missed Visits on Schedule ({plannedVsActual.missedCustomers.length})
                </h3>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                {plannedVsActual.missedCustomers.map((mc: any) => (
                  <div key={mc.customerId} className="bg-white p-3 border border-amber-200 text-xs">
                    <div className="flex items-center justify-between font-semibold text-slate-900">
                      <span>Stop #{mc.stopSequence}: {mc.shopName}</span>
                      <span className="text-[10px] bg-amber-100 text-amber-800 px-1.5 py-0.2">Pending</span>
                    </div>
                    <div className="text-[11px] text-slate-600 mt-1">Owner: {mc.ownerName || 'N/A'} · {mc.phone || 'N/A'}</div>
                    <div className="text-[11px] text-slate-500 truncate mt-0.5">{mc.address || 'Address unlisted'}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Salesman Activity Leaderboard */}
          <div className="bg-white border border-slate-200">
            <div className="p-4 border-b border-slate-200">
              <h3 className="font-semibold text-sm text-slate-900">Sales Force Field Execution Leaderboard</h3>
              <p className="text-xs text-slate-500 mt-0.5">Real-time performance metrics and visit productivity</p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="py-2.5 px-3 font-semibold">Salesman</th>
                    <th className="py-2.5 px-3 font-semibold text-right">Daily Target</th>
                    <th className="py-2.5 px-3 font-semibold text-center">Visits</th>
                    <th className="py-2.5 px-3 font-semibold text-center">Productive</th>
                    <th className="py-2.5 px-3 font-semibold text-center">Strike Rate</th>
                    <th className="py-2.5 px-3 font-semibold text-center">Avg Time</th>
                    <th className="py-2.5 px-3 font-semibold text-right">Total Booked</th>
                    <th className="py-2.5 px-3 font-semibold text-right">Traveled</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {salesmanLeaderboard.map((sm) => (
                    <tr key={sm.salesmanId} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-3">
                        <div className="font-semibold text-slate-900">{sm.fullName}</div>
                        <div className="text-[11px] text-slate-500 font-mono">{sm.salesmanCode} · {sm.phone}</div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono text-slate-700">
                        {formatPKR(sm.dailyTarget)}
                      </td>
                      <td className="py-2.5 px-3 text-center font-mono font-medium">{sm.totalVisits}</td>
                      <td className="py-2.5 px-3 text-center font-mono text-emerald-700 font-bold">
                        {sm.productiveVisits}
                      </td>
                      <td className="py-2.5 px-3 text-center">
                        <span className="font-mono font-bold text-xs text-slate-900">{sm.strikeRatePercent}%</span>
                      </td>
                      <td className="py-2.5 px-3 text-center font-mono text-slate-600">
                        {sm.avgCallDurationMinutes} min
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-bold text-emerald-800">
                        {formatPKR(sm.totalSalesBooked)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono text-slate-700">
                        {sm.estimatedDistanceKm} km
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* TAB 2: BEATS & TERRITORIES MASTER                                    */}
      {/* ==================================================================== */}
      {activeTab === 'beats' && (
        <div className="space-y-6">
          {/* Territories Summary Cards */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {territoriesSummary.map((t) => (
              <div key={t.id} className="bg-white p-4 border border-slate-200">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-mono text-slate-500 font-bold">{t.code}</span>
                  <span className="text-[11px] bg-slate-100 text-slate-700 px-1.5 py-0.5">{t.city}</span>
                </div>
                <h4 className="font-semibold text-base text-slate-900 mt-1">{t.name}</h4>
                <div className="grid grid-cols-3 gap-2 mt-3 pt-3 border-t border-slate-100 text-center">
                  <div>
                    <div className="text-[10px] uppercase text-slate-500">Beats</div>
                    <div className="font-mono font-bold text-slate-800">{t.beatsCount}</div>
                  </div>
                  <div>
                    <div className="text-[10px] uppercase text-slate-500">Routes</div>
                    <div className="font-mono font-bold text-slate-800">{t.routesCount}</div>
                  </div>
                  <div>
                    <div className="text-[10px] uppercase text-slate-500">Retailers</div>
                    <div className="font-mono font-bold text-slate-800">{t.customerCount}</div>
                  </div>
                </div>
              </div>
            ))}
          </div>

          {/* Beats Master Table */}
          <div className="bg-white border border-slate-200">
            <div className="p-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="font-semibold text-sm text-slate-900">Beats & Market Clusters Directory</h3>
                <p className="text-xs text-slate-500">Sub-territory commercial zones and retail market beats</p>
              </div>
              {can('routes', 'create') && (
                <button
                  onClick={() => setOpenBeatModal(true)}
                  className="px-3 py-1.5 text-xs font-semibold bg-emerald-700 text-white hover:bg-emerald-800"
                >
                  Add Beat
                </button>
              )}
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="py-2.5 px-3 font-semibold">Beat Code</th>
                    <th className="py-2.5 px-3 font-semibold">Beat Name</th>
                    <th className="py-2.5 px-3 font-semibold">Market Cluster</th>
                    <th className="py-2.5 px-3 font-semibold">Territory</th>
                    <th className="py-2.5 px-3 font-semibold">City</th>
                    <th className="py-2.5 px-3 font-semibold text-center">Routes</th>
                    <th className="py-2.5 px-3 font-semibold text-center">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {beatsList.map((b) => (
                    <tr key={b.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-3 font-mono font-semibold text-slate-900">{b.code}</td>
                      <td className="py-2.5 px-3 font-medium text-slate-900">{b.name}</td>
                      <td className="py-2.5 px-3 text-slate-600">{b.marketCluster || '—'}</td>
                      <td className="py-2.5 px-3 text-slate-700">{b.territoryName}</td>
                      <td className="py-2.5 px-3 text-slate-600">{b.city}</td>
                      <td className="py-2.5 px-3 text-center font-mono font-bold text-slate-800">{b.routeCount}</td>
                      <td className="py-2.5 px-3 text-center">
                        <span
                          className={`px-2 py-0.5 text-[11px] font-medium ${
                            b.status === 'ACTIVE'
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-slate-100 text-slate-600'
                          }`}
                        >
                          {b.status}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* TAB 3: DAILY & WEEKLY ROUTE PLANNER                                  */}
      {/* ==================================================================== */}
      {activeTab === 'routes' && (
        <div className="space-y-6">
          <div className="bg-white border border-slate-200">
            <div className="p-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="font-semibold text-sm text-slate-900">Scheduled Route Plans</h3>
                <p className="text-xs text-slate-500">Salesman day-of-week routes and customer stop sequences</p>
              </div>
              {can('routes', 'create') && (
                <button
                  onClick={openNewRoute}
                  className="px-3 py-1.5 text-xs font-semibold bg-emerald-700 text-white hover:bg-emerald-800"
                >
                  Create Route
                </button>
              )}
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="py-2.5 px-3 font-semibold">Route Code</th>
                    <th className="py-2.5 px-3 font-semibold">Route Name</th>
                    <th className="py-2.5 px-3 font-semibold">Visit Day</th>
                    <th className="py-2.5 px-3 font-semibold">Beat / Territory</th>
                    <th className="py-2.5 px-3 font-semibold">Assigned Salesman</th>
                    <th className="py-2.5 px-3 font-semibold text-center">Stops</th>
                    <th className="py-2.5 px-3 font-semibold text-right">Est. Dist</th>
                    <th className="py-2.5 px-3 font-semibold text-right">Est. Time</th>
                    <th className="py-2.5 px-3 font-semibold text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {routesList.map((r) => (
                    <tr key={r.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-3 font-mono font-semibold text-slate-900">{r.routeCode}</td>
                      <td className="py-2.5 px-3 font-medium text-slate-900">{r.routeName}</td>
                      <td className="py-2.5 px-3">
                        <span className="font-mono px-2 py-0.5 bg-slate-100 text-slate-800 font-medium">
                          {r.visitDay}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-slate-700">
                        <div>{r.beatName}</div>
                        <div className="text-[11px] text-slate-400">{r.territoryName}</div>
                      </td>
                      <td className="py-2.5 px-3 text-slate-800">
                        <div className="font-medium">{r.salesmanName}</div>
                        <div className="text-[11px] text-slate-500 font-mono">{r.salesmanCode}</div>
                      </td>
                      <td className="py-2.5 px-3 text-center font-mono font-bold text-emerald-800">
                        {r.customerStopCount}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono text-slate-700">
                        {r.estimatedDistanceKm} km
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono text-slate-700">
                        {r.estimatedDurationMinutes} min
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <button
                          onClick={() => openEditRoute(r.id)}
                          className="px-2.5 py-1 text-xs font-semibold text-emerald-700 hover:text-emerald-900 border border-emerald-200 hover:bg-emerald-50 transition-colors"
                        >
                          Edit Stops
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* TAB 4: MONTHLY SCHEDULES & CALENDAR                                  */}
      {/* ==================================================================== */}
      {activeTab === 'schedules' && (
        <div className="space-y-6">
          {/* Controls Bar */}
          <div className="bg-white p-4 border border-slate-200 flex flex-wrap items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-3">
              <div>
                <label className="block text-[11px] font-semibold text-slate-500 uppercase">Period Month</label>
                <input
                  type="month"
                  value={schedulesMonth}
                  onChange={(e) => setSchedulesMonth(e.target.value)}
                  className="mt-1 px-2.5 py-1.5 text-xs border border-slate-300 bg-slate-50 focus:bg-white"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-500 uppercase">Status</label>
                <select
                  value={scheduleStatusFilter}
                  onChange={(e) => setScheduleStatusFilter(e.target.value)}
                  className="mt-1 px-2.5 py-1.5 text-xs border border-slate-300 bg-slate-50 focus:bg-white min-w-[140px]"
                >
                  <option value="">All Statuses</option>
                  <option value="SCHEDULED">Scheduled</option>
                  <option value="IN_PROGRESS">In Progress</option>
                  <option value="COMPLETED">Completed</option>
                  <option value="CANCELLED">Cancelled</option>
                </select>
              </div>
            </div>

            {can('routes', 'create') && (
              <button
                onClick={handleGenerateMonthlySchedules}
                className="px-3.5 py-2 text-xs font-semibold bg-emerald-700 text-white hover:bg-emerald-800 flex items-center gap-1.5"
              >
                <Calendar className="w-3.5 h-3.5" />
                Generate Monthly Roster
              </button>
            )}
          </div>

          {/* Schedules Table */}
          <div className="bg-white border border-slate-200">
            <div className="p-4 border-b border-slate-200">
              <h3 className="font-semibold text-sm text-slate-900">
                Route Schedule Roster ({schedulesList.length} Scheduled Runs)
              </h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="py-2.5 px-3 font-semibold">Date</th>
                    <th className="py-2.5 px-3 font-semibold">Day</th>
                    <th className="py-2.5 px-3 font-semibold">Route</th>
                    <th className="py-2.5 px-3 font-semibold">Beat</th>
                    <th className="py-2.5 px-3 font-semibold">Salesman</th>
                    <th className="py-2.5 px-3 font-semibold text-center">Planned Calls</th>
                    <th className="py-2.5 px-3 font-semibold text-center">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {schedulesList.map((s) => (
                    <tr key={s.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-3 font-mono font-medium text-slate-900">{s.scheduleDate}</td>
                      <td className="py-2.5 px-3 text-slate-600 font-medium">{s.dayOfWeek}</td>
                      <td className="py-2.5 px-3 font-medium text-slate-900">{s.routeName}</td>
                      <td className="py-2.5 px-3 text-slate-700">{s.beatName || 'General'}</td>
                      <td className="py-2.5 px-3 text-slate-800">
                        {s.salesmanName} ({s.salesmanCode})
                      </td>
                      <td className="py-2.5 px-3 text-center font-mono font-bold text-slate-800">{s.plannedCalls}</td>
                      <td className="py-2.5 px-3 text-center">
                        <span
                          className={`px-2 py-0.5 text-[11px] font-semibold ${
                            s.status === 'COMPLETED'
                              ? 'bg-emerald-100 text-emerald-800'
                              : s.status === 'IN_PROGRESS'
                              ? 'bg-blue-100 text-blue-800'
                              : s.status === 'CANCELLED'
                              ? 'bg-rose-100 text-rose-800'
                              : 'bg-slate-100 text-slate-700'
                          }`}
                        >
                          {s.status}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* TAB 5: LIVE GPS VISIT AUDIT TRAIL                                    */}
      {/* ==================================================================== */}
      {activeTab === 'visits' && (
        <div className="space-y-6">
          {/* Filters Bar */}
          <div className="bg-white p-4 border border-slate-200 flex flex-wrap items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-3">
              <div>
                <label className="block text-[11px] font-semibold text-slate-500 uppercase">Visit Date (PKT)</label>
                <input
                  type="date"
                  value={visitDateFilter}
                  onChange={(e) => setVisitDateFilter(e.target.value)}
                  className="mt-1 px-2.5 py-1.5 text-xs border border-slate-300 bg-slate-50 focus:bg-white"
                />
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-500 uppercase">Visit Outcome</label>
                <select
                  value={visitOutcomeFilter}
                  onChange={(e) => setVisitOutcomeFilter(e.target.value)}
                  className="mt-1 px-2.5 py-1.5 text-xs border border-slate-300 bg-slate-50 focus:bg-white min-w-[160px]"
                >
                  <option value="">All Outcomes</option>
                  <option value="ORDER_BOOKED">Order Booked</option>
                  <option value="PAYMENT_COLLECTED">Payment Collected</option>
                  <option value="NON_PRODUCTIVE">Non-Productive</option>
                  <option value="INQUIRY_ONLY">Inquiry Only</option>
                </select>
              </div>
            </div>

            <div className="text-xs text-slate-500">
              Showing last {visitsList.length} field GPS records
            </div>
          </div>

          {/* Visits Table */}
          <div className="bg-white border border-slate-200">
            <div className="p-4 border-b border-slate-200">
              <h3 className="font-semibold text-sm text-slate-900">GPS Check-in & Visit History Audit</h3>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="py-2.5 px-3 font-semibold">Check-in Time</th>
                    <th className="py-2.5 px-3 font-semibold">Salesman</th>
                    <th className="py-2.5 px-3 font-semibold">Customer Shop</th>
                    <th className="py-2.5 px-3 font-semibold">Route</th>
                    <th className="py-2.5 px-3 font-semibold text-center">GPS Pin</th>
                    <th className="py-2.5 px-3 font-semibold text-center">Shop Dist</th>
                    <th className="py-2.5 px-3 font-semibold text-center">Duration</th>
                    <th className="py-2.5 px-3 font-semibold text-center">Outcome</th>
                    <th className="py-2.5 px-3 font-semibold text-right">Order Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {visitsList.map((v) => (
                    <tr key={v.id} className="hover:bg-slate-50/70">
                      <td className="py-2.5 px-3 font-mono text-slate-600">
                        {new Date(v.checkInAt).toLocaleTimeString('en-PK', { timeZone: 'Asia/Karachi', hour: '2-digit', minute: '2-digit' })}
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-slate-900">{v.salesmanName}</div>
                        <div className="text-[11px] text-slate-500 font-mono">{v.salesmanCode}</div>
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-slate-900">{v.shopName}</div>
                        <div className="text-[11px] text-slate-500 truncate max-w-[200px]">{v.customerAddress}</div>
                      </td>
                      <td className="py-2.5 px-3 text-slate-700">{v.routeName || 'Ad-hoc Visit'}</td>
                      <td className="py-2.5 px-3 text-center">
                        <a
                          href={`https://maps.google.com/?q=${v.gpsLat},${v.gpsLng}`}
                          target="_blank"
                          rel="noreferrer"
                          className="font-mono text-emerald-700 hover:underline flex items-center justify-center gap-1"
                        >
                          <MapPin className="w-3 h-3" />
                          {Number(v.gpsLat).toFixed(4)}, {Number(v.gpsLng).toFixed(4)}
                        </a>
                      </td>
                      <td className="py-2.5 px-3 text-center font-mono text-slate-600">
                        {v.distanceMeters ? `${v.distanceMeters}m` : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-center font-mono text-slate-700">
                        {v.durationSeconds ? `${Math.round(v.durationSeconds / 60)} min` : 'Active'}
                      </td>
                      <td className="py-2.5 px-3 text-center">
                        <span
                          className={`px-2 py-0.5 text-[11px] font-semibold ${
                            v.isProductive || v.visitOutcome === 'ORDER_BOOKED'
                              ? 'bg-emerald-100 text-emerald-800'
                              : v.visitOutcome === 'PAYMENT_COLLECTED'
                              ? 'bg-blue-100 text-blue-800'
                              : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {v.visitOutcome}
                        </span>
                        {v.nonProductiveReason && (
                          <div className="text-[10px] text-slate-500 mt-0.5">
                            {v.nonProductiveReason.replace(/_/g, ' ')}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-bold text-slate-900">
                        {Number(v.orderTotal || 0) > 0 ? formatPKR(v.orderTotal) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* GPS Activity Breadcrumb Trail */}
          <div className="bg-white border border-slate-200">
            <div className="p-4 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h3 className="font-semibold text-sm text-slate-900">GPS Route Breadcrumb & Telemetry Audit</h3>
                <p className="text-xs text-slate-500">Chronological field check-in, check-out, and movement logs ({activityLogs.length} events)</p>
              </div>
              <span className="text-xs font-mono text-slate-500">{visitDateFilter}</span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="py-2.5 px-3 font-semibold">Timestamp (PKT)</th>
                    <th className="py-2.5 px-3 font-semibold">Salesman</th>
                    <th className="py-2.5 px-3 font-semibold">Event</th>
                    <th className="py-2.5 px-3 font-semibold">GPS Coordinates</th>
                    <th className="py-2.5 px-3 font-semibold text-center">Battery</th>
                    <th className="py-2.5 px-3 font-semibold text-center">Spoof Check</th>
                    <th className="py-2.5 px-3 font-semibold">Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {activityLogs.length > 0 ? (
                    activityLogs.map((log) => (
                      <tr key={log.id} className="hover:bg-slate-50/70">
                        <td className="py-2 px-3 font-mono text-slate-600">
                          {new Date(log.recordedAt).toLocaleTimeString('en-PK', { timeZone: 'Asia/Karachi', hour: '2-digit', minute: '2-digit', second: '2-digit' })}
                        </td>
                        <td className="py-2 px-3 font-medium text-slate-900">
                          {log.salesmanName} <span className="text-slate-500 font-mono">({log.salesmanCode})</span>
                        </td>
                        <td className="py-2 px-3 font-mono font-semibold text-emerald-800">{log.eventType}</td>
                        <td className="py-2 px-3 font-mono text-slate-700">
                          {Number(log.gpsLat).toFixed(5)}, {Number(log.gpsLng).toFixed(5)}
                        </td>
                        <td className="py-2 px-3 text-center font-mono text-slate-600">
                          {log.batteryLevel !== null && log.batteryLevel !== undefined ? `${log.batteryLevel}%` : '—'}
                        </td>
                        <td className="py-2 px-3 text-center">
                          <span className={`px-1.5 py-0.5 text-[11px] font-semibold ${log.isMockGps ? 'bg-rose-100 text-rose-800' : 'bg-emerald-100 text-emerald-800'}`}>
                            {log.isMockGps ? 'SPOOFED' : 'VERIFIED'}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-slate-600">{log.notes || '—'}</td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={7} className="py-6 text-center text-slate-400">
                        No GPS telemetry events recorded for {visitDateFilter}.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* MODAL: CREATE BEAT                                                   */}
      {/* ==================================================================== */}
      {openBeatModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white max-w-lg w-full border border-slate-300 shadow-xl p-6">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="font-semibold text-slate-900">Create Commercial Beat</h3>
              <button onClick={() => setOpenBeatModal(false)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateBeat} className="space-y-4 mt-4 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Beat Code *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. GLB-BEAT-01"
                    value={beatForm.code}
                    onChange={(e) => setBeatForm({ ...beatForm, code: e.target.value.toUpperCase() })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Beat Name *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Gulberg Commercial Run"
                    value={beatForm.name}
                    onChange={(e) => setBeatForm({ ...beatForm, name: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Territory *</label>
                  <select
                    required
                    value={beatForm.territoryId}
                    onChange={(e) => setBeatForm({ ...beatForm, territoryId: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 bg-white"
                  >
                    <option value="">Select Territory</option>
                    {territoriesSummary.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name} ({t.city})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Branch</label>
                  <select
                    value={beatForm.branchId}
                    onChange={(e) => setBeatForm({ ...beatForm, branchId: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 bg-white"
                  >
                    <option value="">Company Wide / Auto</option>
                    {companyBranches.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">Market Cluster / Landmark</label>
                <input
                  type="text"
                  placeholder="e.g. Main Market, Mini Market, Ghalib Market"
                  value={beatForm.marketCluster}
                  onChange={(e) => setBeatForm({ ...beatForm, marketCluster: e.target.value })}
                  className="w-full px-2.5 py-1.5 border border-slate-300"
                />
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">Description</label>
                <textarea
                  rows={2}
                  placeholder="Key retailers, route directions, parking instructions..."
                  value={beatForm.description}
                  onChange={(e) => setBeatForm({ ...beatForm, description: e.target.value })}
                  className="w-full px-2.5 py-1.5 border border-slate-300"
                />
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setOpenBeatModal(false)}
                  className="px-4 py-2 border border-slate-300 text-slate-700 hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-emerald-700 text-white font-semibold hover:bg-emerald-800"
                >
                  Save Beat
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* MODAL: ROUTE PLANNER & CUSTOMER SEQUENCING                           */}
      {/* ==================================================================== */}
      {openRouteModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white max-w-4xl w-full border border-slate-300 shadow-xl p-6 max-h-[90vh] flex flex-col">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3 shrink-0">
              <h3 className="font-semibold text-slate-900">
                {editingRouteId ? 'Edit Route & Customer Stop Sequence' : 'Create Route Plan'}
              </h3>
              <button onClick={() => setOpenRouteModal(false)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="overflow-y-auto flex-1 py-4 space-y-4 text-xs">
              {/* Route Metadata */}
              <div className="grid grid-cols-1 md:grid-cols-4 gap-3 bg-slate-50 p-3 border border-slate-200">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Route Name *</label>
                  <input
                    type="text"
                    required
                    value={routeForm.routeName}
                    onChange={(e) => setRouteForm({ ...routeForm, routeName: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 bg-white"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Visit Day *</label>
                  <select
                    value={routeForm.visitDay}
                    onChange={(e) => setRouteForm({ ...routeForm, visitDay: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 bg-white"
                  >
                    {DAYS_OF_WEEK.map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Assigned Salesman *</label>
                  <select
                    value={routeForm.salesmanId}
                    onChange={(e) => setRouteForm({ ...routeForm, salesmanId: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 bg-white"
                  >
                    <option value="">Select Salesman</option>
                    {salesmenList.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.salesmanCode} - {s.fullName}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Beat</label>
                  <select
                    value={routeForm.beatId}
                    onChange={(e) => setRouteForm({ ...routeForm, beatId: e.target.value })}
                    className="w-full px-2.5 py-1.5 border border-slate-300 bg-white"
                  >
                    <option value="">Select Beat</option>
                    {beatsList.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name} ({b.city})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Stop Sequencing Section */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Left: Stop Sequence Table */}
                <div className="border border-slate-200 p-3 bg-white flex flex-col">
                  <div className="flex items-center justify-between mb-2">
                    <span className="font-bold text-slate-900 uppercase tracking-wide">
                      Assigned Stops ({routeForm.customerStops.length})
                    </span>
                    <span className="text-[11px] text-slate-500">Stop Sequence Execution Order</span>
                  </div>

                  <div className="space-y-2 overflow-y-auto max-h-[300px] flex-1">
                    {routeForm.customerStops.length > 0 ? (
                      routeForm.customerStops.map((stop, idx) => (
                        <div
                          key={stop.customerId}
                          className="flex items-center justify-between p-2 border border-slate-200 bg-slate-50 hover:bg-slate-100"
                        >
                          <div className="flex items-center gap-2">
                            <span className="w-6 h-6 bg-emerald-700 text-white font-mono font-bold flex items-center justify-center text-[11px]">
                              {stop.stopSequence}
                            </span>
                            <div>
                              <div className="font-semibold text-slate-900">{stop.shopName}</div>
                              <div className="text-[11px] text-slate-500 truncate max-w-[180px]">
                                {stop.address || 'Address unlisted'}
                              </div>
                            </div>
                          </div>

                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => moveCustomerStop(idx, 'up')}
                              disabled={idx === 0}
                              className="p-1 hover:bg-slate-200 disabled:opacity-30"
                              title="Move stop earlier"
                            >
                              <ChevronUp className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => moveCustomerStop(idx, 'down')}
                              disabled={idx === routeForm.customerStops.length - 1}
                              className="p-1 hover:bg-slate-200 disabled:opacity-30"
                              title="Move stop later"
                            >
                              <ChevronDown className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => removeCustomerStop(stop.customerId)}
                              className="p-1 text-rose-600 hover:bg-rose-50"
                              title="Remove customer from route"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      ))
                    ) : (
                      <div className="py-12 text-center text-slate-400">
                        No stops assigned yet. Select customers from right panel to build route sequence.
                      </div>
                    )}
                  </div>
                </div>

                {/* Right: Add Customers Directory */}
                <div className="border border-slate-200 p-3 bg-white flex flex-col">
                  <div className="flex items-center justify-between mb-2">
                    <span className="font-bold text-slate-900 uppercase tracking-wide">Customer Directory</span>
                    <span className="text-[11px] text-slate-500">Click to add to route</span>
                  </div>

                  <div className="relative mb-2">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2" />
                    <input
                      type="text"
                      placeholder="Search shop, code, city..."
                      value={customerSearchQuery}
                      onChange={(e) => setCustomerSearchQuery(e.target.value)}
                      className="w-full pl-8 pr-2 py-1.5 border border-slate-300 text-xs"
                    />
                  </div>

                  <div className="space-y-1.5 overflow-y-auto max-h-[300px] flex-1">
                    {filteredCustomersForModal.map((c) => {
                      const alreadyAdded = routeForm.customerStops.some((s) => s.customerId === c.id);
                      return (
                        <div
                          key={c.id}
                          onClick={() => !alreadyAdded && addCustomerStop(c)}
                          className={`p-2 border text-xs flex items-center justify-between cursor-pointer transition-colors ${
                            alreadyAdded
                              ? 'bg-slate-100 border-slate-200 opacity-60 cursor-not-allowed'
                              : 'bg-white border-slate-200 hover:border-emerald-500 hover:bg-emerald-50/40'
                          }`}
                        >
                          <div>
                            <div className="font-medium text-slate-900">{c.shopName}</div>
                            <div className="text-[11px] text-slate-500 font-mono">
                              {c.code} · {c.city}
                            </div>
                          </div>
                          <span className="text-[11px] font-semibold text-emerald-700">
                            {alreadyAdded ? 'Added' : '+ Add'}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-slate-200 shrink-0">
              <button
                type="button"
                onClick={() => setOpenRouteModal(false)}
                className="px-4 py-2 border border-slate-300 text-slate-700 hover:bg-slate-50 text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveRoute}
                className="px-4 py-2 bg-emerald-700 text-white font-semibold hover:bg-emerald-800 text-xs"
              >
                Save Route & Stop Sequence
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* MODAL: MOBILE FIELD SIMULATOR                                        */}
      {/* ==================================================================== */}
      {openMobileSim && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white max-w-xl w-full border border-slate-300 shadow-2xl p-6">
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <div className="flex items-center gap-2">
                <Smartphone className="w-5 h-5 text-emerald-700" />
                <h3 className="font-semibold text-slate-900">Android Salesman Mobile API Simulator</h3>
              </div>
              <button onClick={() => setOpenMobileSim(false)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="py-4 space-y-4 text-xs">
              <p className="text-slate-600">
                Simulate salesman field operations: GPS check-in with coordinates, geofence distance calculation, visit checkout, productive call order booking, and non-productive rejection reasons.
              </p>

              <div className="grid grid-cols-2 gap-3 bg-slate-50 p-3 border border-slate-200">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Salesman</label>
                  <select
                    value={simSalesmanId}
                    onChange={(e) => setSimSalesmanId(e.target.value)}
                    className="w-full px-2 py-1.5 border border-slate-300 bg-white"
                  >
                    {salesmenList.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.salesmanCode} - {s.fullName}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Customer Shop</label>
                  <select
                    value={simCustomerId}
                    onChange={(e) => setSimCustomerId(e.target.value)}
                    className="w-full px-2 py-1.5 border border-slate-300 bg-white"
                  >
                    {customersList.slice(0, 20).map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.shopName} ({c.city})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Simulated GPS Lat</label>
                  <input
                    type="text"
                    value={simLat}
                    onChange={(e) => setSimLat(e.target.value)}
                    className="w-full px-2 py-1.5 border border-slate-300 bg-white font-mono"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Simulated GPS Lng</label>
                  <input
                    type="text"
                    value={simLng}
                    onChange={(e) => setSimLng(e.target.value)}
                    className="w-full px-2 py-1.5 border border-slate-300 bg-white font-mono"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 bg-slate-50 p-3 border border-slate-200">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Visit Outcome</label>
                  <select
                    value={simOutcome}
                    onChange={(e) => setSimOutcome(e.target.value)}
                    className="w-full px-2 py-1.5 border border-slate-300 bg-white font-semibold"
                  >
                    <option value="ORDER_BOOKED">ORDER_BOOKED (Productive)</option>
                    <option value="PAYMENT_COLLECTED">PAYMENT_COLLECTED (Productive)</option>
                    <option value="NON_PRODUCTIVE">NON_PRODUCTIVE (Unproductive)</option>
                    <option value="INQUIRY_ONLY">INQUIRY_ONLY (Unproductive)</option>
                  </select>
                </div>

                {simOutcome === 'NON_PRODUCTIVE' ? (
                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">Non-Productive Reason</label>
                    <select
                      value={simNonProdReason}
                      onChange={(e) => setSimNonProdReason(e.target.value)}
                      className="w-full px-2 py-1.5 border border-slate-300 bg-white font-semibold text-rose-800"
                    >
                      <option value="SHOP_CLOSED">Shop Closed</option>
                      <option value="OWNER_NOT_AVAILABLE">Owner Not Available</option>
                      <option value="STOCK_SUFFICIENT">Stock Sufficient</option>
                      <option value="PAYMENT_DISPUTE">Payment Dispute</option>
                      <option value="NO_BUDGET">No Budget / Liquidity</option>
                      <option value="COMPETITOR_BOUGHT">Competitor Bought</option>
                      <option value="OTHER">Other Reason</option>
                    </select>
                  </div>
                ) : (
                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">Order Value (PKR)</label>
                    <input
                      type="number"
                      value={simOrderAmount}
                      onChange={(e) => setSimOrderAmount(e.target.value)}
                      className="w-full px-2 py-1.5 border border-slate-300 bg-white font-mono"
                    />
                  </div>
                )}
              </div>

              {/* Status display */}
              {simActiveVisit ? (
                <div className="p-3 bg-blue-50 border border-blue-200 text-blue-900 flex items-center justify-between">
                  <div>
                    <span className="font-bold">Active Check-in Open: </span>
                    <span className="font-mono text-[11px]">{simActiveVisit.id}</span>
                  </div>
                  <button
                    onClick={handleSimCheckout}
                    className="px-3 py-1.5 bg-blue-700 text-white font-bold hover:bg-blue-800 text-xs"
                  >
                    Submit Checkout
                  </button>
                </div>
              ) : (
                <div className="flex gap-2">
                  <button
                    onClick={handleSimCheckin}
                    className="flex-1 py-2 bg-emerald-700 text-white font-bold hover:bg-emerald-800 flex items-center justify-center gap-1.5 text-xs"
                  >
                    <MapPin className="w-4 h-4" />
                    Submit GPS Check-in
                  </button>
                </div>
              )}

              {simResult && (
                <div className="p-2.5 bg-slate-900 text-emerald-300 font-mono text-[11px] overflow-x-auto max-h-32">
                  {JSON.stringify(simResult, null, 2)}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
