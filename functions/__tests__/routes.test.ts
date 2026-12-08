import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { hash } from "bcryptjs";
import { ZodError } from "zod";
import { unzipSync, strFromU8 } from "fflate";
import { app } from "../lib/hono";
import {
  getRow,
  getRows,
  updateRow,
  updateCell,
  deleteRow,
  appendRow,
  getPaymentsForExpense,
  recalcPaymentStatus,
} from "../lib/sheets";
import { extractDocument } from "../lib/ocr";
import { deleteFromR2, getFromR2, uploadRawToR2 } from "../lib/storage";
import {
  runExtractPipeline,
  confirmAndWriteToSheets,
  writeManualExpense,
} from "../lib/upload-pipeline";
import { getCurrentFY } from "../lib/fy";
import type * as Fy from "../lib/fy";
import type { Env } from "../lib/types";

interface JsonBody {
  success: boolean;
  code?: string;
  error?: string;
  data?: Record<string, unknown> & { token?: string };
}

vi.mock("../lib/sheets", () => ({
  getRows: vi.fn(),
  getRow: vi.fn(),
  updateRow: vi.fn(),
  updateCell: vi.fn(),
  deleteRow: vi.fn(),
  appendRow: vi.fn(),
  getPaymentsForExpense: vi.fn(),
  recalcPaymentStatus: vi.fn(),
  findRowByNetInr: vi.fn(),
  updateFiraColumns: vi.fn(),
}));

vi.mock("../lib/ocr", () => ({
  extractDocument: vi.fn(),
}));

vi.mock("../lib/storage", () => ({
  uploadToR2: vi.fn(),
  uploadRawToR2: vi.fn(),
  deleteFromR2: vi.fn(),
  getFromR2: vi.fn(),
}));

vi.mock("../lib/upload-pipeline", () => ({
  runExtractPipeline: vi.fn(),
  confirmAndWriteToSheets: vi.fn(),
  writeManualExpense: vi.fn(),
}));

vi.mock("../lib/fy", async (importOriginal) => {
  const actual = await importOriginal<typeof Fy>();
  return { ...actual, getCurrentFY: vi.fn(actual.getCurrentFY) };
});

const actualFy = await vi.importActual<typeof Fy>("../lib/fy");

const kvGet = vi.fn();
const kvPut = vi.fn();

const TEST_ENV: Env = {
  JWT_SECRET: "test-secret-that-is-at-least-32-characters-long",
  ADMIN_PASSWORD_HASH: "",
  CA_PASSWORD_HASH: "",
  FINANCE_KV: { get: kvGet, put: kvPut } as unknown as KVNamespace,
  FINANCE_R2: {} as R2Bucket,
  ANTHROPIC_API_KEY: "sk-ant-test",
  GOOGLE_SERVICE_ACCOUNT_EMAIL: "test@test.iam.gserviceaccount.com",
  GOOGLE_PRIVATE_KEY: "fake-key",
  GOOGLE_SHEET_ID: "fake-sheet-id",
};

const EXPENSE_ROW = [
  "2026-03-15",
  "Old desc",
  "software",
  "1000",
  "100",
  "1000",
  "upi",
  "Old Vendor",
  "FY25-26/Expenses/old.pdf",
  "medium",
  "ts",
  "unpaid",
  "0",
];

const INCOME_ROW = [
  "2026-03-15",
  "Client",
  "INV-1",
  "5000",
  "419355",
  "PRN",
  "",
  "",
  "FY25-26/Invoices-Received/inv.pdf",
  "high",
  "ts",
  "USD",
];

let ownerToken: string;
let caToken: string;

async function login(username: string, password: string): Promise<string> {
  const res = await app.request(
    "/api/auth/login",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    },
    TEST_ENV,
  );
  return ((await res.json()) as JsonBody).data!.token!;
}

beforeAll(async () => {
  TEST_ENV.ADMIN_PASSWORD_HASH = await hash("owner-pass", 10);
  TEST_ENV.CA_PASSWORD_HASH = await hash("ca-pass", 10);
  ownerToken = await login("prathamesh", "owner-pass");
  caToken = await login("kothari_ca", "ca-pass");
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});

  vi.mocked(getCurrentFY).mockImplementation(actualFy.getCurrentFY);
  vi.mocked(getRow).mockResolvedValue([...EXPENSE_ROW]);
  vi.mocked(getRows).mockResolvedValue([]);
  vi.mocked(updateRow).mockResolvedValue(undefined);
  vi.mocked(updateCell).mockResolvedValue(undefined);
  vi.mocked(deleteRow).mockResolvedValue(undefined);
  vi.mocked(appendRow).mockResolvedValue(9);
  vi.mocked(getPaymentsForExpense).mockResolvedValue([]);
  vi.mocked(recalcPaymentStatus).mockResolvedValue({ status: "paid", totalPaid: 1000 });
  vi.mocked(extractDocument).mockRejectedValue(new Error("OCR not stubbed"));
  vi.mocked(uploadRawToR2).mockResolvedValue(undefined);
  vi.mocked(deleteFromR2).mockResolvedValue(undefined);
  vi.mocked(getFromR2).mockResolvedValue(null);
  kvGet.mockResolvedValue(null);
  kvPut.mockResolvedValue(undefined);
});

