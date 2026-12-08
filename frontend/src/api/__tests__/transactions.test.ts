import { describe, it, expect, vi, beforeEach } from "vitest";
import { api } from "../client";
import {
  getTransactions,
  updateTransaction,
  deleteTransaction,
  moveTransaction,
  getExpensePayments,
  addExpensePayment,
  deleteExpensePayment,
  replaceBill,
  attachFira,
  addManualPayment,
  downloadFiles,
} from "../transactions";

vi.mock("../client", () => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

const ok = <T>(data: T) => ({ data: { success: true, data } });

function formEntries(form: unknown): Record<string, FormDataEntryValue> {
  expect(form).toBeInstanceOf(FormData);
  return Object.fromEntries((form as FormData).entries());
}

const multipart = (timeout: number) => ({
  headers: { "Content-Type": "multipart/form-data" },
  timeout,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("getTransactions", () => {
  const payload = { rows: [], total: 0, months: {} };

  it("GETs with tab and fy only when no filters given", async () => {
    vi.mocked(api.get).mockResolvedValue(ok(payload));

    const result = await getTransactions("Income", "FY25-26");

    expect(api.get).toHaveBeenCalledWith("/transactions?tab=Income&fy=FY25-26");
    expect(result).toEqual(payload);
  });

  it("adds status, business and q filters, URL-encoded", async () => {
    vi.mocked(api.get).mockResolvedValue(ok(payload));

    await getTransactions("Expenses", "FY25-26", {
      status: "review",
      business: "yes",
      q: "aws & gcp",
    });

    const url = vi.mocked(api.get).mock.calls[0]![0] as string;
    const params = new URLSearchParams(url.split("?")[1]);
    expect(url.startsWith("/transactions?")).toBe(true);
    expect(Object.fromEntries(params)).toEqual({
      tab: "Expenses",
      fy: "FY25-26",
      status: "review",
      business: "yes",
      q: "aws & gcp",
    });
  });

  it("sends an empty business filter but omits empty status and q", async () => {
    vi.mocked(api.get).mockResolvedValue(ok(payload));

    await getTransactions("Expenses", "FY25-26", { status: "", business: "", q: "" });

    expect(api.get).toHaveBeenCalledWith("/transactions?tab=Expenses&fy=FY25-26&business=");
  });
});

describe("transaction mutations", () => {
  it("updateTransaction PATCHes the values array", async () => {
    vi.mocked(api.patch).mockResolvedValue({ data: { success: true } });

    await expect(updateTransaction("Income:5", ["a", "b"])).resolves.toBeUndefined();

    expect(api.patch).toHaveBeenCalledWith("/transactions/Income:5", { values: ["a", "b"] });
  });

  it("deleteTransaction DELETEs by id", async () => {
    vi.mocked(api.delete).mockResolvedValue({ data: { success: true } });

    await expect(deleteTransaction("Expenses:9")).resolves.toBeUndefined();

    expect(api.delete).toHaveBeenCalledWith("/transactions/Expenses:9");
  });

  it("moveTransaction PATCHes /move and returns the new split", async () => {
    vi.mocked(api.patch).mockResolvedValue(
      ok({ id: "Expenses:3", business_pct: "0", claimable_inr: "0" }),
    );

    const result = await moveTransaction("Expenses:3");

    expect(api.patch).toHaveBeenCalledWith("/transactions/Expenses:3/move");
    expect(result).toEqual({ id: "Expenses:3", business_pct: "0", claimable_inr: "0" });
  });

  it("propagates API errors", async () => {
    vi.mocked(api.delete).mockRejectedValue(new Error("403"));

    await expect(deleteTransaction("x")).rejects.toThrow("403");
  });
});

describe("expense payments", () => {
  const file = new File(["img"], "upi.png", { type: "image/png" });

  it("getExpensePayments unwraps the payments array", async () => {
    const payments = [{ paymentRow: 2, amount_inr: "100" }];
    vi.mocked(api.get).mockResolvedValue(ok({ payments }));

    const result = await getExpensePayments(12);

    expect(api.get).toHaveBeenCalledWith("/expenses/12/payments");
    expect(result).toEqual(payments);
  });

  it("addExpensePayment posts multipart with amount override and 120s timeout", async () => {
    const data = { paymentRowNum: 4, paymentKey: "k", status: "paid", totalPaid: 500 };
    vi.mocked(api.post).mockResolvedValue(ok(data));

    const result = await addExpensePayment(12, file, "500");

    const [url, form, config] = vi.mocked(api.post).mock.calls[0]!;
    expect(url).toBe("/expenses/12/payments");
    expect(formEntries(form)).toEqual({ file: expect.any(File), amount_override: "500" });
    expect((formEntries(form).file as File).name).toBe("upi.png");
    expect(config).toEqual(multipart(120_000));
    expect(result).toEqual(data);
  });

  it("addExpensePayment omits amount_override when not given", async () => {
    vi.mocked(api.post).mockResolvedValue(ok({}));

    await addExpensePayment(12, file);

    const form = vi.mocked(api.post).mock.calls[0]![1];
    expect(Object.keys(formEntries(form))).toEqual(["file"]);
  });

  it("deleteExpensePayment DELETEs the payment row and returns status", async () => {
    vi.mocked(api.delete).mockResolvedValue(ok({ deleted: true, status: "unpaid", totalPaid: 0 }));

    const result = await deleteExpensePayment(12, 7);

    expect(api.delete).toHaveBeenCalledWith("/expenses/12/payments/7");
    expect(result).toMatchObject({ status: "unpaid", totalPaid: 0 });
  });

  it("addManualPayment posts JSON to /manual", async () => {
    const body = { amount: "250", date: "2026-04-01", payment_method: "bank", reference: "UTR1" };
    vi.mocked(api.post).mockResolvedValue(
      ok({ paymentRowNum: 3, status: "partial", totalPaid: 250 }),
    );

    const result = await addManualPayment(12, body);

    expect(api.post).toHaveBeenCalledWith("/expenses/12/payments/manual", body);
    expect(result).toEqual({ paymentRowNum: 3, status: "partial", totalPaid: 250 });
  });
});

describe("file uploads", () => {
  const pdf = new File(["%PDF"], "bill.pdf", { type: "application/pdf" });

  it("replaceBill posts multipart to /bill with 120s timeout", async () => {
    const data = { fileKey: "bills/new.pdf", amount_inr: "999", status: "paid", totalPaid: 999 };
    vi.mocked(api.post).mockResolvedValue(ok(data));

    const result = await replaceBill(8, pdf);

    const [url, form, config] = vi.mocked(api.post).mock.calls[0]!;
    expect(url).toBe("/expenses/8/bill");
    expect((formEntries(form).file as File).name).toBe("bill.pdf");
    expect(config).toEqual(multipart(120_000));
    expect(result).toEqual(data);
  });

  it("attachFira posts multipart to /fira with 60s timeout", async () => {
    vi.mocked(api.post).mockResolvedValue(ok({ id: "Income:2", firaFileKey: "fira/a.pdf" }));

    const result = await attachFira("Income:2", pdf);

    const [url, form, config] = vi.mocked(api.post).mock.calls[0]!;
    expect(url).toBe("/transactions/Income:2/fira");
    expect((formEntries(form).file as File).name).toBe("bill.pdf");
    expect(config).toEqual(multipart(60_000));
    expect(result).toMatchObject({ firaFileKey: "fira/a.pdf" });
  });

  it("downloadFiles requests a blob for the given keys", async () => {
    const blob = new Blob(["zip"], { type: "application/zip" });
    vi.mocked(api.post).mockResolvedValue({ data: blob });

    const result = await downloadFiles(["a.pdf", "b.png"]);

    expect(api.post).toHaveBeenCalledWith(
      "/files/download",
      { keys: ["a.pdf", "b.png"] },
      { responseType: "blob" },
    );
    expect(result).toBe(blob);
  });
});
