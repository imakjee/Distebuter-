/**
 * Shared Barcode & QR Code Standards Engine
 * Supports GS1 EAN-13, EAN-8, Code 128 (Set B), Batch QR & Location QR payloads,
 * check-digit calculation/validation, and crisp SVG vector bar rendering for label printing.
 */

export type BarcodeFormat = 'EAN13' | 'EAN8' | 'CODE128' | 'QR';
export type BarcodeEntityType = 'SKU' | 'CARTON' | 'BATCH_QR' | 'LOCATION_QR';

export interface BatchQrPayload {
  t: 'BQR';
  cid?: string;
  pid: string;
  sku: string;
  name?: string;
  bid: string;
  bno: string;
  mfg?: string | null;
  exp?: string | null;
  wid?: string | null;
}

export interface LocationQrPayload {
  t: 'LQR';
  cid?: string;
  wid: string;
  wcode: string;
  zid?: string | null;
  zcode?: string | null;
  binId?: string | null;
  binCode?: string | null;
}

/**
 * GS1 Modulo-10 Check Digit Calculation
 * Works for EAN-13 (12 data digits) and EAN-8 (7 data digits).
 */
export function computeGs1CheckDigit(dataDigits: string): string {
  if (!/^\d+$/.test(dataDigits)) {
    throw new Error('GS1 data digits must contain only numbers');
  }
  let sum = 0;
  // GS1 weights alternate 3, 1 from right to left (position 1 from right = weight 3)
  const len = dataDigits.length;
  for (let i = 0; i < len; i++) {
    const digit = Number(dataDigits[len - 1 - i]);
    const weight = i % 2 === 0 ? 3 : 1;
    sum += digit * weight;
  }
  const mod = sum % 10;
  return String(mod === 0 ? 0 : 10 - mod);
}

export function isValidEAN13(code: string): boolean {
  if (!/^\d{13}$/.test(code)) return false;
  return computeGs1CheckDigit(code.slice(0, 12)) === code[12];
}

export function isValidEAN8(code: string): boolean {
  if (!/^\d{8}$/.test(code)) return false;
  return computeGs1CheckDigit(code.slice(0, 7)) === code[7];
}

export function isValidCode128(code: string): boolean {
  if (!code || code.length < 2 || code.length > 64) return false;
  // Printable ASCII 32..126
  for (let i = 0; i < code.length; i++) {
    const ch = code.charCodeAt(i);
    if (ch < 32 || ch > 126) return false;
  }
  return true;
}

export function validateBarcodeValue(
  barcodeValue: string,
  format: BarcodeFormat
): { valid: boolean; error?: string } {
  const val = barcodeValue.trim();
  if (!val) return { valid: false, error: 'Barcode value is required' };
  if (format === 'EAN13') {
    if (!/^\d{13}$/.test(val)) {
      return { valid: false, error: 'EAN-13 must be exactly 13 numeric digits' };
    }
    const expected = computeGs1CheckDigit(val.slice(0, 12));
    if (expected !== val[12]) {
      return {
        valid: false,
        error: `Invalid EAN-13 check digit (expected ${expected}, got ${val[12]})`,
      };
    }
    return { valid: true };
  }
  if (format === 'EAN8') {
    if (!/^\d{8}$/.test(val)) {
      return { valid: false, error: 'EAN-8 must be exactly 8 numeric digits' };
    }
    const expected = computeGs1CheckDigit(val.slice(0, 7));
    if (expected !== val[7]) {
      return {
        valid: false,
        error: `Invalid EAN-8 check digit (expected ${expected}, got ${val[7]})`,
      };
    }
    return { valid: true };
  }
  if (format === 'CODE128') {
    if (!isValidCode128(val)) {
      return {
        valid: false,
        error: 'Code 128 must be 2–64 printable ASCII characters',
      };
    }
    return { valid: true };
  }
  if (format === 'QR') {
    if (val.length < 3 || val.length > 1024) {
      return { valid: false, error: 'QR payload must be 3–1024 characters' };
    }
    return { valid: true };
  }
  return { valid: false, error: `Unsupported barcode format: ${format}` };
}

