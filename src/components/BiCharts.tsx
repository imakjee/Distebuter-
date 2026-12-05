import React, { useState } from 'react';
import { formatNumber, formatPKR } from '../lib/pk-validators.ts';

export interface SalesTimelinePoint {
  periodMonth: string;
  label: string;
  isForecast: boolean;
  primaryActual: number | null;
  primaryForecast: number | null;
  primaryLower: number | null;
  primaryUpper: number | null;
  secondaryActual: number | null;
  secondaryForecast: number | null;
  secondaryLower: number | null;
  secondaryUpper: number | null;
}

function shortAmount(val: number): string {
  const abs = Math.abs(val);
  if (abs >= 1_000_000) return `${(val / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${(val / 1_000).toFixed(0)}K`;
  return String(Math.round(val));
}

export function ActualVsForecastChart({
  data,
  height = 280,
}: {
  data: SalesTimelinePoint[];
  height?: number;
}) {
  const [showPrimary, setShowPrimary] = useState(true);
  const [showSecondary, setShowSecondary] = useState(true);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (!data || data.length === 0) {
    return (
      <div className="py-12 text-center text-xs text-slate-500">
        No monthly sales history available for the selected scope.
      </div>
    );
  }

  const width = 820;
  const padL = 62;
  const padR = 20;
  const padT = 20;
  const padB = 34;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const allValues: number[] = [0];
  for (const d of data) {
    if (showPrimary) {
      if (d.primaryActual !== null) allValues.push(d.primaryActual);
      if (d.primaryForecast !== null) allValues.push(d.primaryForecast);
      if (d.primaryUpper !== null) allValues.push(d.primaryUpper);
    }
    if (showSecondary) {
      if (d.secondaryActual !== null) allValues.push(d.secondaryActual);
      if (d.secondaryForecast !== null) allValues.push(d.secondaryForecast);
      if (d.secondaryUpper !== null) allValues.push(d.secondaryUpper);
    }
  }
  const maxY = Math.max(100, Math.max(...allValues) * 1.12);

  const xAt = (i: number) =>
    data.length === 1 ? padL + plotW / 2 : padL + (i / (data.length - 1)) * plotW;
  const yAt = (v: number) => padT + plotH - (Math.max(0, v) / maxY) * plotH;

  const firstForecastIdx = data.findIndex((d) => d.isForecast);
  const lastActualIdx = firstForecastIdx > 0 ? firstForecastIdx - 1 : data.length - 1;

  const buildPath = (pts: { x: number; y: number }[]) =>
    pts.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');

  const primaryActualPts = data
    .map((d, idx) => (d.primaryActual !== null ? { x: xAt(idx), y: yAt(d.primaryActual), idx } : null))
    .filter(Boolean) as { x: number; y: number; idx: number }[];

  const primaryForecastPts: { x: number; y: number }[] = [];
  if (firstForecastIdx > 0 && data[lastActualIdx]?.primaryActual !== null) {
    primaryForecastPts.push({
      x: xAt(lastActualIdx),
      y: yAt(data[lastActualIdx].primaryActual!),
    });
  }
  data.forEach((d, idx) => {
    if (d.isForecast && d.primaryForecast !== null) {
      primaryForecastPts.push({ x: xAt(idx), y: yAt(d.primaryForecast) });
    }
  });

  const secondaryActualPts = data
    .map((d, idx) => (d.secondaryActual !== null ? { x: xAt(idx), y: yAt(d.secondaryActual), idx } : null))
    .filter(Boolean) as { x: number; y: number; idx: number }[];

  const secondaryForecastPts: { x: number; y: number }[] = [];
  if (firstForecastIdx > 0 && data[lastActualIdx]?.secondaryActual !== null) {
    secondaryForecastPts.push({
      x: xAt(lastActualIdx),
      y: yAt(data[lastActualIdx].secondaryActual!),
    });
  }
  data.forEach((d, idx) => {
    if (d.isForecast && d.secondaryForecast !== null) {
      secondaryForecastPts.push({ x: xAt(idx), y: yAt(d.secondaryForecast) });
    }
  });

  // Confidence band polygon for primary forecast
  const primaryBandUpper: { x: number; y: number }[] = [];
  const primaryBandLower: { x: number; y: number }[] = [];
  if (firstForecastIdx > 0 && data[lastActualIdx]?.primaryActual !== null) {
    const anchorY = yAt(data[lastActualIdx].primaryActual!);
    primaryBandUpper.push({ x: xAt(lastActualIdx), y: anchorY });
    primaryBandLower.push({ x: xAt(lastActualIdx), y: anchorY });
  }
  data.forEach((d, idx) => {
    if (d.isForecast && d.primaryUpper !== null && d.primaryLower !== null) {
      primaryBandUpper.push({ x: xAt(idx), y: yAt(d.primaryUpper) });
      primaryBandLower.unshift({ x: xAt(idx), y: yAt(d.primaryLower) });
    }
  });
  const bandPoints = [...primaryBandUpper, ...primaryBandLower];
  const bandPolygon =
    bandPoints.length >= 3 ? `${buildPath(bandPoints)} Z` : '';

  const hovered = hoverIdx !== null ? data[hoverIdx] : null;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => maxY * t);

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div className="flex flex-wrap items-center gap-4 text-xs">
          <button
            type="button"
            onClick={() => setShowPrimary((s) => !s)}
            className={`inline-flex items-center gap-1.5 font-medium transition-opacity ${
              showPrimary ? 'text-slate-900' : 'text-slate-400 opacity-60'
            }`}
          >
            <span className="inline-block w-4 h-0.5 bg-[#14532D]" />
            Primary Sales (Actual solid / Forecast dashed)
          </button>
          <button
            type="button"
            onClick={() => setShowSecondary((s) => !s)}
            className={`inline-flex items-center gap-1.5 font-medium transition-opacity ${
              showSecondary ? 'text-slate-900' : 'text-slate-400 opacity-60'
            }`}
          >
            <span className="inline-block w-4 h-0.5 bg-amber-600" />
            Secondary Sell-Through (Isolated tier)
          </button>
        </div>
        {hovered && (
          <div className="text-xs text-slate-700 font-mono-num">
            <span className="font-semibold text-slate-900">{hovered.label}</span>
            {' · '}
            <span className={hovered.isForecast ? 'text-amber-700 font-semibold' : 'text-[#059669] font-semibold'}>
              {hovered.isForecast ? 'FORECAST (90% CI)' : 'ACTUAL POSTED'}
            </span>
            {showPrimary && (
              <>
                {' · Primary: '}
                {formatPKR(hovered.isForecast ? hovered.primaryForecast : hovered.primaryActual)}
              </>
            )}
            {showSecondary && (
              <>
                {' · Secondary: '}
                {formatPKR(hovered.isForecast ? hovered.secondaryForecast : hovered.secondaryActual)}
              </>
            )}
          </div>
        )}
      </div>

      <div className="w-full overflow-x-auto">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full min-w-[540px] h-auto select-none"
          role="img"
          aria-label="Primary and Secondary Actual vs Forecast Chart"
        >
          {/* Forecast shading */}
          {firstForecastIdx >= 0 && (
            <rect
              x={xAt(Math.max(0, firstForecastIdx - 0.5))}
              y={padT}
              width={width - padR - xAt(Math.max(0, firstForecastIdx - 0.5))}
              height={plotH}
              fill="#F8FAFC"
            />
          )}

          {/* Gridlines & Y labels */}
          {ticks.map((tv, idx) => {
            const y = yAt(tv);
            return (
              <g key={idx}>
                <line x1={padL} y1={y} x2={width - padR} y2={y} stroke="#E2E8F0" strokeWidth={1} />
                <text
                  x={padL - 8}
                  y={y + 3}
                  textAnchor="end"
                  className="fill-slate-500 text-[10px] font-mono-num"
                >
                  {shortAmount(tv)}
                </text>
              </g>
            );
          })}

          {/* Forecast horizon divider */}
          {firstForecastIdx > 0 && (
            <g>
              <line
                x1={(xAt(firstForecastIdx - 1) + xAt(firstForecastIdx)) / 2}
                y1={padT}
                x2={(xAt(firstForecastIdx - 1) + xAt(firstForecastIdx)) / 2}
                y2={padT + plotH}
                stroke="#94A3B8"
                strokeWidth={1}
                strokeDasharray="3 3"
              />
              <text
                x={(xAt(firstForecastIdx - 1) + xAt(firstForecastIdx)) / 2 + 6}
                y={padT + 12}
                className="fill-slate-600 text-[10px] font-semibold"
              >
                Forecast Horizon →
              </text>
            </g>
          )}

          {/* Primary 90% CI Band */}
          {showPrimary && bandPolygon && (
            <path d={bandPolygon} fill="#059669" fillOpacity={0.12} stroke="none" />
          )}

          {/* Primary Actual (Solid) */}
          {showPrimary && primaryActualPts.length > 0 && (
            <path
              d={buildPath(primaryActualPts)}
              fill="none"
              stroke="#14532D"
              strokeWidth={2.2}
            />
          )}

          {/* Primary Forecast (Dashed) */}
          {showPrimary && primaryForecastPts.length > 1 && (
            <path
              d={buildPath(primaryForecastPts)}
              fill="none"
              stroke="#059669"
              strokeWidth={2}
              strokeDasharray="6 4"
            />
          )}

          {/* Secondary Actual (Solid) */}
          {showSecondary && secondaryActualPts.length > 0 && (
            <path
              d={buildPath(secondaryActualPts)}
              fill="none"
              stroke="#D97706"
              strokeWidth={2}
            />
          )}

          {/* Secondary Forecast (Dashed) */}
          {showSecondary && secondaryForecastPts.length > 1 && (
            <path
              d={buildPath(secondaryForecastPts)}
              fill="none"
              stroke="#D97706"
              strokeWidth={2}
              strokeDasharray="5 4"
            />
          )}

          {/* Hover vertical line */}
          {hoverIdx !== null && (
            <line
              x1={xAt(hoverIdx)}
              y1={padT}
              x2={xAt(hoverIdx)}
              y2={padT + plotH}
              stroke="#CBD5E1"
              strokeWidth={1}
            />
          )}

          {/* Data markers + X labels + Invisible hover columns */}
          {data.map((d, idx) => {
            const cx = xAt(idx);
            const showLabel = data.length <= 10 || idx % 2 === 0 || idx === data.length - 1;
            const colW = data.length > 1 ? plotW / (data.length - 1) : plotW;
            return (
              <g key={d.periodMonth}>
                {showPrimary && d.primaryActual !== null && (
                  <circle
                    cx={cx}
                    cy={yAt(d.primaryActual)}
                    r={hoverIdx === idx ? 4.5 : 3}
                    fill="#14532D"
                  />
                )}
                {showPrimary && d.isForecast && d.primaryForecast !== null && (
                  <circle
                    cx={cx}
                    cy={yAt(d.primaryForecast)}
                    r={hoverIdx === idx ? 4.5 : 3.5}
                    fill="#FFFFFF"
                    stroke="#059669"
                    strokeWidth={2}
                  />
                )}
                {showSecondary && d.secondaryActual !== null && (
                  <circle
                    cx={cx}
                    cy={yAt(d.secondaryActual)}
                    r={hoverIdx === idx ? 4 : 2.5}
                    fill="#D97706"
                  />
                )}
                {showSecondary && d.isForecast && d.secondaryForecast !== null && (
                  <circle
                    cx={cx}
                    cy={yAt(d.secondaryForecast)}
                    r={hoverIdx === idx ? 4 : 3}
                    fill="#FFFFFF"
                    stroke="#D97706"
                    strokeWidth={2}
                  />
                )}
                {showLabel && (
                  <text
                    x={cx}
                    y={height - 10}
                    textAnchor="middle"
                    className={`text-[10px] ${
                      d.isForecast ? 'fill-amber-700 font-semibold' : 'fill-slate-500'
                    }`}
                  >
                    {d.label}
                  </text>
                )}
                <rect
                  x={cx - colW / 2}
                  y={padT}
                  width={colW}
                  height={plotH}
                  fill="transparent"
                  onMouseEnter={() => setHoverIdx(idx)}
                  onMouseLeave={() => setHoverIdx(null)}
                />
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

export function ComparisonBarList({
  items,
  valueFormatter = (v: number) => formatPKR(v),
}: {
  items: {
    id: string;
    label: string;
    sublabel?: string;
    primaryValue: number;
    secondaryValue?: number;
  }[];
  valueFormatter?: (v: number) => string;
}) {
  if (!items || items.length === 0) {
    return <div className="py-8 text-center text-xs text-slate-500">No comparison records in range.</div>;
  }

  const maxVal = Math.max(
    1,
    ...items.map((i) => Math.max(i.primaryValue, i.secondaryValue ?? 0))
  );

  return (
    <div className="space-y-3">
      {items.map((item) => {
        const pWidth = Math.min(100, (item.primaryValue / maxVal) * 100);
        const sWidth =
          item.secondaryValue !== undefined ? Math.min(100, (item.secondaryValue / maxVal) * 100) : 0;
        return (
          <div key={item.id} className="space-y-1">
            <div className="flex items-baseline justify-between gap-2 text-xs">
              <div className="truncate">
                <span className="font-medium text-slate-900">{item.label}</span>
                {item.sublabel && <span className="text-slate-500 ml-1.5">· {item.sublabel}</span>}
              </div>
              <div className="font-mono-num text-slate-800 shrink-0">
                <span>{valueFormatter(item.primaryValue)}</span>
                {item.secondaryValue !== undefined && item.secondaryValue > 0 && (
                  <span className="text-amber-700 ml-2">
                    / Sec: {valueFormatter(item.secondaryValue)}
                  </span>
                )}
              </div>
            </div>
            <div className="h-2 w-full bg-slate-100 rounded-sm overflow-hidden">
              <div
                className="h-full bg-[#14532D] transition-all"
                style={{ width: `${pWidth}%` }}
              />
            </div>
            {item.secondaryValue !== undefined && item.secondaryValue > 0 && (
              <div className="h-1.5 w-full bg-slate-100 rounded-sm overflow-hidden">
                <div
                  className="h-full bg-amber-500 transition-all"
                  style={{ width: `${sWidth}%` }}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function AgingStackedBar({
  d0_30,
  d31_60,
  d61_90,
  d90Plus,
  total,
}: {
  d0_30: number;
  d31_60: number;
  d61_90: number;
  d90Plus: number;
  total: number;
}) {
  const safeTotal = Math.max(0.01, total);
  const segments = [
    { label: '0–30 Days', val: d0_30, color: 'bg-[#059669]', text: 'text-[#059669]' },
    { label: '31–60 Days', val: d31_60, color: 'bg-amber-500', text: 'text-amber-700' },
    { label: '61–90 Days', val: d61_90, color: 'bg-orange-600', text: 'text-orange-700' },
    { label: '90+ Days Overdue', val: d90Plus, color: 'bg-red-700', text: 'text-red-700' },
  ];

  return (
    <div className="space-y-3">
      <div className="h-3 w-full bg-slate-100 rounded-sm overflow-hidden flex">
        {segments.map((seg) => {
          const pct = total > 0 ? Math.max(0, (seg.val / safeTotal) * 100) : 0;
          if (pct <= 0) return null;
          return (
            <div
              key={seg.label}
              className={`${seg.color} h-full`}
              style={{ width: `${pct}%` }}
              title={`${seg.label}: ${formatPKR(seg.val)}`}
            />
          );
        })}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
        {segments.map((seg) => {
          const pct = total > 0 ? Math.round((seg.val / safeTotal) * 100) : 0;
          return (
            <div key={seg.label}>
              <div className="text-slate-500">{seg.label}</div>
              <div className={`font-semibold font-mono-num mt-0.5 ${seg.text}`}>
                {formatPKR(seg.val)}
              </div>
              <div className="text-[11px] text-slate-400 font-mono-num">{pct}% of total</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function SeasonalIndexBarChart({
  data,
}: {
  data: {
    monthNumber: number;
    monthName: string;
    primarySeasonalIndex: number;
    secondarySeasonalIndex: number;
    classification: string;
  }[];
}) {
  const [hoverM, setHoverM] = useState<number | null>(null);
  if (!data || data.length === 0) return null;

  const maxIdx = Math.max(1.5, ...data.map((d) => Math.max(d.primarySeasonalIndex, d.secondarySeasonalIndex)));
  const activeItem = hoverM !== null ? data.find((d) => d.monthNumber === hoverM) : null;

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3 text-xs">
        <span className="text-slate-600">
          Baseline = <span className="font-mono-num font-semibold text-slate-900">1.00×</span> average month
        </span>
        {activeItem ? (
          <span className="font-mono-num text-slate-800">
            <span className="font-semibold">{activeItem.monthName}</span> · Primary{' '}
            {formatNumber(activeItem.primarySeasonalIndex, 2)}× · Secondary{' '}
            {formatNumber(activeItem.secondarySeasonalIndex, 2)}× · {activeItem.classification.replace(/_/g, ' ')}
          </span>
        ) : (
          <span className="text-slate-400">Hover month bar to inspect seasonal index</span>
        )}
      </div>

      <div className="grid grid-cols-12 gap-1.5 items-end h-36 pt-4 border-b border-slate-200 relative">
        {data.map((d) => {
          const pct = Math.min(100, (d.primarySeasonalIndex / maxIdx) * 100);
          const color =
            d.primarySeasonalIndex >= 1.15
              ? 'bg-[#14532D]'
              : d.primarySeasonalIndex >= 1.03
                ? 'bg-[#059669]'
                : d.primarySeasonalIndex <= 0.88
                  ? 'bg-amber-500'
                  : 'bg-slate-400';
          return (
            <div
              key={d.monthNumber}
              className="flex flex-col items-center justify-end h-full cursor-pointer"
              onMouseEnter={() => setHoverM(d.monthNumber)}
              onMouseLeave={() => setHoverM(null)}
            >
              <span className="text-[10px] font-mono-num text-slate-600 mb-1">
                {d.primarySeasonalIndex.toFixed(2)}
              </span>
              <div className="w-full flex items-end justify-center flex-1">
                <div className={`w-full max-w-[26px] rounded-t-sm ${color}`} style={{ height: `${pct}%` }} />
              </div>
              <span className="text-[10px] text-slate-600 mt-1 pb-1">{d.monthName}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
