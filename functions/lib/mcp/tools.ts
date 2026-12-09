import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Env } from "../types";
import type { McpProps } from "./types";
import { getPaymentsForExpense } from "../sheets";
import { todayIST } from "../fy";
import { writeManualExpense } from "../upload-pipeline";
import {
  findIncomeByAmount,
  getCurrentFY,
  getDashboardSummary,
  getMonthlyBreakdown,
  getTaxEstimate,
  listTransactions,
} from "../queries";
import type { Tab, TransactionRow } from "../queries";
import {
  EDITABLE_FIELDS,
  EXPENSE_CATEGORIES,
  addManualPayment,
  asSheetText,
  deleteTransaction,
  markReviewed,
  moveBusinessType,
  updateTransactionFields,
} from "../mutations";

const fySchema = z
  .string()
  .regex(/^FY\d{2}-\d{2}$/, "Use the form FY26-27")
  .describe("Indian financial year (April to March), e.g. FY26-27. Defaults to the current FY.");
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const paymentMethodSchema = z.enum(["upi", "card", "bank", "other"]);
const rowIdSchema = z
  .string()
  .regex(/^(Income|Expenses)-([2-9]|[1-9]\d+)$/, "Use an id like Income-12 or Expenses-34")
  .describe("Row id as returned by list_transactions, e.g. Income-12 or Expenses-34");
const expenseIdSchema = z
  .string()
  .regex(/^Expenses-([2-9]|[1-9]\d+)$/, "Use an expense id like Expenses-34")
  .describe("Expense row id as returned by list_transactions, e.g. Expenses-34");

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

function ok(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown): CallToolResult {
  const msg = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
}

function parseId(id: string): { tab: Tab; rowNum: number } {
  const [tab, num] = id.split("-") as [Tab, string];
  return { tab, rowNum: parseInt(num, 10) };
}

/** Drop storage keys and bookkeeping columns that only add noise for Claude. */
function compactRow(t: TransactionRow): Record<string, string | boolean> {
  const { file_key, fira_drive_url, added_at: _addedAt, ...rest } = t.values;
  const out: Record<string, string | boolean> = { id: t.id, ...rest, has_document: !!file_key };
  if (t.tab === "Income") out.has_fira = !!fira_drive_url;
  return out;
}

async function run(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
}