/**
 * Generates a deterministic or seeded valid EAN-13 (GS1 Pakistan prefix 896 by default)
 */
export function generateEAN13(numericSeed: number, prefix = '896'): string {
  const cleanPrefix = prefix.replace(/\D/g, '').slice(0, 4) || '896';
  const bodyLen = 12 - cleanPrefix.length;
  const seq = String(Math.abs(Math.floor(numericSeed))).padStart(bodyLen, '0').slice(-bodyLen);
  const first12 = `${cleanPrefix}${seq}`;
  return `${first12}${computeGs1CheckDigit(first12)}`;
}

/**
 * Generates a valid EAN-8 (prefix 89 default)
 */
export function generateEAN8(numericSeed: number, prefix = '89'): string {
  const cleanPrefix = prefix.replace(/\D/g, '').slice(0, 3) || '89';
  const bodyLen = 7 - cleanPrefix.length;
  const seq = String(Math.abs(Math.floor(numericSeed))).padStart(bodyLen, '0').slice(-bodyLen);
  const first7 = `${cleanPrefix}${seq}`;
  return `${first7}${computeGs1CheckDigit(first7)}`;
}

/**
 * Normalizes a safe Code 128 string
 */
export function generateCode128Value(prefix: string, rawCode: string): string {
  const sanitized = `${prefix}-${rawCode}`
    .toUpperCase()
    .replace(/[^A-Z0-9\-_./]/g, '')
    .slice(0, 48);
  return sanitized.length >= 2 ? sanitized : `ERP-${Date.now().toString().slice(-8)}`;
}

/**
 * Canonical Batch QR value & structured payload
 */
export function buildBatchQrData(input: {
  companyId?: string;
  productId: string;
  sku: string;
  productName?: string;
  batchId: string;
  batchNumber: string;
  mfgDate?: string | null;
  expiryDate?: string | null;
  warehouseId?: string | null;
}): { barcodeValue: string; qrPayload: BatchQrPayload } {
  const cleanSku = input.sku.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const cleanBatch = input.batchNumber.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const expPart = input.expiryDate ? input.expiryDate.slice(0, 10) : 'NOEXP';
  const idTag = input.batchId.replace(/-/g, '').slice(0, 6).toUpperCase();
  const barcodeValue = `BQR:${cleanSku}:${cleanBatch}:${expPart}:${idTag}`;
  const qrPayload: BatchQrPayload = {
    t: 'BQR',
    cid: input.companyId,
    pid: input.productId,
    sku: input.sku,
    name: input.productName,
    bid: input.batchId,
    bno: input.batchNumber,
    mfg: input.mfgDate ?? null,
    exp: input.expiryDate ?? null,
    wid: input.warehouseId ?? null,
  };
  return { barcodeValue, qrPayload };
}

/**
 * Canonical Warehouse Location QR value & structured payload
 */
export function buildLocationQrData(input: {
  companyId?: string;
  warehouseId: string;
  warehouseCode: string;
  zoneId?: string | null;
  zoneCode?: string | null;
  binId?: string | null;
  binCode?: string | null;
}): { barcodeValue: string; qrPayload: LocationQrPayload } {
  const wPart = input.warehouseCode.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const zPart = (input.zoneCode || 'ALL').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const bPart = (input.binCode || 'WH').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const idTag = (input.binId || input.zoneId || input.warehouseId).replace(/-/g, '').slice(0, 6).toUpperCase();
  const barcodeValue = `LQR:${wPart}:${zPart}:${bPart}:${idTag}`;
  const qrPayload: LocationQrPayload = {
    t: 'LQR',
    cid: input.companyId,
    wid: input.warehouseId,
    wcode: input.warehouseCode,
    zid: input.zoneId ?? null,
    zcode: input.zoneCode ?? null,
    binId: input.binId ?? null,
    binCode: input.binCode ?? null,
  };
  return { barcodeValue, qrPayload };
}

