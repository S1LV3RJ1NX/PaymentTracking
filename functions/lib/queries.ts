import type { Env } from "./types";
import { getRows } from "./sheets";
import { getCurrentFY, getFYDateRange } from "./fy";
import { computeTax } from "../../shared/tax";
import type { TaxBreakdown } from "../../shared/tax";

export type Tab = "Income" | "Expenses";

export const INCOME_COLS = [
  "date",
  "client",
  "invoice_number",
  "foreign_amount",
  "inr_amount",
  "skydo_prn",
  "fira_drive_url",
  "fira_ref",
  "file_key",
  "confidence",
  "added_at",
  "currency",
];

export const EXPENSE_COLS = [
  "date",
  "description",
  "category",
  "amount_inr",
  "business_pct",
  "claimable_inr",
  "paid_via",
  "vendor",
  "file_key",
  "confidence",
  "added_at",
  "payment_status",
  "total_paid",
];

export function colsFor(tab: Tab): string[] {
  return tab === "Income" ? INCOME_COLS : EXPENSE_COLS;
}

/**
 * Google Sheets may return dates as serial numbers (e.g. "46097") when the
 * column format is Automatic/Number, or in locale formats like "3/27/2026".
 * Normalise to ISO YYYY-MM-DD for reliable string comparison.
 */
export function normalizeDate(raw: string): string {
  if (!raw) return raw;

  // Already ISO formatted
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;

  // Serial number (Excel/Sheets epoch = 1899-12-30)
  const num = Number(raw);
  if (!isNaN(num) && num > 40000 && num < 60000) {
    const epoch = new Date(1899, 11, 30);
    epoch.setDate(epoch.getDate() + num);
    return epoch.toISOString().slice(0, 10);
  }

  // Locale formats like "3/27/2026" or "03/27/2026"
  const slashMatch = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (slashMatch) {
    const [, m, d, y] = slashMatch;
    return `${y}-${m!.padStart(2, "0")}-${d!.padStart(2, "0")}`;
  }

  return raw;
}

export function rowToObject(row: string[], cols: string[]): Record<string, string> {
  const obj: Record<string, string> = {};
  for (let i = 0; i < cols.length; i++) {
    obj[cols[i]!] = row[i] ?? "";
  }
  if (obj.date) obj.date = normalizeDate(obj.date);
  return obj;
}

export function parseAmount(raw: string | undefined): number {
  return parseFloat((raw ?? "0").replace(/,/g, ""));
}

export interface TransactionRow {
  id: string;
  rowNum: number;
  tab: string;
  values: Record<string, string>;
}

export interface ListTransactionsOptions {
  tab: Tab;
  /** Financial year like FY26-27. Omit to search across all years. */
  fy?: string;
  /** Inclusive ISO date bounds, applied on top of the FY range. */
  from?: string;
  to?: string;
  /** "review" keeps only rows whose confidence is not "high". */
  status?: string;
  /** Expenses only: "true" keeps business rows, "false" keeps non-business rows. */
  business?: string;
  /** Case-insensitive text match against every column. */
  q?: string;
  /** Expenses only: exact category match. */
  category?: string;
}

