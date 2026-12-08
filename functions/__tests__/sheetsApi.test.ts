import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  appendRow,
  getRows,
  updateRow,
  getRow,
  deleteRow,
  updateCell,
  getPaymentsForExpense,
  recalcPaymentStatus,
  findRowByNetInr,
  updateFiraColumns,
  PAYMENT_COLS,
} from "../lib/sheets";
import { getAccessToken } from "../lib/google-auth";
import type { Env } from "../lib/types";

vi.mock("../lib/google-auth", () => ({
  getAccessToken: vi.fn().mockResolvedValue("tok"),
}));

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const env: Env = {
  FINANCE_KV: {} as KVNamespace,
  FINANCE_R2: {} as R2Bucket,
  JWT_SECRET: "test-secret",
  ADMIN_PASSWORD_HASH: "hash",
  CA_PASSWORD_HASH: "hash",
  ANTHROPIC_API_KEY: "key",
  GOOGLE_SERVICE_ACCOUNT_EMAIL: "sa@test.iam.gserviceaccount.com",
  GOOGLE_PRIVATE_KEY: "unused",
  GOOGLE_SHEET_ID: "sheet-123",
};

const BASE = "https://sheets.googleapis.com/v4/spreadsheets/sheet-123/values";

type FetchInit = { method?: string; headers: Record<string, string>; body?: string };

function ok(json: unknown = {}) {
  return { ok: true, status: 200, json: async () => json, text: async () => "" };
}

function fail(status: number, text: string) {
  return { ok: false, status, json: async () => ({}), text: async () => text };
}

function call(i: number): [string, FetchInit] {
  return mockFetch.mock.calls[i] as [string, FetchInit];
}

beforeEach(() => {
  mockFetch.mockReset();
  vi.mocked(getAccessToken).mockClear();
});

