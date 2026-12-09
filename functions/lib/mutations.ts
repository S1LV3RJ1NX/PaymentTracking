import type { Env } from "./types";
import { ExpenseResultSchema } from "./types";
import {
  appendRow,
  deleteRow,
  getPaymentsForExpense,
  getRow,
  recalcPaymentStatus,
  updateCell,
  updateRow,
} from "./sheets";
import { deleteFromR2 } from "./storage";
import { colsFor, normalizeDate, parseAmount, rowToObject } from "./queries";
import type { Tab } from "./queries";

export const EXPENSE_CATEGORIES = ExpenseResultSchema.shape.category.options;

/** Columns that may be edited directly. Others are derived (claimable, payment status) or system-managed. */
export const EDITABLE_FIELDS: Record<Tab, readonly string[]> = {
  Income: [
    "date",
    "client",
    "invoice_number",
    "foreign_amount",
    "currency",
    "inr_amount",
    "skydo_prn",
    "fira_ref",
    "confidence",
  ],
  Expenses: [
    "date",
    "description",
    "category",
    "amount_inr",
    "business_pct",
    "paid_via",
    "vendor",
    "confidence",
  ],
};

/** Rows whose confidence isn't "high" are flagged for review in the app. */
export const CONFIDENCE_LEVELS = ["high", "medium", "low"] as const;

export class MutationError extends Error {}

/** Row 1 is the header; data rows start at 2. */
function assertDataRow(tab: Tab, rowNum: number): void {
  if (!Number.isInteger(rowNum) || rowNum < 2) {
    throw new MutationError(`${tab} row ${rowNum} is not a data row`);
  }
}

/**
 * Sheets writes use USER_ENTERED, so text starting with = + - @ would be stored as a live
 * formula. A leading apostrophe makes Sheets keep it as plain text (and isn't displayed).
 */
export function asSheetText(value: string): string {
  return /^[=+\-@]/.test(value) ? `'${value}` : value;
}

export interface ManualPaymentInput {
  amount: string;
  reference: string;
  date?: string;
  payment_method?: string;
}

export async function addManualPayment(
  env: Env,
  expenseRowNum: number,
  input: ManualPaymentInput,
): Promise<{ paymentRowNum: number; status: string; totalPaid: number }> {
  assertDataRow("Expenses", expenseRowNum);
  const expRow = await getRow("Expenses", expenseRowNum, env);
  if (!expRow[0]) throw new MutationError(`Expenses row ${expenseRowNum} not found`);
  const expDate = normalizeDate(expRow[0] ?? new Date().toISOString().slice(0, 10));
  const paymentDate = input.date || expDate;

  const now = new Date().toISOString();
  const paymentRow = [
    String(expenseRowNum),
    paymentDate,
    input.amount,
    input.payment_method ?? "upi",
    asSheetText(input.reference),
    "",
    "manual",
    now,
  ];
  const paymentRowNum = await appendRow("Payments", paymentRow, env);
  const { status, totalPaid } = await recalcPaymentStatus(expenseRowNum, env);
  return { paymentRowNum, status, totalPaid };
}

/** Toggle an expense between business (100%) and non-business (0%). */
export async function moveBusinessType(
  env: Env,
  expenseRowNum: number,
): Promise<{ business_pct: string; claimable_inr: string }> {
  assertDataRow("Expenses", expenseRowNum);
  const row = await getRow("Expenses", expenseRowNum, env);
  if (!row[0]) throw new MutationError(`Expenses row ${expenseRowNum} not found`);
  const currentPct = row[4] ?? "100";
  const newPct = currentPct === "0" ? "100" : "0";
  const amount = parseAmount(row[3]);
  const newClaimable = String(amount * (parseInt(newPct) / 100));

  const updated = [...row];
  updated[4] = newPct;
  updated[5] = newClaimable;
  await updateRow("Expenses", expenseRowNum, updated, env);

  return { business_pct: newPct, claimable_inr: newClaimable };
}

function validateField(tab: Tab, field: string, value: string): string {
  if (!EDITABLE_FIELDS[tab].includes(field)) {
    throw new MutationError(
      `${field} cannot be edited on ${tab}. Editable fields: ${EDITABLE_FIELDS[tab].join(", ")}`,
    );
  }
  if (field === "date") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new MutationError("date must be YYYY-MM-DD");
    return value;
  }
  if (["amount_inr", "inr_amount", "foreign_amount"].includes(field)) {
    if (!/^-?[\d,]+(\.\d+)?$/.test(value)) throw new MutationError(`${field} must be a number`);
    return value.replace(/,/g, "");
  }
  if (field === "business_pct") {
    const pct = Number(value);
    if (value === "" || isNaN(pct) || pct < 0 || pct > 100) {
      throw new MutationError("business_pct must be 0 to 100");
    }
    return String(pct);
  }
  if (field === "category") {
    if (!(EXPENSE_CATEGORIES as readonly string[]).includes(value)) {
      throw new MutationError(`category must be one of: ${EXPENSE_CATEGORIES.join(", ")}`);
    }
    return value;
  }
  if (field === "confidence") {
    const level = value.toLowerCase();
    if (!(CONFIDENCE_LEVELS as readonly string[]).includes(level)) {
      throw new MutationError(`confidence must be one of: ${CONFIDENCE_LEVELS.join(", ")}`);
    }
    return level;
  }
  if (field === "currency") return asSheetText(value.toUpperCase());
  return asSheetText(value);
}