export async function listTransactions(
  env: Env,
  opts: ListTransactionsOptions,
): Promise<{ rows: TransactionRow[]; total: number; months: Record<string, TransactionRow[]> }> {
  const { tab } = opts;
  const fyRange = opts.fy ? getFYDateRange(opts.fy) : null;
  const start = [fyRange?.start, opts.from].filter(Boolean).sort().pop();
  const end = [fyRange?.end, opts.to].filter(Boolean).sort()[0];
  const searchQuery = opts.q?.toLowerCase();

  const allRows = await getRows(tab, env);
  const cols = colsFor(tab);
  const transactions: TransactionRow[] = [];

  for (let i = 1; i < allRows.length; i++) {
    const row = allRows[i];
    if (!row || !row[0]) continue;

    const date = normalizeDate(row[0]);
    row[0] = date;
    if (start && date < start) continue;
    if (end && date > end) continue;

    const confidence = row[9] ?? "high";
    if (opts.status === "review" && confidence === "high") continue;

    if (tab === "Expenses" && opts.business !== undefined) {
      const bpct = row[4] ?? "100";
      if (opts.business === "true" && bpct === "0") continue;
      if (opts.business === "false" && bpct !== "0") continue;
    }

    if (tab === "Expenses" && opts.category && (row[2] ?? "") !== opts.category) continue;

    const obj = rowToObject(row, cols);

    if (searchQuery) {
      const matches = Object.values(obj).some((v) => v.toLowerCase().includes(searchQuery));
      if (!matches) continue;
    }

    transactions.push({ id: `${tab}-${i + 1}`, rowNum: i + 1, tab, values: obj });
  }

  transactions.sort((a, b) => (b.values.date ?? "").localeCompare(a.values.date ?? ""));

  const months: Record<string, TransactionRow[]> = {};
  for (const t of transactions) {
    const month = (t.values.date ?? "").slice(0, 7);
    if (!months[month]) months[month] = [];
    months[month]!.push(t);
  }

  return { rows: transactions, total: transactions.length, months };
}

export interface DashboardSummary {
  fy: string;
  income: { ytd_inr: number; by_client: Record<string, number> };
  expenses: { ytd_claimable: number; by_category: Record<string, number> };
  non_business_expenses: number;
  non_business_by_category: Record<string, number>;
  review_count: number;
}

export async function getDashboardSummary(env: Env, fy: string): Promise<DashboardSummary> {
  const { start, end } = getFYDateRange(fy);
  const [incomeRows, expenseRows] = await Promise.all([
    getRows("Income", env),
    getRows("Expenses", env),
  ]);

  let ytdIncomeInr = 0;
  const byClient: Record<string, number> = {};
  let incomeReviewCount = 0;

  for (let i = 1; i < incomeRows.length; i++) {
    const row = incomeRows[i];
    if (!row || !row[0]) continue;
    const d = normalizeDate(row[0]);
    if (d < start || d > end) continue;

    const inr = parseAmount(row[4]);
    if (!isNaN(inr)) {
      ytdIncomeInr += inr;
      const client = row[1] ?? "Unknown";
      byClient[client] = (byClient[client] ?? 0) + inr;
    }

    const confidence = row[9] ?? "high";
    if (confidence !== "high") incomeReviewCount++;
  }

  let ytdExpenses = 0;
  let nonBusinessExpenses = 0;
  const byCategory: Record<string, number> = {};
  const nonBusinessByCategory: Record<string, number> = {};
  let expenseReviewCount = 0;

  for (let i = 1; i < expenseRows.length; i++) {
    const row = expenseRows[i];
    if (!row || !row[0]) continue;
    const d2 = normalizeDate(row[0]);
    if (d2 < start || d2 > end) continue;

    const amountInr = parseAmount(row[3]);
    const bpct = row[4] ?? "100";
    const claimable = parseAmount(row[5]);

    if (bpct === "0") {
      if (!isNaN(amountInr)) {
        nonBusinessExpenses += amountInr;
        const category = row[2] ?? "other";
        nonBusinessByCategory[category] = (nonBusinessByCategory[category] ?? 0) + amountInr;
      }
    } else {
      if (!isNaN(claimable)) {
        ytdExpenses += claimable;
        const category = row[2] ?? "other";
        byCategory[category] = (byCategory[category] ?? 0) + claimable;
      }
    }

    const confidence = row[9] ?? "high";
    if (confidence !== "high") expenseReviewCount++;
  }

  return {
    fy,
    income: { ytd_inr: ytdIncomeInr, by_client: byClient },
    expenses: { ytd_claimable: ytdExpenses, by_category: byCategory },
    non_business_expenses: nonBusinessExpenses,
    non_business_by_category: nonBusinessByCategory,
    review_count: incomeReviewCount + expenseReviewCount,
  };
}

export interface MonthlyRow {
  month: string;
  income: number;
  expenses: number;
  businessExpenses: number;
  nonBusinessExpenses: number;
}

