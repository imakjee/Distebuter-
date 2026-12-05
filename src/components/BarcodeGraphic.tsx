import React, { useMemo } from 'react';
import QRCode from 'qrcode';
import { BarcodeFormat, encodeLinearBarcode } from '../lib/barcode-encoding.ts';

interface BarcodeGraphicProps {
  value: string;
  format: BarcodeFormat;
  height?: number;
  qrSize?: number;
  showText?: boolean;
  className?: string;
}

export const BarcodeGraphic: React.FC<BarcodeGraphicProps> = ({
  value,
  format,
  height = 54,
  qrSize = 112,
  showText = true,
  className = '',
}) => {
  const qrPathData = useMemo(() => {
    if (format !== 'QR' || !value) return null;
    try {
      const qr = QRCode.create(value, { errorCorrectionLevel: 'M' });
      const size = qr.modules.size;
      const data = qr.modules.data;
      let path = '';
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          if (data[y * size + x]) {
            path += `M${x},${y}h1v1h-1z`;
          }
        }
      }
      return { size, path };
    } catch {
      return null;
    }
  }, [value, format]);

  const linear = useMemo(() => {
    if (format === 'QR' || !value) return null;
    return encodeLinearBarcode(value, format);
  }, [value, format]);

  if (!value) {
    return (
      <div className="text-xs text-slate-400 italic py-2">No barcode value</div>
    );
  }

  if (format === 'QR') {
    if (!qrPathData) {
      return <div className="text-xs text-red-600">Unable to render QR</div>;
    }
    const quiet = 2;
    const vbSize = qrPathData.size + quiet * 2;
    return (
      <div className={`inline-flex flex-col items-center ${className}`}>
        <svg
          width={qrSize}
          height={qrSize}
          viewBox={`-${quiet} -${quiet} ${vbSize} ${vbSize}`}
          className="bg-white"
          role="img"
          aria-label={`QR code ${value}`}
        >
          <rect x={-quiet} y={-quiet} width={vbSize} height={vbSize} fill="#ffffff" />
          <path d={qrPathData.path} fill="#0F172A" />
        </svg>
        {showText && (
          <div className="mt-1 text-[10px] font-mono-num text-slate-700 break-all max-w-[180px] text-center leading-tight">
            {value}
          </div>
        )}
      </div>
    );
  }

  if (!linear) return null;

  const bits = linear.bits;
  const quiet = 8;
  const totalWidth = bits.length + quiet * 2;
  const barHeight = height;

  // Build compact horizontal run-length rectangles
  const bars: Array<{ x: number; w: number }> = [];
  let idx = 0;
  while (idx < bits.length) {
    if (bits[idx] === '1') {
      const start = idx;
      while (idx < bits.length && bits[idx] === '1') idx++;
      bars.push({ x: start + quiet, w: idx - start });
    } else {
      idx++;
    }
  }

  return (
    <div className={`inline-flex flex-col items-center ${className}`}>
      <svg
        viewBox={`0 0 ${totalWidth} ${barHeight}`}
        className="w-full max-w-[220px] bg-white"
        style={{ height: `${height}px` }}
        preserveAspectRatio="none"
        role="img"
        aria-label={`${linear.format} barcode ${linear.displayText}`}
      >
        <rect x={0} y={0} width={totalWidth} height={barHeight} fill="#ffffff" />
        {bars.map((b, i) => (
          <rect key={i} x={b.x} y={0} width={b.w} height={barHeight} fill="#0F172A" />
        ))}
      </svg>
      {showText && (
        <div className="mt-1 text-[11px] font-mono-num tracking-wider text-slate-900">
          {linear.displayText}
        </div>
      )}
    </div>
  );
};