describe("appendRow", () => {
  it("POSTs to the append endpoint and parses the row number", async () => {
    mockFetch.mockResolvedValueOnce(ok({ updates: { updatedRange: "Income!A42:K42" } }));

    const row = await appendRow("Income", ["a", "b"], env);

    expect(row).toBe(42);
    expect(getAccessToken).toHaveBeenCalledWith(env);
    const [url, init] = call(0);
    expect(url).toBe(
      `${BASE}/${encodeURIComponent("Income!A:Z")}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
    );
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      Authorization: "Bearer tok",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(init.body!)).toEqual({ values: [["a", "b"]] });
  });

  it("returns -1 when updatedRange does not match the expected pattern", async () => {
    mockFetch.mockResolvedValueOnce(ok({ updates: { updatedRange: "Income!B5:K5" } }));
    expect(await appendRow("Income", ["x"], env)).toBe(-1);
  });

  it("returns -1 when updates is missing", async () => {
    mockFetch.mockResolvedValueOnce(ok({}));
    expect(await appendRow("Income", ["x"], env)).toBe(-1);
  });

  it("throws with status and body on non-ok response", async () => {
    mockFetch.mockResolvedValueOnce(fail(500, "boom"));
    await expect(appendRow("Income", ["x"], env)).rejects.toThrow("Sheets append failed: 500 boom");
  });
});

describe("getRows", () => {
  it("GETs formatted values for the whole tab", async () => {
    mockFetch.mockResolvedValueOnce(ok({ values: [["h"], ["v"]] }));

    const rows = await getRows("My Tab", env);

    expect(rows).toEqual([["h"], ["v"]]);
    const [url, init] = call(0);
    expect(url).toBe(
      `${BASE}/My%20Tab!A%3AZ?valueRenderOption=FORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`,
    );
    expect(init.method).toBeUndefined();
    expect(init.headers).toEqual({ Authorization: "Bearer tok" });
  });

  it("returns [] when values is missing", async () => {
    mockFetch.mockResolvedValueOnce(ok({}));
    expect(await getRows("Income", env)).toEqual([]);
  });

  it("throws on non-ok response", async () => {
    mockFetch.mockResolvedValueOnce(fail(404, "not found"));
    await expect(getRows("Income", env)).rejects.toThrow("Sheets get failed: 404 not found");
  });
});

describe("updateRow", () => {
  it("PUTs the row values to the encoded row range", async () => {
    mockFetch.mockResolvedValueOnce(ok());

    await updateRow("Expenses", 7, ["a", "b", "c"], env);

    const [url, init] = call(0);
    expect(url).toBe(
      `${BASE}/${encodeURIComponent("Expenses!A7:Z7")}?valueInputOption=USER_ENTERED`,
    );
    expect(init.method).toBe("PUT");
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body!)).toEqual({ values: [["a", "b", "c"]] });
  });

  it("throws on non-ok response", async () => {
    mockFetch.mockResolvedValueOnce(fail(400, "bad"));
    await expect(updateRow("Expenses", 7, [], env)).rejects.toThrow(
      "Sheets update failed: 400 bad",
    );
  });
});

describe("getRow", () => {
  it("returns the first row of the response", async () => {
    mockFetch.mockResolvedValueOnce(ok({ values: [["x", "y"]] }));

    expect(await getRow("Expenses", 3, env)).toEqual(["x", "y"]);
    const [url, init] = call(0);
    expect(url).toBe(
      `${BASE}/${encodeURIComponent("Expenses!A3:Z3")}?valueRenderOption=FORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`,
    );
    expect(init.headers).toEqual({ Authorization: "Bearer tok" });
  });

  it("returns [] for an empty row", async () => {
    mockFetch.mockResolvedValueOnce(ok({}));
    expect(await getRow("Expenses", 3, env)).toEqual([]);
  });

  it("throws on non-ok response", async () => {
    mockFetch.mockResolvedValueOnce(fail(403, "denied"));
    await expect(getRow("Expenses", 3, env)).rejects.toThrow("Sheets getRow failed: 403 denied");
  });
});

describe("deleteRow", () => {
  it("POSTs to the clear endpoint for the row", async () => {
    mockFetch.mockResolvedValueOnce(ok());

    await deleteRow("Payments", 9, env);

    const [url, init] = call(0);
    expect(url).toBe(`${BASE}/${encodeURIComponent("Payments!A9:Z9")}:clear`);
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ Authorization: "Bearer tok" });
    expect(init.body).toBeUndefined();
  });

  it("throws on non-ok response", async () => {
    mockFetch.mockResolvedValueOnce(fail(500, "err"));
    await expect(deleteRow("Payments", 9, env)).rejects.toThrow("Sheets delete failed: 500 err");
  });
});

describe("updateCell", () => {
  it("PUTs a single value to the encoded cell range", async () => {
    mockFetch.mockResolvedValueOnce(ok());

    await updateCell("Expenses", 4, "L", "paid", env);

    const [url, init] = call(0);
    expect(url).toBe(`${BASE}/Expenses!L4?valueInputOption=USER_ENTERED`);
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body!)).toEqual({ values: [["paid"]] });
  });

  it("throws on non-ok response", async () => {
    mockFetch.mockResolvedValueOnce(fail(429, "rate limited"));
    await expect(updateCell("Expenses", 4, "L", "paid", env)).rejects.toThrow(
      "Sheets updateCell failed: 429 rate limited",
    );
  });
});

describe("PAYMENT_COLS", () => {
  it("lists payment columns in sheet order", () => {
    expect(PAYMENT_COLS).toEqual([
      "expense_row",
      "date",
      "amount_inr",
      "payment_method",
      "upi_txn_id",
      "file_key",
      "confidence",
      "added_at",
    ]);
  });
});

describe("getPaymentsForExpense", () => {
  it("filters by expense row, skips header and empty rows, and maps columns", async () => {
    mockFetch.mockResolvedValueOnce(
      ok({
        values: [
          PAYMENT_COLS,
          ["5", "2026-01-01", "1,000", "UPI", "txn1", "k1", "0.9", "t1"],
          [],
          ["", "2026-01-02", "50"],
          ["6", "2026-01-03", "200", "Cash", "", "", "", ""],
          ["5", "2026-01-04", "250"],
        ],
      }),
    );

    const result = await getPaymentsForExpense(5, env);

    expect(call(0)[0]).toContain(encodeURIComponent("Payments!A:Z"));
    expect(result).toEqual([
      {
        paymentRow: 2,
        expense_row: "5",
        date: "2026-01-01",
        amount_inr: "1,000",
        payment_method: "UPI",
        upi_txn_id: "txn1",
        file_key: "k1",
        confidence: "0.9",
        added_at: "t1",
      },
      {
        paymentRow: 6,
        expense_row: "5",
        date: "2026-01-04",
        amount_inr: "250",
        payment_method: "",
        upi_txn_id: "",
        file_key: "",
        confidence: "",
        added_at: "",
      },
    ]);
  });

  it("returns [] when the sheet is empty", async () => {
    mockFetch.mockResolvedValueOnce(ok({}));
    expect(await getPaymentsForExpense(5, env)).toEqual([]);
  });
});

describe("recalcPaymentStatus", () => {
  function setup(paymentAmounts: string[], invoiceAmt: string | undefined) {
    const paymentRows = paymentAmounts.map((a) => ["3", "2026-01-01", a]);
    const expRow = ["2026-01-01", "Vendor", "desc"];
    if (invoiceAmt !== undefined) expRow.push(invoiceAmt);
    mockFetch
      .mockResolvedValueOnce(ok({ values: [PAYMENT_COLS, ...paymentRows] }))
      .mockResolvedValueOnce(ok({ values: [expRow] }))
      .mockResolvedValueOnce(ok())
      .mockResolvedValueOnce(ok());
  }

  function expectCellWrites(status: string, total: string) {
    expect(mockFetch).toHaveBeenCalledTimes(4);
    expect(call(1)[0]).toContain(encodeURIComponent("Expenses!A3:Z3"));
    const [lUrl, lInit] = call(2);
    expect(lUrl).toBe(`${BASE}/Expenses!L3?valueInputOption=USER_ENTERED`);
    expect(lInit.method).toBe("PUT");
    expect(JSON.parse(lInit.body!)).toEqual({ values: [[status]] });
    const [mUrl, mInit] = call(3);
    expect(mUrl).toBe(`${BASE}/Expenses!M3?valueInputOption=USER_ENTERED`);
    expect(JSON.parse(mInit.body!)).toEqual({ values: [[total]] });
  }

  it("marks unpaid when there are no payments", async () => {
    setup([], "1000");
    expect(await recalcPaymentStatus(3, env)).toEqual({ status: "unpaid", totalPaid: 0 });
    expectCellWrites("unpaid", "0");
  });

  it("marks paid when total is within ±1 of the invoice amount", async () => {
    setup(["600", "399.5"], "1000");
    expect(await recalcPaymentStatus(3, env)).toEqual({ status: "paid", totalPaid: 999.5 });
    expectCellWrites("paid", "999.5");
  });

  it("marks paid slightly above the invoice amount", async () => {
    setup(["1000.75"], "1000");
    expect((await recalcPaymentStatus(3, env)).status).toBe("paid");
  });

  it("marks partial when total is below the invoice amount", async () => {
    setup(["400"], "1000");
    expect(await recalcPaymentStatus(3, env)).toEqual({ status: "partial", totalPaid: 400 });
    expectCellWrites("partial", "400");
  });

  it("marks overpaid when total exceeds the invoice amount", async () => {
    setup(["1200"], "1000");
    expect(await recalcPaymentStatus(3, env)).toEqual({ status: "overpaid", totalPaid: 1200 });
    expectCellWrites("overpaid", "1200");
  });

  it("strips commas from payment and invoice amounts and ignores non-numeric payments", async () => {
    setup(["1,00,000", "50,000.25", "n/a"], "1,50,000");
    expect(await recalcPaymentStatus(3, env)).toEqual({
      status: "paid",
      totalPaid: 150000.25,
    });
    expectCellWrites("paid", "150000.25");
  });

  it("rounds the written total to two decimals", async () => {
    setup(["0.1", "0.2"], "1000");
    await recalcPaymentStatus(3, env);
    expectCellWrites("partial", "0.3");
  });

  it("marks an expense with no recorded amount as paid once a payment exists", async () => {
    setup(["100"], undefined);
    expect((await recalcPaymentStatus(3, env)).status).toBe("paid");
  });

  it("marks an expense with a blank amount as paid, not overpaid", async () => {
    setup(["100"], "");
    expect((await recalcPaymentStatus(3, env)).status).toBe("paid");
  });

  it("reads amounts formatted with a currency symbol", async () => {
    setup(["₹400", "₹600"], "₹1,000");
    expect(await recalcPaymentStatus(3, env)).toEqual({ status: "paid", totalPaid: 1000 });
  });
});

describe("findRowByNetInr", () => {
  const rows = [
    ["date", "client", "inv", "usd", "inr"],
    ["2026-01-01", "A", "I1", "10", ""],
    [],
    ["2026-01-02", "B", "I2", "20", "1,23,456.50"],
    ["2026-01-03", "C", "I3", "30", "5000"],
  ];

  it("matches within tolerance, skipping empty cells and rows", async () => {
    mockFetch.mockResolvedValueOnce(ok({ values: rows }));

    const match = await findRowByNetInr("Income", 123457.2, env);

    expect(match).toEqual({ rowNum: 4, row: rows[3] });
    expect(call(0)[0]).toContain(encodeURIComponent("Income!A:Z"));
  });

  it("returns null when the difference is exactly the tolerance", async () => {
    mockFetch.mockResolvedValueOnce(ok({ values: rows }));
    expect(await findRowByNetInr("Income", 5001, env)).toBeNull();
  });

  it("returns null for an empty sheet", async () => {
    mockFetch.mockResolvedValueOnce(ok({}));
    expect(await findRowByNetInr("Income", 5000, env)).toBeNull();
  });
});

describe("updateFiraColumns", () => {
  it("PUTs url and ref to Income columns G:H", async () => {
    mockFetch.mockResolvedValueOnce(ok());

    await updateFiraColumns(8, "https://drive/x", "REF1", env);

    const [url, init] = call(0);
    expect(url).toBe(`${BASE}/${encodeURIComponent("Income!G8:H8")}?valueInputOption=USER_ENTERED`);
    expect(init.method).toBe("PUT");
    expect(init.headers).toEqual({
      Authorization: "Bearer tok",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(init.body!)).toEqual({ values: [["https://drive/x", "REF1"]] });
  });

  it("throws on non-ok response", async () => {
    mockFetch.mockResolvedValueOnce(fail(500, "nope"));
    await expect(updateFiraColumns(8, "u", "r", env)).rejects.toThrow(
      "Sheets update FIRA columns failed: 500 nope",
    );
  });
});