export async function getMonthlyBreakdown(env: Env, fy: string): Promise<MonthlyRow[]> {
  const { start, end } = getFYDateRange(fy);
  const [incomeRows, expenseRows] = await Promise.all([
    getRows("Income", env),
    getRows("Expenses", env),
  ]);

  const monthlyIncome: Record<string, number> = {};
  const monthlyBizExp: Record<string, number> = {};
  const monthlyNonBizExp: Record<string, number> = {};

  for (let i = 1; i < incomeRows.length; i++) {
    const row = incomeRows[i];
    if (!row || !row[0]) continue;
    const iDate = normalizeDate(row[0]);
    if (iDate < start || iDate > end) continue;

    const month = iDate.slice(0, 7);
    const inr = parseAmount(row[4]);
    if (!isNaN(inr)) monthlyIncome[month] = (monthlyIncome[month] ?? 0) + inr;
  }

  for (let i = 1; i < expenseRows.length; i++) {
    const row = expenseRows[i];
    if (!row || !row[0]) continue;
    const eDate = normalizeDate(row[0]);
    if (eDate < start || eDate > end) continue;

    const month = eDate.slice(0, 7);
    const bpct = row[4] ?? "100";
    const amount = parseAmount(row[3]);
    if (isNaN(amount)) continue;

    if (bpct === "0") {
      monthlyNonBizExp[month] = (monthlyNonBizExp[month] ?? 0) + amount;
    } else {
      const claimable = parseAmount(row[5]);
      monthlyBizExp[month] = (monthlyBizExp[month] ?? 0) + (isNaN(claimable) ? amount : claimable);
    }
  }

  const allMonths = new Set([
    ...Object.keys(monthlyIncome),
    ...Object.keys(monthlyBizExp),
    ...Object.keys(monthlyNonBizExp),
  ]);

  return [...allMonths].sort().map((month) => ({
    month,
    income: monthlyIncome[month] ?? 0,
    expenses: (monthlyBizExp[month] ?? 0) + (monthlyNonBizExp[month] ?? 0),
    businessExpenses: monthlyBizExp[month] ?? 0,
    nonBusinessExpenses: monthlyNonBizExp[month] ?? 0,
  }));
}

export interface AmountMatch extends TransactionRow {
  difference: number;
}

/** Income rows (any FY) whose net INR received is within `tolerance` of `amount`, closest first. */
export async function findIncomeByAmount(
  env: Env,
  amount: number,
  tolerance: number,
): Promise<AmountMatch[]> {
  const rows = await getRows("Income", env);
  const matches: AmountMatch[] = [];

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row || !row[0]) continue;
    const inr = parseAmount(row[4]);
    if (isNaN(inr)) continue;
    const difference = Math.abs(inr - amount);
    if (difference <= tolerance) {
      matches.push({
        id: `Income-${i + 1}`,
        rowNum: i + 1,
        tab: "Income",
        values: rowToObject(row, INCOME_COLS),
        difference,
      });
    }
  }

  return matches.sort((a, b) => a.difference - b.difference);
}

export interface TaxEstimate {
  fy: string;
  /** Gross the breakdown is computed on: the override if given, else the saved estimate. */
  gross: number | null;
  gross_source: "override" | "saved_estimate" | "none";
  saved_estimated_annual: number | null;
  ytd_income: number;
  tax_on_gross: TaxBreakdown | null;
  tax_on_ytd_income: TaxBreakdown;
}

export async function getTaxEstimate(
  env: Env,
  fy: string,
  grossOverride?: number,
): Promise<TaxEstimate> {
  const [stored, summary] = await Promise.all([
    env.FINANCE_KV.get(`tax_estimate_${fy}`),
    getDashboardSummary(env, fy),
  ]);
  const saved = stored ? parseFloat(stored) : null;
  const gross = grossOverride ?? saved;

  return {
    fy,
    gross,
    gross_source:
      grossOverride !== undefined ? "override" : saved !== null ? "saved_estimate" : "none",
    saved_estimated_annual: saved,
    ytd_income: summary.income.ytd_inr,
    tax_on_gross: gross !== null ? computeTax(gross) : null,
    tax_on_ytd_income: computeTax(summary.income.ytd_inr),
  };
}

export { getCurrentFY };