function call(path: string, init: RequestInit = {}, token: string | null = ownerToken) {
  const headers = new Headers(init.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  return app.request(path, { ...init, headers }, TEST_ENV);
}

function json(path: string, method: string, body: unknown, token: string | null = ownerToken) {
  return call(
    path,
    {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    token,
  );
}

function fileForm(
  file: { name: string; type: string; content?: string } | null,
  extra: Record<string, string> = {},
): FormData {
  const form = new FormData();
  if (file) {
    form.append("file", new Blob([file.content ?? "%PDF-1.4"], { type: file.type }), file.name);
  }
  for (const [k, v] of Object.entries(extra)) form.append(k, v);
  return form;
}

// Miniflare's multipart parser turns file fields into strings (without the
// formdata_parser_supports_files compat flag), so hand the route the FormData as built.
function postForm(path: string, form: FormData, token: string | null = ownerToken) {
  const headers = new Headers();
  if (token) headers.set("Authorization", `Bearer ${token}`);
  const req = new Request(`http://localhost${path}`, { method: "POST", headers });
  Object.defineProperty(req, "formData", { value: async () => form });
  return app.request(req, undefined, TEST_ENV);
}

async function body(res: Response): Promise<JsonBody> {
  return (await res.json()) as JsonBody;
}

function r2Object(content: string, contentType?: string): R2ObjectBody {
  const bytes = new TextEncoder().encode(content);
  return {
    body: content,
    httpMetadata: contentType ? { contentType } : undefined,
    arrayBuffer: async () => bytes.buffer,
  } as unknown as R2ObjectBody;
}

const PDF = { name: "bill.pdf", type: "application/pdf" };

describe("CORS and auth middleware", () => {
  it("reflects localhost origins", async () => {
    const res = await call("/api/dashboard/summary", {
      headers: { Origin: "http://localhost:5173" },
    });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:5173");
  });

  it("reflects *.pages.dev origins", async () => {
    const res = await call("/api/dashboard/summary", {
      headers: { Origin: "https://preview.finance.pages.dev" },
    });
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(
      "https://preview.finance.pages.dev",
    );
  });

  it("does not allow arbitrary third-party origins", async () => {
    for (const origin of [
      "https://evil.example.com",
      "https://localhost.evil.example",
      "http://evil.pages.dev",
    ]) {
      const res = await call("/api/dashboard/summary", { headers: { Origin: origin } });
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    }
  });

  it("allows local dev and Pages preview origins", async () => {
    for (const origin of ["http://localhost:5173", "https://abc123.finance-tracker.pages.dev"]) {
      const res = await call("/api/dashboard/summary", { headers: { Origin: origin } });
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe(origin);
    }
  });

  it("answers preflight requests without a token", async () => {
    const res = await call(
      "/api/transactions",
      {
        method: "OPTIONS",
        headers: {
          Origin: "http://127.0.0.1:8788",
          "Access-Control-Request-Method": "DELETE",
        },
      },
      null,
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("http://127.0.0.1:8788");
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("DELETE");
  });

  it("returns 401 for a malformed Authorization header", async () => {
    const res = await call(
      "/api/dashboard/summary",
      { headers: { Authorization: "Basic x" } },
      null,
    );
    expect(res.status).toBe(401);
    expect(await body(res)).toMatchObject({ code: "UNAUTHORIZED", error: "Missing token" });
  });

  it("returns 401 for an invalid token", async () => {
    const res = await call("/api/dashboard/summary", {}, "not-a-jwt");
    expect(res.status).toBe(401);
    expect(await body(res)).toMatchObject({
      code: "UNAUTHORIZED",
      error: "Invalid or expired token",
    });
  });
});

describe("app.onError", () => {
  it("returns 500 Internal server error for unhandled exceptions", async () => {
    const res = await app.request(
      "/api/auth/login",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" },
      TEST_ENV,
    );
    expect(res.status).toBe(500);
    expect(await body(res)).toEqual({
      success: false,
      error: "Internal server error",
      code: "INTERNAL_ERROR",
    });
  });

  it("maps an unhandled ZodError to 400 VALIDATION_ERROR", async () => {
    vi.mocked(getCurrentFY).mockImplementationOnce(() => {
      throw new ZodError([]);
    });
    const res = await call("/api/dashboard/summary");
    expect(res.status).toBe(400);
    expect((await body(res)).code).toBe("VALIDATION_ERROR");
  });
});

describe("POST /api/upload/extract", () => {
  it("returns 400 when no file is given", async () => {
    const res = await postForm("/api/upload/extract", fileForm(null, { type: "expense" }));
    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe("No file provided");
  });

  it("returns 400 when the file field is a plain string", async () => {
    const form = new FormData();
    form.append("file", "not a file");
    form.append("type", "expense");
    const res = await postForm("/api/upload/extract", form);
    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe("No file provided");
  });

  it("returns 400 when type is missing", async () => {
    const res = await postForm("/api/upload/extract", fileForm(PDF));
    expect(res.status).toBe(400);
    expect((await body(res)).error).toContain("Invalid upload type");
  });

  it("returns 400 for an unknown upload type", async () => {
    const res = await postForm("/api/upload/extract", fileForm(PDF, { type: "receipt" }));
    expect(res.status).toBe(400);
    expect((await body(res)).code).toBe("VALIDATION_ERROR");
  });

  it("returns 400 for an unsupported MIME type", async () => {
    const res = await postForm(
      "/api/upload/extract",
      fileForm({ name: "a.gif", type: "image/gif" }, { type: "expense" }),
    );
    expect(res.status).toBe(400);
    expect((await body(res)).error).toContain("Unsupported file type");
    expect(runExtractPipeline).not.toHaveBeenCalled();
  });

  it("runs the extract pipeline and returns its result", async () => {
    const result = {
      status: "confirmed" as const,
      uploadType: "expense" as const,
      extracted: { amount_inr: 100 },
      fileKey: "FY25-26/Expenses/bill.pdf",
    };
    vi.mocked(runExtractPipeline).mockResolvedValueOnce(result);

    const res = await postForm(
      "/api/upload/extract",
      fileForm({ ...PDF, content: "12345" }, { type: "expense", description: "Internet" }),
    );

    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ success: true, data: result });
    const [input, env] = vi.mocked(runExtractPipeline).mock.calls[0]!;
    expect(input).toMatchObject({
      mimeType: "application/pdf",
      fileName: "bill.pdf",
      uploadType: "expense",
      customDescription: "Internet",
    });
    expect(input.fileBuffer.byteLength).toBe(5);
    expect(env).toBe(TEST_ENV);
  });

  it("maps OCR errors to OCR_FAILED", async () => {
    vi.mocked(runExtractPipeline).mockRejectedValueOnce(new Error("OCR returned garbage"));
    const res = await postForm("/api/upload/extract", fileForm(PDF, { type: "expense" }));
    expect(res.status).toBe(500);
    expect(await body(res)).toMatchObject({ code: "OCR_FAILED", error: "OCR returned garbage" });
  });

  it("maps other errors to STORAGE_ERROR", async () => {
    vi.mocked(runExtractPipeline).mockRejectedValueOnce(new Error("R2 put failed"));
    const res = await postForm("/api/upload/extract", fileForm(PDF, { type: "fira" }));
    expect(res.status).toBe(500);
    expect(await body(res)).toMatchObject({ code: "STORAGE_ERROR", error: "R2 put failed" });
  });

  it("uses a generic message when a non-Error is thrown", async () => {
    vi.mocked(runExtractPipeline).mockRejectedValueOnce("boom");
    const res = await postForm("/api/upload/extract", fileForm(PDF, { type: "other" }));
    expect(res.status).toBe(500);
    expect(await body(res)).toMatchObject({
      code: "STORAGE_ERROR",
      error: "Upload processing failed",
    });
  });
});

describe("POST /api/upload/confirm", () => {
  it("returns 400 when required fields are missing", async () => {
    const res = await json("/api/upload/confirm", "POST", { uploadType: "expense" });
    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe("uploadType, fileKey, and fields are required");
  });

  it("returns 400 for an invalid upload type", async () => {
    const res = await json("/api/upload/confirm", "POST", {
      uploadType: "bogus",
      fileKey: "k",
      fields: {},
    });
    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe("Invalid upload type");
  });

  it("writes to sheets and defaults businessPct to null", async () => {
    vi.mocked(confirmAndWriteToSheets).mockResolvedValueOnce({
      uploadType: "expense",
      fileKey: "k",
      rowNum: 4,
    });
    const res = await json("/api/upload/confirm", "POST", {
      uploadType: "expense",
      fileKey: "k",
      fields: { amount_inr: 10 },
    });
    expect(res.status).toBe(200);
    expect((await body(res)).data).toMatchObject({ rowNum: 4 });
    expect(confirmAndWriteToSheets).toHaveBeenCalledWith(
      { uploadType: "expense", fileKey: "k", fields: { amount_inr: 10 }, businessPct: null },
      TEST_ENV,
    );
  });

  it("passes an explicit businessPct through", async () => {
    vi.mocked(confirmAndWriteToSheets).mockResolvedValueOnce({
      uploadType: "expense",
      fileKey: "k",
    });
    await json("/api/upload/confirm", "POST", {
      uploadType: "expense",
      fileKey: "k",
      fields: {},
      businessPct: 0,
    });
    expect(vi.mocked(confirmAndWriteToSheets).mock.calls[0]![0].businessPct).toBe(0);
  });

  it("returns 500 SHEET_ERROR when the write fails", async () => {
    vi.mocked(confirmAndWriteToSheets).mockRejectedValueOnce(new Error("quota"));
    const res = await json("/api/upload/confirm", "POST", {
      uploadType: "fira",
      fileKey: "k",
      fields: {},
    });
    expect(res.status).toBe(500);
    expect(await body(res)).toMatchObject({ code: "SHEET_ERROR", error: "quota" });
  });

  it("returns 403 for CA users", async () => {
    const res = await json("/api/upload/confirm", "POST", {}, caToken);
    expect(res.status).toBe(403);
  });
});

describe("POST /api/upload/manual", () => {
  it("parses a string amount and applies defaults", async () => {
    vi.mocked(writeManualExpense).mockResolvedValueOnce({
      rowNum: 3,
      paymentRowNum: 2,
      status: "paid",
      totalPaid: 99.5,
    } as Awaited<ReturnType<typeof writeManualExpense>>);
    const res = await json("/api/upload/manual", "POST", {
      amount: "99.5",
      description: "Bank fee",
    });
    expect(res.status).toBe(200);
    const [input] = vi.mocked(writeManualExpense).mock.calls[0]!;
    expect(input).toMatchObject({
      amount: 99.5,
      description: "Bank fee",
      reference: "",
      category: "other",
      vendor: "",
      paymentMethod: "bank",
      businessPct: 100,
    });
    expect(input.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("rejects a non-positive amount", async () => {
    const res = await json("/api/upload/manual", "POST", { amount: "-5", description: "x" });
    expect(res.status).toBe(400);
    expect(writeManualExpense).not.toHaveBeenCalled();
  });

  it("returns 500 SHEET_ERROR when the write fails", async () => {
    vi.mocked(writeManualExpense).mockRejectedValueOnce(new Error("sheets down"));
    const res = await json("/api/upload/manual", "POST", { amount: 10, description: "x" });
    expect(res.status).toBe(500);
    expect(await body(res)).toMatchObject({ code: "SHEET_ERROR", error: "sheets down" });
  });
});

describe("DELETE /api/upload/cancel", () => {
  it("returns 400 without a fileKey", async () => {
    const res = await json("/api/upload/cancel", "DELETE", {});
    expect(res.status).toBe(400);
    expect(deleteFromR2).not.toHaveBeenCalled();
  });

  it("deletes the uploaded file", async () => {
    const res = await json("/api/upload/cancel", "DELETE", { fileKey: "FY25-26/x.pdf" });
    expect(res.status).toBe(200);
    expect((await body(res)).data).toEqual({ deleted: true });
    expect(deleteFromR2).toHaveBeenCalledWith("FY25-26/x.pdf", TEST_ENV);
  });

  it("returns 500 STORAGE_ERROR when R2 delete fails", async () => {
    vi.mocked(deleteFromR2).mockRejectedValueOnce(new Error("r2 down"));
    const res = await json("/api/upload/cancel", "DELETE", { fileKey: "k" });
    expect(res.status).toBe(500);
    expect(await body(res)).toMatchObject({ code: "STORAGE_ERROR", error: "r2 down" });
  });
});

describe("GET /api/files/*", () => {
  it("streams the file with its content type and caching headers", async () => {
    vi.mocked(getFromR2).mockResolvedValueOnce(r2Object("hello", "application/pdf"));
    const res = await call("/api/files/FY25-26/Expenses/my%20bill.pdf", {}, caToken);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello");
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=3600");
    expect(res.headers.get("Content-Disposition")).toBe("inline");
    expect(getFromR2).toHaveBeenCalledWith("FY25-26/Expenses/my bill.pdf", TEST_ENV);
  });

  it("falls back to application/octet-stream without metadata", async () => {
    vi.mocked(getFromR2).mockResolvedValueOnce(r2Object("bin"));
    const res = await call("/api/files/a.bin");
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
  });

  it("returns 400 when the key is empty", async () => {
    const res = await call("/api/files/");
    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe("File key is required");
    expect(getFromR2).not.toHaveBeenCalled();
  });

  it("returns 404 when the object is missing", async () => {
    const res = await call("/api/files/missing.pdf");
    expect(res.status).toBe(404);
    expect((await body(res)).code).toBe("NOT_FOUND");
  });

  it("returns 500 STORAGE_ERROR when R2 throws", async () => {
    vi.mocked(getFromR2).mockRejectedValueOnce(new Error("r2 get failed"));
    const res = await call("/api/files/a.pdf");
    expect(res.status).toBe(500);
    expect(await body(res)).toMatchObject({ code: "STORAGE_ERROR", error: "r2 get failed" });
  });
});

describe("POST /api/files/download", () => {
  it("returns 400 when keys is missing", async () => {
    const res = await json("/api/files/download", "POST", {});
    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe("keys array is required");
  });

  it("returns 400 when keys is empty", async () => {
    const res = await json("/api/files/download", "POST", { keys: [] });
    expect(res.status).toBe(400);
  });

  it("zips found files, prefixing duplicate names and skipping missing ones", async () => {
    vi.mocked(getFromR2).mockImplementation(async (key: string) => {
      if (key === "FY25-26/Expenses/a.pdf") return r2Object("first");
      if (key === "FY25-26/Payments/a.pdf") return r2Object("second");
      return null;
    });

    const res = await json("/api/files/download", "POST", {
      keys: ["FY25-26/Expenses/a.pdf", "FY25-26/Payments/a.pdf", "gone.pdf"],
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    expect(res.headers.get("Content-Disposition")).toBe("attachment; filename=documents.zip");
    const entries = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(entries).sort()).toEqual(["_a.pdf", "a.pdf"]);
    expect(strFromU8(entries["a.pdf"]!)).toBe("first");
    expect(strFromU8(entries["_a.pdf"]!)).toBe("second");
    expect(getFromR2).toHaveBeenCalledTimes(3);
  });

  it("returns 500 STORAGE_ERROR when R2 throws", async () => {
    vi.mocked(getFromR2).mockRejectedValueOnce(new Error("r2 list failed"));
    const res = await json("/api/files/download", "POST", { keys: ["a"] });
    expect(res.status).toBe(500);
    expect((await body(res)).code).toBe("STORAGE_ERROR");
  });
});

describe("POST /api/transactions/:id/fira", () => {
  it("returns 400 for a non-Income id", async () => {
    const res = await postForm("/api/transactions/Expenses-4/fira", fileForm(PDF));
    expect(res.status).toBe(400);
    expect((await body(res)).error).toContain("Income-RowNum");
  });

  it("returns 400 without a file", async () => {
    const res = await postForm("/api/transactions/Income-4/fira", fileForm(null));
    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe("No file provided");
  });

  it("returns 400 for an unsupported MIME type", async () => {
    const res = await postForm(
      "/api/transactions/Income-4/fira",
      fileForm({ name: "a.txt", type: "text/plain" }),
    );
    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe("Unsupported file type");
  });

  it("uploads the FIRA and stores its key in column G", async () => {
    vi.mocked(getRow).mockResolvedValueOnce([...INCOME_ROW]);
    const res = await postForm(
      "/api/transactions/Income-4/fira",
      fileForm({ name: "fira.pdf", type: "application/pdf" }),
    );

    expect(res.status).toBe(200);
    const data = (await body(res)).data!;
    expect(data.id).toBe("Income-4");
    expect(data.firaFileKey).toMatch(/^FY25-26\/FIRA\/\d+_fira\.pdf$/);
    expect(data.allFiraKeys).toBe(data.firaFileKey);
    expect(getRow).toHaveBeenCalledWith("Income", 4, TEST_ENV);
    expect(uploadRawToR2).toHaveBeenCalledWith(
      data.firaFileKey,
      expect.any(ArrayBuffer),
      "application/pdf",
      TEST_ENV,
    );
    expect(updateCell).toHaveBeenCalledWith("Income", 4, "G", data.firaFileKey, TEST_ENV);
  });

  it("appends to existing FIRA keys", async () => {
    const row = [...INCOME_ROW];
    row[6] = " FY25-26/FIRA/old.pdf ";
    vi.mocked(getRow).mockResolvedValueOnce(row);
    const res = await postForm("/api/transactions/Income-4/fira", fileForm(PDF));
    const data = (await body(res)).data!;
    expect(data.allFiraKeys).toBe(`FY25-26/FIRA/old.pdf,${String(data.firaFileKey)}`);
    expect(updateCell).toHaveBeenCalledWith("Income", 4, "G", data.allFiraKeys, TEST_ENV);
  });

  it("returns 500 SHEET_ERROR when the upload fails", async () => {
    vi.mocked(getRow).mockResolvedValueOnce([...INCOME_ROW]);
    vi.mocked(uploadRawToR2).mockRejectedValueOnce(new Error("r2 put failed"));
    const res = await postForm("/api/transactions/Income-4/fira", fileForm(PDF));
    expect(res.status).toBe(500);
    expect(await body(res)).toMatchObject({ code: "SHEET_ERROR", error: "r2 put failed" });
    expect(updateCell).not.toHaveBeenCalled();
  });

  it("returns 403 for CA users", async () => {
    const res = await postForm("/api/transactions/Income-4/fira", fileForm(PDF), caToken);
    expect(res.status).toBe(403);
  });
});

describe("POST /api/expenses/:rowNum/bill", () => {
  const OCR_EXPENSE = {
    vendor: "New Vendor",
    amount_inr: 2000,
    date: "2026-03-20",
    upi_transaction_id: null,
    category: "internet",
    payment_method: "card",
    description: "New desc",
    business_pct: 100,
    confidence: "high",
    review_reason: null,
  };

  it("returns 400 for a non-numeric row", async () => {
    const res = await postForm("/api/expenses/abc/bill", fileForm(PDF));
    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe("Invalid row number");
  });

  it("returns 400 without a file", async () => {
    const res = await postForm("/api/expenses/7/bill", fileForm(null));
    expect(res.status).toBe(400);
  });

  it("returns 400 for an unsupported MIME type", async () => {
    const res = await postForm(
      "/api/expenses/7/bill",
      fileForm({ name: "a.gif", type: "image/gif" }),
    );
    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe("Unsupported file type");
  });

  it("keeps a non-business expense at 0% claimable when its bill is replaced", async () => {
    const row = [...EXPENSE_ROW];
    row[4] = "0";
    vi.mocked(getRow).mockResolvedValueOnce(row);
    vi.mocked(extractDocument).mockResolvedValueOnce({
      type: "expense",
      data: OCR_EXPENSE,
    } as unknown as Awaited<ReturnType<typeof extractDocument>>);

    const res = await postForm(
      "/api/expenses/7/bill",
      fileForm({ name: "new.png", type: "image/png" }),
    );

    expect(res.status).toBe(200);
    const written = vi.mocked(updateRow).mock.calls[0]![2];
    expect(written[3]).toBe("2000");
    expect(written[4]).toBe("0");
    expect(written[5]).toBe("0");
  });

  it("replaces the bill, applies OCR fields and deletes the old file", async () => {
    const row = [...EXPENSE_ROW];
    row[4] = "50";
    vi.mocked(getRow).mockResolvedValueOnce(row);
    vi.mocked(extractDocument).mockResolvedValueOnce({
      type: "expense",
      data: OCR_EXPENSE,
    } as unknown as Awaited<ReturnType<typeof extractDocument>>);
    vi.mocked(recalcPaymentStatus).mockResolvedValueOnce({ status: "partial", totalPaid: 500 });

    const res = await postForm(
      "/api/expenses/7/bill",
      fileForm({ name: "new.png", type: "image/png" }),
    );

    expect(res.status).toBe(200);
    const data = (await body(res)).data!;
    expect(data.fileKey).toMatch(/^FY25-26\/Expenses\/\d+_new\.png$/);
    expect(data).toMatchObject({
      amount_inr: "2000",
      ocrData: OCR_EXPENSE,
      status: "partial",
      totalPaid: 500,
    });
    expect(extractDocument).toHaveBeenCalledWith(
      expect.any(ArrayBuffer),
      "image/png",
      "expense",
      "sk-ant-test",
    );
    expect(updateRow).toHaveBeenCalledWith(
      "Expenses",
      7,
      [
        "2026-03-20",
        "New desc",
        "internet",
        "2000",
        "50",
        "1000",
        "card",
        "New Vendor",
        data.fileKey,
        "high",
        "ts",
        "unpaid",
        "0",
      ],
      TEST_ENV,
    );
    expect(deleteFromR2).toHaveBeenCalledWith("FY25-26/Expenses/old.pdf", TEST_ENV);
    expect(recalcPaymentStatus).toHaveBeenCalledWith(7, TEST_ENV);
  });

  it("keeps existing values when OCR fails and still saves the new key", async () => {
    vi.mocked(extractDocument).mockRejectedValueOnce(new Error("anthropic 529"));

    const res = await postForm("/api/expenses/7/bill", fileForm(PDF));

    expect(res.status).toBe(200);
    const data = (await body(res)).data!;
    expect(data.amount_inr).toBe("1000");
    expect(data.ocrData).toEqual({});
    const written = vi.mocked(updateRow).mock.calls[0]![2];
    expect(written).toEqual([...EXPENSE_ROW.slice(0, 8), data.fileKey, ...EXPENSE_ROW.slice(9)]);
  });

  it("ignores OCR results of a different document type", async () => {
    vi.mocked(extractDocument).mockResolvedValueOnce({
      type: "other",
      data: { description: "random", confidence: "low" },
    } as unknown as Awaited<ReturnType<typeof extractDocument>>);
    const res = await postForm("/api/expenses/7/bill", fileForm(PDF));
    expect((await body(res)).data!.ocrData).toEqual({});
    expect(vi.mocked(updateRow).mock.calls[0]![2][1]).toBe("Old desc");
  });

  it("skips old-file deletion when the row had no file", async () => {
    const row = [...EXPENSE_ROW];
    row[8] = "";
    vi.mocked(getRow).mockResolvedValueOnce(row);
    const res = await postForm("/api/expenses/7/bill", fileForm(PDF));
    expect(res.status).toBe(200);
    expect(deleteFromR2).not.toHaveBeenCalled();
  });

  it("continues when deleting the old file fails", async () => {
    vi.mocked(deleteFromR2).mockRejectedValueOnce(new Error("r2 delete failed"));
    const res = await postForm("/api/expenses/7/bill", fileForm(PDF));
    expect(res.status).toBe(200);
    expect(recalcPaymentStatus).toHaveBeenCalled();
  });

  it("returns 500 SHEET_ERROR when the sheet update fails", async () => {
    vi.mocked(updateRow).mockRejectedValueOnce(new Error("sheets write failed"));
    const res = await postForm("/api/expenses/7/bill", fileForm(PDF));
    expect(res.status).toBe(500);
    expect(await body(res)).toMatchObject({ code: "SHEET_ERROR", error: "sheets write failed" });
    expect(deleteFromR2).not.toHaveBeenCalled();
  });
});

describe("GET /api/expenses/:rowNum/payments", () => {
  it("returns 400 for a non-numeric row", async () => {
    const res = await call("/api/expenses/x/payments");
    expect(res.status).toBe(400);
  });

  it("returns payments for the expense (CA allowed)", async () => {
    const payments = [
      {
        paymentRow: 3,
        expense_row: "7",
        date: "2026-03-16",
        amount_inr: "500",
        payment_method: "upi",
        upi_txn_id: "U1",
        file_key: "k",
        confidence: "high",
        added_at: "ts",
      },
    ];
    vi.mocked(getPaymentsForExpense).mockResolvedValueOnce(payments);
    const res = await call("/api/expenses/7/payments", {}, caToken);
    expect(res.status).toBe(200);
    expect((await body(res)).data).toEqual({ payments });
    expect(getPaymentsForExpense).toHaveBeenCalledWith(7, TEST_ENV);
  });

  it("returns 500 SHEET_ERROR on failure", async () => {
    vi.mocked(getPaymentsForExpense).mockRejectedValueOnce(new Error("read failed"));
    const res = await call("/api/expenses/7/payments");
    expect(res.status).toBe(500);
    expect((await body(res)).code).toBe("SHEET_ERROR");
  });
});

describe("POST /api/expenses/:rowNum/payments", () => {
  const OCR_PAYMENT = {
    amount_inr: 500,
    date: "2026-03-18",
    upi_transaction_id: "UPI123",
    payment_method: "upi",
    payee: "Vendor",
    confidence: "high",
  };

  it("returns 400 for a non-numeric row", async () => {
    const res = await postForm("/api/expenses/x/payments", fileForm(PDF));
    expect(res.status).toBe(400);
  });

  it("returns 400 without a file", async () => {
    const res = await postForm("/api/expenses/7/payments", fileForm(null));
    expect(res.status).toBe(400);
  });

  it("returns 400 for an unsupported MIME type", async () => {
    const res = await postForm(
      "/api/expenses/7/payments",
      fileForm({ name: "a.heic", type: "image/heic" }),
    );
    expect(res.status).toBe(400);
  });

  it("records an OCR'd payment and moves the expense date when unpaid", async () => {
    vi.mocked(extractDocument).mockResolvedValueOnce({
      type: "payment_proof",
      data: OCR_PAYMENT,
    } as unknown as Awaited<ReturnType<typeof extractDocument>>);
    vi.mocked(appendRow).mockResolvedValueOnce(12);
    vi.mocked(recalcPaymentStatus).mockResolvedValueOnce({ status: "partial", totalPaid: 500 });

    const res = await postForm(
      "/api/expenses/7/payments",
      fileForm({ name: "proof.jpg", type: "image/jpeg" }),
    );

    expect(res.status).toBe(200);
    const data = (await body(res)).data!;
    expect(data).toMatchObject({
      paymentRowNum: 12,
      ocrData: OCR_PAYMENT,
      status: "partial",
      totalPaid: 500,
    });
    expect(data.paymentKey).toMatch(/^FY25-26\/Payments\/\d+_proof\.jpg$/);
    expect(extractDocument).toHaveBeenCalledWith(
      expect.any(ArrayBuffer),
      "image/jpeg",
      "payment_proof",
      "sk-ant-test",
    );
    expect(appendRow).toHaveBeenCalledWith(
      "Payments",
      ["7", "2026-03-18", "500", "upi", "UPI123", data.paymentKey, "high", expect.any(String)],
      TEST_ENV,
    );
    expect(updateCell).toHaveBeenCalledWith("Expenses", 7, "A", "2026-03-18", TEST_ENV);
  });

  it("uses amount_override and leaves the date alone when already partially paid", async () => {
    const row = [...EXPENSE_ROW];
    row[11] = "partial";
    vi.mocked(getRow).mockResolvedValueOnce(row);
    vi.mocked(extractDocument).mockResolvedValueOnce({
      type: "payment_proof",
      data: OCR_PAYMENT,
    } as unknown as Awaited<ReturnType<typeof extractDocument>>);

    const res = await postForm(
      "/api/expenses/7/payments",
      fileForm(PDF, { amount_override: "750" }),
    );

    expect(res.status).toBe(200);
    expect(vi.mocked(appendRow).mock.calls[0]![1][2]).toBe("750");
    expect(updateCell).not.toHaveBeenCalled();
  });

  it("falls back to the expense date and blank fields when OCR fails", async () => {
    vi.mocked(extractDocument).mockRejectedValueOnce(new Error("OCR timeout"));

    const res = await postForm("/api/expenses/7/payments", fileForm(PDF));

    expect(res.status).toBe(200);
    const row = vi.mocked(appendRow).mock.calls[0]![1];
    expect(row.slice(0, 5)).toEqual(["7", "2026-03-15", "", "", ""]);
    expect(row[6]).toBe("low");
    expect(updateCell).not.toHaveBeenCalled();
  });

  it("returns 500 SHEET_ERROR when appending the payment fails", async () => {
    vi.mocked(appendRow).mockRejectedValueOnce(new Error("append failed"));
    const res = await postForm("/api/expenses/7/payments", fileForm(PDF));
    expect(res.status).toBe(500);
    expect(await body(res)).toMatchObject({ code: "SHEET_ERROR", error: "append failed" });
  });
});

describe("POST /api/expenses/:rowNum/payments/manual", () => {
  it("returns 400 for a non-numeric row", async () => {
    const res = await json("/api/expenses/x/payments/manual", "POST", {
      amount: "1",
      reference: "r",
    });
    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe("Invalid row number");
  });

  it("returns 500 SHEET_ERROR on a non-mutation failure", async () => {
    vi.mocked(appendRow).mockRejectedValueOnce(new Error("append failed"));
    const res = await json("/api/expenses/7/payments/manual", "POST", {
      amount: "100",
      reference: "UTR1",
    });
    expect(res.status).toBe(500);
    expect((await body(res)).code).toBe("SHEET_ERROR");
  });
});

describe("DELETE /api/expenses/:rowNum/payments/:paymentRow", () => {
  const PAYMENT_ROW = [
    "7",
    "2026-03-16",
    "500",
    "upi",
    "U1",
    "FY25-26/Payments/p.pdf",
    "high",
    "ts",
  ];

  it("returns 400 for non-numeric rows", async () => {
    const res = await call("/api/expenses/7/payments/abc", { method: "DELETE" });
    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe("Invalid row numbers");
  });

  it("deletes the payment file and row then recalculates status", async () => {
    vi.mocked(getRow).mockResolvedValueOnce([...PAYMENT_ROW]);
    vi.mocked(recalcPaymentStatus).mockResolvedValueOnce({ status: "unpaid", totalPaid: 0 });

    const res = await call("/api/expenses/7/payments/3", { method: "DELETE" });

    expect(res.status).toBe(200);
    expect((await body(res)).data).toEqual({ deleted: true, status: "unpaid", totalPaid: 0 });
    expect(getRow).toHaveBeenCalledWith("Payments", 3, TEST_ENV);
    expect(deleteFromR2).toHaveBeenCalledWith("FY25-26/Payments/p.pdf", TEST_ENV);
    expect(deleteRow).toHaveBeenCalledWith("Payments", 3, TEST_ENV);
    expect(recalcPaymentStatus).toHaveBeenCalledWith(7, TEST_ENV);
  });

  it("still deletes the row when R2 cleanup fails", async () => {
    vi.mocked(getRow).mockResolvedValueOnce([...PAYMENT_ROW]);
    vi.mocked(deleteFromR2).mockRejectedValueOnce(new Error("r2 down"));
    const res = await call("/api/expenses/7/payments/3", { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(deleteRow).toHaveBeenCalledWith("Payments", 3, TEST_ENV);
  });

  it("skips R2 for manual payments without a file", async () => {
    const row = [...PAYMENT_ROW];
    row[5] = "";
    vi.mocked(getRow).mockResolvedValueOnce(row);
    const res = await call("/api/expenses/7/payments/3", { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(deleteFromR2).not.toHaveBeenCalled();
  });

  it("returns 500 SHEET_ERROR when the row delete fails", async () => {
    vi.mocked(getRow).mockResolvedValueOnce([...PAYMENT_ROW]);
    vi.mocked(deleteRow).mockRejectedValueOnce(new Error("clear failed"));
    const res = await call("/api/expenses/7/payments/3", { method: "DELETE" });
    expect(res.status).toBe(500);
    expect(await body(res)).toMatchObject({ code: "SHEET_ERROR", error: "clear failed" });
  });
});

describe("PATCH /api/transactions/:id/move", () => {
  it("returns 404 when the expense row is empty", async () => {
    vi.mocked(getRow).mockResolvedValueOnce([]);
    const res = await call("/api/transactions/Expenses-7/move", { method: "PATCH" });
    expect(res.status).toBe(404);
    expect((await body(res)).code).toBe("NOT_FOUND");
    expect(updateRow).not.toHaveBeenCalled();
  });

  it("returns 500 SHEET_ERROR on a sheets failure", async () => {
    vi.mocked(getRow).mockRejectedValueOnce(new Error("read failed"));
    const res = await call("/api/transactions/Expenses-7/move", { method: "PATCH" });
    expect(res.status).toBe(500);
    expect(await body(res)).toMatchObject({ code: "SHEET_ERROR", error: "read failed" });
  });
});

describe("PATCH /api/transactions/:id", () => {
  it("returns 400 when values is not an array", async () => {
    const res = await json("/api/transactions/Expenses-7", "PATCH", { values: "x" });
    expect(res.status).toBe(400);
    expect((await body(res)).error).toBe("Request body must include values array");
    expect(updateRow).not.toHaveBeenCalled();
  });

  it("returns 500 SHEET_ERROR when the update fails", async () => {
    vi.mocked(updateRow).mockRejectedValueOnce(new Error("write failed"));
    const res = await json("/api/transactions/Income-4", "PATCH", { values: ["a"] });
    expect(res.status).toBe(500);
    expect((await body(res)).code).toBe("SHEET_ERROR");
    expect(updateRow).toHaveBeenCalledWith("Income", 4, ["a"], TEST_ENV);
  });
});

describe("DELETE /api/transactions/:id", () => {
  const payment = (paymentRow: number, file_key: string) => ({
    paymentRow,
    expense_row: "7",
    date: "2026-03-16",
    amount_inr: "100",
    payment_method: "upi",
    upi_txn_id: "",
    file_key,
    confidence: "high",
    added_at: "ts",
  });

  it("returns 400 for an invalid id", async () => {
    const res = await call("/api/transactions/Payments-3", { method: "DELETE" });
    expect(res.status).toBe(400);
    expect((await body(res)).error).toContain("Tab-RowNum");
  });

  it("deletes an expense with its file and all linked payments", async () => {
    vi.mocked(getPaymentsForExpense).mockResolvedValueOnce([
      payment(3, "FY25-26/Payments/p1.pdf"),
      payment(5, ""),
    ]);

    const res = await call("/api/transactions/Expenses-7", { method: "DELETE" });

    expect(res.status).toBe(200);
    expect((await body(res)).data).toEqual({
      id: "Expenses-7",
      deleted: true,
      fileDeleted: true,
    });
    expect(deleteFromR2).toHaveBeenCalledWith("FY25-26/Expenses/old.pdf", TEST_ENV);
    expect(deleteFromR2).toHaveBeenCalledWith("FY25-26/Payments/p1.pdf", TEST_ENV);
    expect(deleteFromR2).toHaveBeenCalledTimes(2);
    expect(vi.mocked(deleteRow).mock.calls).toEqual([
      ["Payments", 3, TEST_ENV],
      ["Payments", 5, TEST_ENV],
      ["Expenses", 7, TEST_ENV],
    ]);
  });

  it("continues past R2 failures for the main file and payment files", async () => {
    vi.mocked(deleteFromR2).mockRejectedValue(new Error("r2 down"));
    vi.mocked(getPaymentsForExpense).mockResolvedValueOnce([payment(3, "p.pdf")]);

    const res = await call("/api/transactions/Expenses-7", { method: "DELETE" });

    expect(res.status).toBe(200);
    expect(deleteRow).toHaveBeenCalledWith("Payments", 3, TEST_ENV);
    expect(deleteRow).toHaveBeenCalledWith("Expenses", 7, TEST_ENV);
  });

  it("still deletes the expense when payment lookup fails", async () => {
    vi.mocked(getPaymentsForExpense).mockRejectedValueOnce(new Error("payments read failed"));
    const res = await call("/api/transactions/Expenses-7", { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(deleteRow).toHaveBeenCalledWith("Expenses", 7, TEST_ENV);
  });

  it("does not look up payments for Income rows and reports no file when absent", async () => {
    const row = [...INCOME_ROW];
    row[8] = "";
    vi.mocked(getRow).mockResolvedValueOnce(row);

    const res = await call("/api/transactions/Income-4", { method: "DELETE" });

    expect(res.status).toBe(200);
    expect((await body(res)).data).toMatchObject({ fileDeleted: false });
    expect(getPaymentsForExpense).not.toHaveBeenCalled();
    expect(deleteFromR2).not.toHaveBeenCalled();
    expect(deleteRow).toHaveBeenCalledWith("Income", 4, TEST_ENV);
  });

  it("also deletes every FIRA file attached to an Income row", async () => {
    const row = [...INCOME_ROW];
    row[6] = "FY26-27/FIRA/1_a.pdf, FY26-27/FIRA/2_b.pdf";
    row[8] = "FY26-27/Invoices-Received/inv.pdf";
    vi.mocked(getRow).mockResolvedValueOnce(row);

    const res = await call("/api/transactions/Income-4", { method: "DELETE" });

    expect(res.status).toBe(200);
    expect(vi.mocked(deleteFromR2).mock.calls.map((c) => c[0])).toEqual([
      "FY26-27/Invoices-Received/inv.pdf",
      "FY26-27/FIRA/1_a.pdf",
      "FY26-27/FIRA/2_b.pdf",
    ]);
  });

  it("returns 500 SHEET_ERROR when the row read fails", async () => {
    vi.mocked(getRow).mockRejectedValueOnce(new Error("read failed"));
    const res = await call("/api/transactions/Income-4", { method: "DELETE" });
    expect(res.status).toBe(500);
    expect(await body(res)).toMatchObject({ code: "SHEET_ERROR", error: "read failed" });
    expect(deleteRow).not.toHaveBeenCalled();
  });
});

describe("dashboard and tax error paths", () => {
  it("GET /dashboard/summary returns 500 SHEET_ERROR when sheets fail", async () => {
    vi.mocked(getRows).mockRejectedValueOnce(new Error("sheets down"));
    const res = await call("/api/dashboard/summary?fy=FY25-26");
    expect(res.status).toBe(500);
    expect(await body(res)).toMatchObject({ code: "SHEET_ERROR", error: "sheets down" });
  });

  it("GET /dashboard/monthly returns 500 SHEET_ERROR when sheets fail", async () => {
    vi.mocked(getRows).mockRejectedValueOnce(new Error("sheets down"));
    const res = await call("/api/dashboard/monthly?fy=FY25-26");
    expect(res.status).toBe(500);
    expect((await body(res)).code).toBe("SHEET_ERROR");
  });

  it("GET /tax/estimate returns the stored value", async () => {
    kvGet.mockResolvedValueOnce("120000.5");
    const res = await call("/api/tax/estimate?fy=FY25-26");
    expect((await body(res)).data).toEqual({ fy: "FY25-26", estimated_annual: 120000.5 });
    expect(kvGet).toHaveBeenCalledWith("tax_estimate_FY25-26");
  });

  it("GET /tax/estimate returns 500 when KV fails", async () => {
    kvGet.mockRejectedValueOnce(new Error("kv down"));
    const res = await call("/api/tax/estimate?fy=FY25-26");
    expect(res.status).toBe(500);
    expect((await body(res)).error).toBe("kv down");
  });

  it("PUT /tax/estimate returns 500 when KV write fails", async () => {
    kvPut.mockRejectedValueOnce(new Error("kv write failed"));
    const res = await json("/api/tax/estimate", "PUT", { fy: "FY25-26", estimated_annual: 10 });
    expect(res.status).toBe(500);
    expect((await body(res)).error).toBe("kv write failed");
    expect(kvPut).toHaveBeenCalledWith("tax_estimate_FY25-26", "10");
  });
});