export function registerReadTools(server: McpServer, env: Env): void {
  server.registerTool(
    "list_transactions",
    {
      title: "List transactions",
      description:
        "List Income (client payments received via Skydo) or Expenses rows, newest first. " +
        "With no fy/from/to it covers the current financial year. Passing only from/to searches across all years. " +
        "Income amounts: inr_amount is net INR received; foreign_amount + currency is what the client paid. " +
        "Expenses: amount_inr is the full amount, claimable_inr the business share, business_pct 0 means non-business.",
      inputSchema: {
        tab: z.enum(["Income", "Expenses"]),
        fy: fySchema.optional(),
        from: dateSchema.optional().describe("Earliest date, inclusive (YYYY-MM-DD)"),
        to: dateSchema.optional().describe("Latest date, inclusive (YYYY-MM-DD)"),
        search: z
          .string()
          .optional()
          .describe(
            "Case-insensitive text match on any column (client, vendor, description, invoice no.)",
          ),
        category: z.enum(EXPENSE_CATEGORIES).optional().describe("Expenses only"),
        business: z
          .enum(["business", "non_business"])
          .optional()
          .describe("Expenses only: keep business or non-business rows"),
        needs_review: z
          .boolean()
          .optional()
          .describe("Only rows whose OCR confidence was not high"),
        limit: z.number().int().min(1).max(1000).default(200),
      },
      annotations: READ,
    },
    ({ tab, fy, from, to, search, category, business, needs_review, limit }) =>
      run(async () => {
        const result = await listTransactions(env, {
          tab,
          fy: fy ?? (from || to ? undefined : getCurrentFY()),
          from,
          to,
          q: search,
          category,
          business: business === undefined ? undefined : String(business === "business"),
          status: needs_review ? "review" : undefined,
        });
        return {
          total: result.total,
          returned: Math.min(result.total, limit),
          rows: result.rows.slice(0, limit).map(compactRow),
        };
      }),
  );

  server.registerTool(
    "get_summary",
    {
      title: "Financial year summary",
      description:
        "Dashboard totals for a financial year: income (net INR) by client, business expenses (claimable) by category, " +
        "non-business expenses by category, and how many rows need review.",
      inputSchema: { fy: fySchema.optional() },
      annotations: READ,
    },
    ({ fy }) => run(() => getDashboardSummary(env, fy ?? getCurrentFY())),
  );

  server.registerTool(
    "get_monthly_breakdown",
    {
      title: "Monthly income and expenses",
      description:
        "Month-by-month income (net INR), business expenses (claimable) and non-business expenses for a financial year.",
      inputSchema: { fy: fySchema.optional() },
      annotations: READ,
    },
    ({ fy }) =>
      run(async () => {
        const year = fy ?? getCurrentFY();
        return { fy: year, months: await getMonthlyBreakdown(env, year) };
      }),
  );

  server.registerTool(
    "get_expense_payments",
    {
      title: "Payments for an expense",
      description:
        "Payments recorded against one expense, with dates, amounts, methods and transaction references (UPI/UTR).",
      inputSchema: { expense_id: expenseIdSchema },
      annotations: READ,
    },
    ({ expense_id }) =>
      run(async () => {
        const payments = await getPaymentsForExpense(parseId(expense_id).rowNum, env);
        return {
          expense_id,
          payments: payments.map((p) => ({
            payment_row: p.paymentRow,
            date: p.date,
            amount_inr: p.amount_inr,
            payment_method: p.payment_method,
            reference: p.upi_txn_id,
            has_proof_document: !!p.file_key,
          })),
        };
      }),
  );

  server.registerTool(
    "find_income_by_amount",
    {
      title: "Find income by INR amount",
      description:
        "Find Income rows (any financial year) whose net INR received is within a tolerance of an amount, closest first. " +
        "Use it to match a Skydo payout, FIRA/BIRC or bank credit against the tracker.",
      inputSchema: {
        amount_inr: z.number().positive(),
        tolerance_inr: z
          .number()
          .min(0)
          .default(1)
          .describe("Allowed difference in INR (default 1)"),
      },
      annotations: READ,
    },
    ({ amount_inr, tolerance_inr }) =>
      run(async () => {
        const matches = await findIncomeByAmount(env, amount_inr, tolerance_inr);
        return {
          amount_inr,
          tolerance_inr,
          matches: matches.map((m) => ({ ...compactRow(m), difference: m.difference })),
        };
      }),
  );

  server.registerTool(
    "get_tax_estimate",
    {
      title: "Income tax estimate",
      description:
        "Income tax under the new regime, using the same calculation as the Tax Bucket page: Sec 44ADA presumptive " +
        "taxation (50% deemed profit up to ₹75L gross), slab-wise tax, surcharge, 4% cess and the Sec 87A rebate. " +
        "Computes tax on the saved estimated annual gross (or on `gross_inr` if given, for what-if questions) and on " +
        "income received so far in the year.",
      inputSchema: {
        fy: fySchema.optional(),
        gross_inr: z
          .number()
          .min(0)
          .optional()
          .describe("Gross receipts to compute tax on instead of the saved estimate"),
      },
      annotations: READ,
    },
    ({ fy, gross_inr }) => run(() => getTaxEstimate(env, fy ?? getCurrentFY(), gross_inr)),
  );
}

