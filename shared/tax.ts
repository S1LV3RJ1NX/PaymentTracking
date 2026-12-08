// --- 44ADA Presumptive Taxation + New Regime Tax Computation ---
// Shared by the web app (Tax Bucket page) and the Claude connector so both give the same numbers.

export const PRESUMPTIVE_LIMIT = 7500000; // ₹75L — Sec 44ADA threshold
export const PRESUMPTIVE_PROFIT_PCT = 50; // 50% of gross receipts deemed as profit
export const REBATE_87A_LIMIT = 1200000; // ₹12L — Sec 87A taxable income ceiling
export const REBATE_87A_MAX = 60000; // Max rebate amount under Sec 87A

export interface SlabResult {
  from: number;
  to: number | null;
  rate: number;
  tax: number;
}

const SLABS = [
  { from: 0, to: 400000, rate: 0 },
  { from: 400000, to: 800000, rate: 5 },
  { from: 800000, to: 1200000, rate: 10 },
  { from: 1200000, to: 1600000, rate: 15 },
  { from: 1600000, to: 2000000, rate: 20 },
  { from: 2000000, to: 2400000, rate: 25 },
  { from: 2400000, to: Infinity, rate: 30 },
];

export function computeSurchargeRate(taxableIncome: number): number {
  if (taxableIncome > 20000000) return 25;
  if (taxableIncome > 10000000) return 15;
  if (taxableIncome > 5000000) return 10;
  return 0;
}

export interface TaxBreakdown {
  slabs: SlabResult[];
  basicTax: number;
  surchargeRate: number;
  surcharge: number;
  cess: number;
  rebate87A: number;
  totalTax: number;
  effectiveRate: number;
  is44ADA: boolean;
  taxableIncome: number;
}

export function computeTax(grossReceipts: number): TaxBreakdown {
  const is44ADA = grossReceipts > 0 && grossReceipts <= PRESUMPTIVE_LIMIT;
  const taxableIncome = is44ADA
    ? Math.round(grossReceipts * (PRESUMPTIVE_PROFIT_PCT / 100))
    : grossReceipts;

  const slabs: SlabResult[] = [];
  let remaining = taxableIncome;
  let basicTax = 0;

  for (const slab of SLABS) {
    if (remaining <= 0) break;
    const width = slab.to === Infinity ? remaining : slab.to - slab.from;
    const taxable = Math.min(remaining, width);
    const tax = taxable * (slab.rate / 100);
    slabs.push({
      from: slab.from,
      to: slab.to === Infinity ? null : slab.to,
      rate: slab.rate,
      tax,
    });
    basicTax += tax;
    remaining -= taxable;
  }

  const surchargeRate = computeSurchargeRate(taxableIncome);
  const surcharge = basicTax * (surchargeRate / 100);
  const cess = (basicTax + surcharge) * 0.04;
  const taxBeforeRebate = Math.round(basicTax + surcharge + cess);

  const rebate87A =
    taxableIncome <= REBATE_87A_LIMIT ? Math.min(taxBeforeRebate, REBATE_87A_MAX) : 0;

  const totalTax = Math.max(0, taxBeforeRebate - rebate87A);

  return {
    slabs,
    basicTax: Math.round(basicTax),
    surchargeRate,
    surcharge: Math.round(surcharge),
    cess: Math.round(cess),
    rebate87A,
    totalTax,
    effectiveRate: grossReceipts > 0 ? (totalTax / grossReceipts) * 100 : 0,
    is44ADA,
    taxableIncome,
  };
}