/**
 * Merge `fields` (by column name) into an existing row. For expenses, claimable is
 * recomputed from amount and business %, and payment status is recalculated when the
 * amount changes.
 */
export async function updateTransactionFields(
  env: Env,
  tab: Tab,
  rowNum: number,
  fields: Record<string, string>,
): Promise<{ before: Record<string, string>; after: Record<string, string> }> {
  const entries = Object.entries(fields);
  if (entries.length === 0) throw new MutationError("No fields to update");

  assertDataRow(tab, rowNum);
  const cols = colsFor(tab);
  const row = await getRow(tab, rowNum, env);
  if (!row[0]) throw new MutationError(`${tab} row ${rowNum} not found`);

  const updated = cols.map((_, i) => row[i] ?? "");
  for (const [field, raw] of entries) {
    updated[cols.indexOf(field)] = validateField(tab, field, String(raw).trim());
  }

  if (tab === "Expenses") {
    const amount = parseAmount(updated[3]);
    const pct = Number(updated[4] || "100");
    updated[5] = isNaN(amount) ? "" : String(amount * (pct / 100));
  }

  await updateRow(tab, rowNum, updated, env);

  if (tab === "Expenses" && "amount_inr" in fields) {
    const { status, totalPaid } = await recalcPaymentStatus(rowNum, env);
    updated[11] = status;
    updated[12] = String(totalPaid);
  }

  return { before: rowToObject(row, cols), after: rowToObject(updated, cols) };
}

/** Clear the review flag (confidence column J) on a row, after checking it exists. */
export async function markReviewed(env: Env, tab: Tab, rowNum: number): Promise<void> {
  assertDataRow(tab, rowNum);
  const row = await getRow(tab, rowNum, env);
  if (!row[0]) throw new MutationError(`${tab} row ${rowNum} not found`);
  await updateCell(tab, rowNum, "J", "high", env);
}

export interface DeleteTransactionOptions {
  /**
   * Guard against deleting the wrong row (e.g. a stale id): the row's INR amount must match
   * within ₹1, and the row must exist. Used by Claude; the web app deletes the row it shows.
   */
  expectedAmountInr?: number;
}

/**
 * Delete an Income or Expenses row and everything attached to it: its document and FIRA files
 * in R2 and, for expenses, its payment rows and their proof files. Rows are cleared rather than
 * removed so other rows keep their numbers (payments reference expenses by row number).
 */
export async function deleteTransaction(
  env: Env,
  tab: Tab,
  rowNum: number,
  options: DeleteTransactionOptions = {},
): Promise<{ deleted: Record<string, string>; fileDeleted: boolean; paymentsDeleted: number }> {
  const row = await getRow(tab, rowNum, env);

  if (options.expectedAmountInr !== undefined) {
    assertDataRow(tab, rowNum);
    if (!row[0]) throw new MutationError(`${tab} row ${rowNum} not found`);
    const actual = parseAmount(row[tab === "Income" ? 4 : 3]);
    if (isNaN(actual) || Math.abs(actual - options.expectedAmountInr) >= 1) {
      throw new MutationError(
        `${tab} row ${rowNum} has amount ${row[tab === "Income" ? 4 : 3] || "(blank)"}, ` +
          `not ${options.expectedAmountInr}; nothing was deleted`,
      );
    }
  }

  const fileKey = row[8] ?? "";
  const firaKeys =
    tab === "Income"
      ? (row[6] ?? "")
          .split(",")
          .map((k) => k.trim())
          .filter(Boolean)
      : [];

  for (const key of [fileKey, ...firaKeys].filter(Boolean)) {
    try {
      await deleteFromR2(key, env);
    } catch (r2Err) {
      console.error("[transactions/delete] R2 cleanup failed (continuing):", r2Err);
    }
  }

  let paymentsDeleted = 0;
  if (tab === "Expenses") {
    try {
      const payments = await getPaymentsForExpense(rowNum, env);
      for (const p of payments) {
        if (p.file_key) {
          try {
            await deleteFromR2(p.file_key, env);
          } catch {
            /* continue */
          }
        }
        await deleteRow("Payments", p.paymentRow, env);
        paymentsDeleted++;
      }
    } catch (payErr) {
      console.error("[transactions/delete] Payment cleanup failed (continuing):", payErr);
    }
  }

  await deleteRow(tab, rowNum, env);
  return { deleted: rowToObject(row, colsFor(tab)), fileDeleted: !!fileKey, paymentsDeleted };
}