/**
 * Attempts to parse structured QR payloads (JSON or canonical BQR:/LQR: strings)
 */
export function parseStructuredScanCode(raw: string): {
  kind: 'BATCH_QR' | 'LOCATION_QR' | 'RAW';
  sku?: string;
  batchNumber?: string;
  expiryDate?: string | null;
  batchId?: string;
  productId?: string;
  warehouseId?: string;
  warehouseCode?: string;
  zoneCode?: string;
  binId?: string;
  binCode?: string;
} {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj.t === 'BQR' || obj.type === 'BATCH_QR' || obj.batchId || obj.bid) {
        return {
          kind: 'BATCH_QR',
          productId: (obj.pid ?? obj.productId) as string | undefined,
          sku: (obj.sku as string | undefined) ?? undefined,
          batchId: (obj.bid ?? obj.batchId) as string | undefined,
          batchNumber: (obj.bno ?? obj.batchNumber) as string | undefined,
          expiryDate: (obj.exp ?? obj.expiryDate ?? null) as string | null,
          warehouseId: (obj.wid ?? obj.warehouseId) as string | undefined,
        };
      }
      if (obj.t === 'LQR' || obj.type === 'LOCATION_QR' || obj.binId) {
        return {
          kind: 'LOCATION_QR',
          warehouseId: (obj.wid ?? obj.warehouseId) as string | undefined,
          warehouseCode: (obj.wcode ?? obj.warehouseCode) as string | undefined,
          zoneCode: (obj.zcode ?? obj.zoneCode) as string | undefined,
          binId: (obj.binId as string | undefined) ?? undefined,
          binCode: (obj.binCode as string | undefined) ?? undefined,
        };
      }
    } catch {
      // Fallback to raw
    }
  }
  if (trimmed.startsWith('BQR:')) {
    const parts = trimmed.split(':');
    return {
      kind: 'BATCH_QR',
      sku: parts[1] || undefined,
      batchNumber: parts[2] || undefined,
      expiryDate: parts[3] && parts[3] !== 'NOEXP' ? parts[3] : null,
    };
  }
  if (trimmed.startsWith('LQR:')) {
    const parts = trimmed.split(':');
    return {
      kind: 'LOCATION_QR',
      warehouseCode: parts[1] || undefined,
      zoneCode: parts[2] && parts[2] !== 'ALL' ? parts[2] : undefined,
      binCode: parts[3] && parts[3] !== 'WH' ? parts[3] : undefined,
    };
  }
  return { kind: 'RAW' };
}

// ============================================================================
// PURE VECTOR LINEAR BARCODE BIT ENCODERS (EAN-13, EAN-8, CODE 128 SET B)
// ============================================================================

const EAN_L = [
  '0001101',
  '0011001',
  '0010011',
  '0111101',
  '0100011',
  '0110001',
  '0101111',
  '0111011',
  '0110111',
  '0001011',
];
const EAN_G = [
  '0100111',
  '0110011',
  '0011011',
  '0100001',
  '0011101',
  '0111001',
  '0000101',
  '0010001',
  '0001001',
  '0010111',
];
const EAN_R = [
  '1110010',
  '1100110',
  '1101100',
  '1000010',
  '1011100',
  '1001110',
  '1010000',
  '1000100',
  '1001000',
  '1110100',
];
const EAN13_PARITY = [
  'LLLLLL',
  'LLGLGG',
  'LLGGLG',
  'LLGGGL',
  'LGLLGG',
  'LGGLLG',
  'LGGGLL',
  'LGLGLG',
  'LGLGGL',
  'LGGLGL',
];