export function registerWriteTools(server: McpServer, env: Env): void {
  server.registerTool(
    "add_manual_expense",
    {
      title: "Add a bank-debit expense",
      description:
        "Record an expense that has no document (e.g. an amount debited directly from the bank). " +
        "It is saved as already paid, with the reference stored as its payment.",
      inputSchema: {
        amount_inr: z.number().positive(),
        description: z.string().min(1),
        reference: z.string().default("").describe("Bank/UPI transaction reference (UTR)"),
        date: dateSchema.optional().describe("Defaults to today (India time)"),
        category: z.enum(EXPENSE_CATEGORIES).default("other"),
        vendor: z.string().default(""),
        payment_method: paymentMethodSchema.default("bank"),
        business: z.boolean().default(true).describe("false for a personal (non-business) expense"),
      },
      annotations: WRITE,
    },
    (args) =>
      run(async () => {
        const result = await writeManualExpense(
          {
            date: args.date ?? todayIST(),
            amount: args.amount_inr,
            description: asSheetText(args.description),
            reference: asSheetText(args.reference),
            category: args.category,
            vendor: asSheetText(args.vendor),
            paymentMethod: args.payment_method,
            businessPct: args.business ? 100 : 0,
          },
          env,
        );
        return {
          id: `Expenses-${result.rowNum}`,
          payment_status: result.status,
          total_paid: result.totalPaid,
        };
      }),
  );

  server.registerTool(
    "add_manual_payment",
    {
      title: "Add a payment to an expense",
      description:
        "Record a payment (amount + transaction reference) against an existing expense. Payment status is recalculated.",
      inputSchema: {
        expense_id: expenseIdSchema,
        amount_inr: z.number().positive(),
        reference: z.string().min(1).describe("Bank/UPI transaction reference (UTR)"),
        date: dateSchema.optional().describe("Defaults to the expense date"),
        payment_method: paymentMethodSchema.default("upi"),
      },
      annotations: WRITE,
    },
    ({ expense_id, amount_inr, reference, date, payment_method }) =>
      run(async () => {
        const result = await addManualPayment(env, parseId(expense_id).rowNum, {
          amount: String(amount_inr),
          reference,
          date,
          payment_method,
        });
        return { expense_id, payment_status: result.status, total_paid: result.totalPaid };
      }),
  );

  server.registerTool(
    "update_transaction",
    {
      title: "Edit a transaction",
      description:
        `Change fields on one Income or Expenses row; unspecified fields are kept. ` +
        `Editable on Income: ${EDITABLE_FIELDS.Income.join(", ")}. ` +
        `Editable on Expenses: ${EDITABLE_FIELDS.Expenses.join(", ")}. ` +
        "Claimable amount and payment status are recalculated automatically. " +
        "confidence (high, medium, low) controls the review flag: anything but high shows as needing review. " +
        "Returns the row before and after.",
      inputSchema: {
        id: rowIdSchema,
        fields: z
          .record(z.union([z.string(), z.number()]))
          .describe('Column name to new value, e.g. {"category": "software", "vendor": "AWS"}'),
      },
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    },
    ({ id, fields }) =>
      run(async () => {
        const { tab, rowNum } = parseId(id);
        const asStrings = Object.fromEntries(
          Object.entries(fields).map(([k, v]) => [k, String(v)]),
        );
        return { id, ...(await updateTransactionFields(env, tab, rowNum, asStrings)) };
      }),
  );

  server.registerTool(
    "move_business_type",
    {
      title: "Switch business / non-business",
      description:
        "Toggle an expense between business (100% claimable) and non-business (0% claimable).",
      inputSchema: { expense_id: expenseIdSchema },
      annotations: WRITE,
    },
    ({ expense_id }) =>
      run(async () => ({
        expense_id,
        ...(await moveBusinessType(env, parseId(expense_id).rowNum)),
      })),
  );
}

export function registerReviewTool(server: McpServer, env: Env): void {
  server.registerTool(
    "mark_reviewed",
    {
      title: "Mark rows as reviewed",
      description:
        "Clear the 'needs review' flag on one or more Income or Expenses rows (sets confidence to high). " +
        "Use after checking rows listed by list_transactions with needs_review. Other fields are unchanged.",
      inputSchema: {
        ids: z.array(rowIdSchema).min(1).max(50).describe('Row ids, e.g. ["Expenses-125"]'),
      },
      annotations: { ...WRITE, idempotentHint: true },
    },
    ({ ids }) =>
      run(async () => {
        const results: Array<{ id: string; reviewed: boolean; error?: string }> = [];
        for (const id of [...new Set(ids)]) {
          const { tab, rowNum } = parseId(id);
          try {
            await markReviewed(env, tab, rowNum);
            results.push({ id, reviewed: true });
          } catch (err) {
            results.push({
              id,
              reviewed: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return { reviewed: results.filter((r) => r.reviewed).length, results };
      }),
  );
}

export function registerDeleteTool(server: McpServer, env: Env): void {
  server.registerTool(
    "delete_transaction",
    {
      title: "Delete a transaction",
      description:
        "Permanently delete one Income or Expenses row, its document and FIRA files and, for expenses, its " +
        "payments. This cannot be undone. Before calling, show the user the row (date, description or client, " +
        "amount) and get explicit confirmation. Pass the row's INR amount (amount_inr for expenses, inr_amount " +
        "for income) as expected_amount_inr; if it doesn't match, nothing is deleted.",
      inputSchema: {
        id: rowIdSchema,
        expected_amount_inr: z.number().describe("The row's current INR amount, as a safety check"),
      },
      annotations: { ...WRITE, destructiveHint: true, idempotentHint: false },
    },
    ({ id, expected_amount_inr }) =>
      run(async () => {
        const { tab, rowNum } = parseId(id);
        const result = await deleteTransaction(env, tab, rowNum, {
          expectedAmountInr: expected_amount_inr,
        });
        return { id, ...result };
      }),
  );
}

export function registerTools(server: McpServer, env: Env, props: McpProps): void {
  registerReadTools(server, env);
  // CA logins get read-only access, mirroring the ownerOnly rule on the REST API.
  if (props.role === "owner") {
    registerWriteTools(server, env);
    registerReviewTool(server, env);
    registerDeleteTool(server, env);
  }
}