const CODE128_PATTERNS: string[] = [
  '11011001100', '11001101100', '11001100110', '10010011000', '10010001100',
  '10001001100', '10011001000', '10011000100', '10001100100', '11001001000',
  '11001000100', '11000100100', '10110011100', '10011011100', '10011001110',
  '10111001100', '10011101100', '10011100110', '11001110010', '11001011100',
  '11001001110', '11011100100', '11001110100', '11101101110', '11101001100',
  '11100101100', '11100100110', '11101100100', '11100110100', '11100110010',
  '11011011000', '11011000110', '11000110110', '10100011000', '10001011000',
  '10001000110', '10110001000', '10001101000', '10001100010', '11010001000',
  '11000101000', '11000100010', '10110111000', '10110001110', '10001101110',
  '10111011000', '10111000110', '10001110110', '11101110110', '11010001110',
  '11000101110', '11011101000', '11011100010', '11011101110', '11101011000',
  '11101000110', '11100010110', '11101101000', '11101100010', '11100011010',
  '11101111010', '11001000010', '11110001010', '10100110000', '10100001100',
  '10010110000', '10010000110', '10000101100', '10000100110', '10110010000',
  '10110000100', '10011010000', '10011000010', '10000110100', '10000110010',
  '11000010010', '11001010000', '11110111010', '11000010100', '10001111010',
  '10100111100', '10010111100', '10010011110', '10111100100', '10011110100',
  '10011110010', '11110100100', '11110010100', '11110010010', '11011011110',
  '11011110110', '11110110110', '10101111000', '10100011110', '10001011110',
  '10111101000', '10111100010', '11110101000', '11110100010', '10111011110',
  '10111101110', '11101011110', '11110101110', '11010000100', '11010010000',
  '11010011100', '1100011101011',
];

export interface LinearBarcodeEncoding {
  bits: string;
  displayText: string;
  format: 'EAN13' | 'EAN8' | 'CODE128';
}

export function encodeLinearBarcode(
  value: string,
  format: 'EAN13' | 'EAN8' | 'CODE128'
): LinearBarcodeEncoding {
  const clean = value.trim();
  if (format === 'EAN13' && isValidEAN13(clean)) {
    const first = Number(clean[0]);
    const parity = EAN13_PARITY[first];
    let bits = '101';
    for (let i = 1; i <= 6; i++) {
      const d = Number(clean[i]);
      bits += parity[i - 1] === 'G' ? EAN_G[d] : EAN_L[d];
    }
    bits += '01010';
    for (let i = 7; i <= 12; i++) {
      bits += EAN_R[Number(clean[i])];
    }
    bits += '101';
    return { bits, displayText: clean, format: 'EAN13' };
  }

  if (format === 'EAN8' && isValidEAN8(clean)) {
    let bits = '101';
    for (let i = 0; i < 4; i++) {
      bits += EAN_L[Number(clean[i])];
    }
    bits += '01010';
    for (let i = 4; i < 8; i++) {
      bits += EAN_R[Number(clean[i])];
    }
    bits += '101';
    return { bits, displayText: clean, format: 'EAN8' };
  }

  // Fallback or Code 128 Set B (Start-B = 104, Stop = 106)
  const safeText = isValidCode128(clean) ? clean : clean.replace(/[^\x20-\x7e]/g, '') || 'INVALID';
  let bits = CODE128_PATTERNS[104];
  let checksum = 104;
  for (let i = 0; i < safeText.length; i++) {
    const code = safeText.charCodeAt(i) - 32;
    const sym = code >= 0 && code <= 94 ? code : 0;
    bits += CODE128_PATTERNS[sym];
    checksum += sym * (i + 1);
  }
  const checkSym = checksum % 103;
  bits += CODE128_PATTERNS[checkSym];
  bits += CODE128_PATTERNS[106];
  return { bits, displayText: safeText, format: 'CODE128' };
}
