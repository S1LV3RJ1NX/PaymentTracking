import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Context, Next } from "hono";
import { ZodError } from "zod";
import { zipSync } from "fflate";
import type { Env, Role, UploadType } from "./types";
import { LoginRequestSchema } from "./types";
import { verifyJwt, verifyPassword, signJwt } from "./auth";
import { runExtractPipeline, confirmAndWriteToSheets, writeManualExpense } from "./upload-pipeline";
import {
  getRow,
  updateRow,
  updateCell,
  deleteRow,
  appendRow,
  getPaymentsForExpense,
  recalcPaymentStatus,
} from "./sheets";
import { extractDocument } from "./ocr";
import { deleteFromR2, getFromR2, uploadRawToR2 } from "./storage";
import { getCurrentFY, getFYFromDate, todayIST } from "./fy";
import {
  getDashboardSummary,
  getMonthlyBreakdown,
  listTransactions,
  normalizeDate,
} from "./queries";
import type { Tab } from "./queries";
import { MutationError, addManualPayment, moveBusinessType } from "./mutations";

type HonoEnv = { Bindings: Env; Variables: { role: Role; username: string } };

export const app = new Hono<HonoEnv>().basePath("/api");

app.use(
  "*",
  cors({
    origin: (origin) => (isAllowedCorsOrigin(origin) ? origin : null),
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
  }),
);

/** The web app is served from the same origin; only local dev and Pages previews need CORS. */
export function isAllowedCorsOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)) return true;
  return url.protocol === "https:" && url.hostname.endsWith(".pages.dev");
}

async function authMiddleware(c: Context<HonoEnv>, next: Next) {
  if (c.req.path === "/api/auth/login" && c.req.method === "POST") {
    return next();
  }

  const authHeader = c.req.header("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return c.json({ success: false, error: "Missing token", code: "UNAUTHORIZED" }, 401);
  }

  const token = authHeader.slice(7);
  const payload = await verifyJwt(token, c.env.JWT_SECRET);
  if (!payload) {
    return c.json({ success: false, error: "Invalid or expired token", code: "UNAUTHORIZED" }, 401);
  }

  c.set("role", payload.role as Role);
  c.set("username", payload.sub);
  return next();
}

app.use("*", authMiddleware);

function ownerOnly(c: Context<HonoEnv>, next: Next) {
  if (c.get("role") !== "owner") {
    return c.json({ success: false, error: "Owner access required", code: "FORBIDDEN" }, 403);
  }
  return next();
}

app.post("/auth/login", async (c) => {
  const body = await c.req.json();
  const parsed = LoginRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ success: false, error: "Invalid request body", code: "VALIDATION_ERROR" }, 400);
  }

  const { username, password } = parsed.data;
  const hash = username === "prathamesh" ? c.env.ADMIN_PASSWORD_HASH : c.env.CA_PASSWORD_HASH;

  const valid = await verifyPassword(password, hash);
  if (!valid) {
    return c.json({ success: false, error: "Invalid credentials", code: "UNAUTHORIZED" }, 401);
  }

  const role: Role = username === "prathamesh" ? "owner" : "ca";
  const token = await signJwt({ sub: username, role }, c.env.JWT_SECRET);

  return c.json({ success: true, data: { token, role } });
});

const VALID_UPLOAD_TYPES = new Set<UploadType>(["skydo_invoice", "fira", "expense", "other"]);

const ALLOWED_MIME_TYPES = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp"]);

app.post("/upload/extract", ownerOnly, async (c) => {
  const formData = await c.req.formData();
  const rawFile = formData.get("file") as unknown;
  const uploadType = formData.get("type") as UploadType | null;
  const customDescription = formData.get("description") as string | null;

  if (!rawFile || typeof rawFile === "string") {
    return c.json({ success: false, error: "No file provided", code: "VALIDATION_ERROR" }, 400);
  }

  const file = rawFile as File;

  if (!uploadType || !VALID_UPLOAD_TYPES.has(uploadType)) {
    return c.json(
      {
        success: false,
        error: "Invalid upload type. Must be one of: skydo_invoice, fira, expense, other",
        code: "VALIDATION_ERROR",
      },
      400,
    );
  }

  if (!ALLOWED_MIME_TYPES.has(file.type)) {
    return c.json(
      {
        success: false,
        error: "Unsupported file type. Accepted: PDF, JPEG, PNG, WebP",
        code: "VALIDATION_ERROR",
      },
      400,
    );
  }

  try {
    const result = await runExtractPipeline(
      {
        fileBuffer: await file.arrayBuffer(),
        mimeType: file.type,
        fileName: file.name,
        uploadType,
        customDescription,
      },
      c.env,
    );

    return c.json({ success: true, data: result });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Upload processing failed";
    console.error("[upload/extract]", msg, err instanceof Error ? err.stack : "");
    const code = msg.includes("OCR") ? "OCR_FAILED" : "STORAGE_ERROR";
    return c.json({ success: false, error: msg, code }, 500);
  }
});

app.post("/upload/confirm", ownerOnly, async (c) => {
  const body = (await c.req.json()) as {
    uploadType?: UploadType;
    fileKey?: string;
    fields?: Record<string, unknown>;
    businessPct?: number | null;
  };

  if (!body.uploadType || !body.fileKey || !body.fields) {
    return c.json(
      {
        success: false,
        error: "uploadType, fileKey, and fields are required",
        code: "VALIDATION_ERROR",
      },
      400,
    );
  }

  if (!VALID_UPLOAD_TYPES.has(body.uploadType)) {
    return c.json(
      {
        success: false,
        error: "Invalid upload type",
        code: "VALIDATION_ERROR",
      },
      400,
    );
  }

  try {
    const result = await confirmAndWriteToSheets(
      {
        uploadType: body.uploadType,
        fileKey: body.fileKey,
        fields: body.fields,
        businessPct: body.businessPct ?? null,
      },
      c.env,
    );

    return c.json({ success: true, data: result });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to save transaction";
    console.error("[upload/confirm]", msg, err instanceof Error ? err.stack : "");
    return c.json({ success: false, error: msg, code: "SHEET_ERROR" }, 500);
  }
});

app.post("/upload/manual", ownerOnly, async (c) => {
  const body = (await c.req.json()) as {
    date?: string;
    amount?: number | string;
    description?: string;
    reference?: string;
    category?: string;
    vendor?: string;
    payment_method?: string;
    businessPct?: number | null;
  };

  const amount = typeof body.amount === "string" ? parseFloat(body.amount) : body.amount;

  if (amount == null || isNaN(amount) || amount <= 0 || !body.description) {
    return c.json(
      {
        success: false,
        error: "A positive amount and a description are required",
        code: "VALIDATION_ERROR",
      },
      400,
    );
  }

  try {
    const result = await writeManualExpense(
      {
        date: body.date || todayIST(),
        amount,
        description: body.description,
        reference: body.reference ?? "",
        category: body.category ?? "other",
        vendor: body.vendor ?? "",
        paymentMethod: body.payment_method ?? "bank",
        businessPct: body.businessPct ?? 100,
      },
      c.env,
    );

    return c.json({ success: true, data: result });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to save manual entry";
    console.error("[upload/manual]", msg, err instanceof Error ? err.stack : "");
    return c.json({ success: false, error: msg, code: "SHEET_ERROR" }, 500);
  }
});

app.delete("/upload/cancel", ownerOnly, async (c) => {
  const body = (await c.req.json()) as { fileKey?: string };

  if (!body.fileKey) {
    return c.json({ success: false, error: "fileKey is required", code: "VALIDATION_ERROR" }, 400);
  }

  try {
    await deleteFromR2(body.fileKey, c.env);
    return c.json({ success: true, data: { deleted: true } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to cancel upload";
    console.error("[upload/cancel]", msg);
    return c.json({ success: false, error: msg, code: "STORAGE_ERROR" }, 500);
  }
});

app.get("/files/*", async (c) => {
  const key = c.req.path.replace("/api/files/", "");
  if (!key) {
    return c.json({ success: false, error: "File key is required", code: "VALIDATION_ERROR" }, 400);
  }

  try {
    const object = await getFromR2(decodeURIComponent(key), c.env);
    if (!object) {
      return c.json({ success: false, error: "File not found", code: "NOT_FOUND" }, 404);
    }

    const headers = new Headers();
    headers.set("Content-Type", object.httpMetadata?.contentType ?? "application/octet-stream");
    headers.set("Cache-Control", "private, max-age=3600");
    headers.set("Content-Disposition", "inline");

    return new Response(object.body, { headers });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to fetch file";
    console.error("[files]", msg);
    return c.json({ success: false, error: msg, code: "STORAGE_ERROR" }, 500);
  }
});

app.post("/files/download", async (c) => {
  const body = (await c.req.json()) as { keys: string[] };
  if (!body.keys || !Array.isArray(body.keys) || body.keys.length === 0) {
    return c.json(
      { success: false, error: "keys array is required", code: "VALIDATION_ERROR" },
      400,
    );
  }

  try {
    const files: Record<string, Uint8Array> = {};
    const usedNames = new Set<string>();

    for (const key of body.keys) {
      const obj = await getFromR2(key, c.env);
      if (!obj) continue;
      const buf = await obj.arrayBuffer();
      let name = key.split("/").pop() ?? key;
      while (usedNames.has(name)) {
        name = `_${name}`;
      }
      usedNames.add(name);
      files[name] = new Uint8Array(buf);
    }

    const zipped = zipSync(files);

    return new Response(zipped, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": "attachment; filename=documents.zip",
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to create ZIP";
    console.error("[files/download]", msg);
    return c.json({ success: false, error: msg, code: "STORAGE_ERROR" }, 500);
  }
});

const VALID_TABS = new Set(["Income", "Expenses"]);

app.get("/transactions", async (c) => {
  const tab = c.req.query("tab") ?? "Expenses";
  const fy = c.req.query("fy") ?? getCurrentFY();

  if (!VALID_TABS.has(tab)) {
    return c.json(
      {
        success: false,
        error: "Invalid tab. Must be Income or Expenses",
        code: "VALIDATION_ERROR",
      },
      400,
    );
  }

  try {
    const data = await listTransactions(c.env, {
      tab: tab as Tab,
      fy,
      status: c.req.query("status"),
      business: c.req.query("business"),
      q: c.req.query("q"),
    });
    return c.json({ success: true, data });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to fetch transactions";
    console.error("[transactions]", msg);
    return c.json({ success: false, error: msg, code: "SHEET_ERROR" }, 500);
  }
});

app.post("/transactions/:id/fira", ownerOnly, async (c) => {
  const id = c.req.param("id") ?? "";
  const match = id.match(/^Income-(\d+)$/);
  if (!match) {
    return c.json(
      {
        success: false,
        error: "Invalid id format. Must be Income-RowNum",
        code: "VALIDATION_ERROR",
      },
      400,
    );
  }
  const rowNum = parseInt(match[1]!, 10);

  const formData = await c.req.formData();
  const rawFile = formData.get("file") as unknown;
  if (!rawFile || typeof rawFile === "string") {
    return c.json({ success: false, error: "No file provided", code: "VALIDATION_ERROR" }, 400);
  }
  const file = rawFile as File;
  if (!ALLOWED_MIME_TYPES.has(file.type)) {
    return c.json(
      { success: false, error: "Unsupported file type", code: "VALIDATION_ERROR" },
      400,
    );
  }

  try {
    const row = await getRow("Income", rowNum, c.env);
    const date = normalizeDate(row[0] ?? new Date().toISOString().slice(0, 10));
    const fy = getFYFromDate(date);
    const firaKey = `${fy}/FIRA/${Date.now()}_${file.name}`;

    await uploadRawToR2(firaKey, await file.arrayBuffer(), file.type, c.env);

    const existing = (row[6] ?? "").trim();
    const updated = existing ? `${existing},${firaKey}` : firaKey;
    await updateCell("Income", rowNum, "G", updated, c.env);

    return c.json({ success: true, data: { id, firaFileKey: firaKey, allFiraKeys: updated } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to attach FIRA";
    console.error("[transactions/fira]", msg);
    return c.json({ success: false, error: msg, code: "SHEET_ERROR" }, 500);
  }
});

app.post("/expenses/:rowNum/bill", ownerOnly, async (c) => {
  const rowNum = parseInt(c.req.param("rowNum") ?? "", 10);
  if (isNaN(rowNum)) {
    return c.json({ success: false, error: "Invalid row number", code: "VALIDATION_ERROR" }, 400);
  }

  const formData = await c.req.formData();
  const rawFile = formData.get("file") as unknown;
  if (!rawFile || typeof rawFile === "string") {
    return c.json({ success: false, error: "No file provided", code: "VALIDATION_ERROR" }, 400);
  }
  const file = rawFile as File;
  if (!ALLOWED_MIME_TYPES.has(file.type)) {
    return c.json(
      { success: false, error: "Unsupported file type", code: "VALIDATION_ERROR" },
      400,
    );
  }

  try {
    const existingRow = await getRow("Expenses", rowNum, c.env);
    const date = normalizeDate(existingRow[0] ?? new Date().toISOString().slice(0, 10));
    const fy = getFYFromDate(date);
    const billKey = `${fy}/Expenses/${Date.now()}_${file.name}`;

    const fileBuffer = await file.arrayBuffer();
    await uploadRawToR2(billKey, fileBuffer, file.type, c.env);

    let ocrData: Record<string, unknown> = {};
    try {
      const ocr = await extractDocument(fileBuffer, file.type, "expense", c.env.ANTHROPIC_API_KEY);
      if (ocr.type === "expense") ocrData = ocr.data as unknown as Record<string, unknown>;
    } catch (ocrErr) {
      console.error("[expenses/bill] OCR failed (continuing):", ocrErr);
    }

    const oldFileKey = existingRow[8] ?? "";
    const bpct = existingRow[4] ?? "100";
    const newAmount = ocrData["amount_inr"] != null ? Number(ocrData["amount_inr"]) : null;
    const updated = [...existingRow];

    updated[8] = billKey;

    if (newAmount != null && !isNaN(newAmount)) {
      updated[3] = String(newAmount);
      const parsedPct = parseInt(bpct, 10);
      const pct = isNaN(parsedPct) ? 100 : parsedPct;
      updated[5] = String(newAmount * (pct / 100));
    }
    if (ocrData["vendor"]) updated[7] = String(ocrData["vendor"]);
    if (ocrData["category"]) updated[2] = String(ocrData["category"]);
    if (ocrData["date"]) updated[0] = String(ocrData["date"]);
    if (ocrData["description"]) updated[1] = String(ocrData["description"]);
    if (ocrData["payment_method"]) updated[6] = String(ocrData["payment_method"]);
    if (ocrData["confidence"]) updated[9] = String(ocrData["confidence"]);

    await updateRow("Expenses", rowNum, updated, c.env);

    if (oldFileKey && oldFileKey !== billKey) {
      try {
        await deleteFromR2(oldFileKey, c.env);
      } catch {
        /* continue */
      }
    }

    const { status, totalPaid } = await recalcPaymentStatus(rowNum, c.env);

    return c.json({
      success: true,
      data: {
        fileKey: billKey,
        amount_inr: updated[3],
        ocrData,
        status,
        totalPaid,
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to replace bill";
    console.error("[expenses/bill]", msg);
    return c.json({ success: false, error: msg, code: "SHEET_ERROR" }, 500);
  }
});

app.get("/expenses/:rowNum/payments", async (c) => {
  const rowNum = parseInt(c.req.param("rowNum") ?? "", 10);
  if (isNaN(rowNum)) {
    return c.json({ success: false, error: "Invalid row number", code: "VALIDATION_ERROR" }, 400);
  }

  try {
    const payments = await getPaymentsForExpense(rowNum, c.env);
    return c.json({ success: true, data: { payments } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to fetch payments";
    console.error("[expenses/payments]", msg);
    return c.json({ success: false, error: msg, code: "SHEET_ERROR" }, 500);
  }
});

app.post("/expenses/:rowNum/payments", ownerOnly, async (c) => {
  const rowNum = parseInt(c.req.param("rowNum") ?? "", 10);
  if (isNaN(rowNum)) {
    return c.json({ success: false, error: "Invalid row number", code: "VALIDATION_ERROR" }, 400);
  }

  const formData = await c.req.formData();
  const rawFile = formData.get("file") as unknown;
  if (!rawFile || typeof rawFile === "string") {
    return c.json({ success: false, error: "No file provided", code: "VALIDATION_ERROR" }, 400);
  }
  const file = rawFile as File;
  if (!ALLOWED_MIME_TYPES.has(file.type)) {
    return c.json(
      { success: false, error: "Unsupported file type", code: "VALIDATION_ERROR" },
      400,
    );
  }

  try {
    const expRow = await getRow("Expenses", rowNum, c.env);
    const date = normalizeDate(expRow[0] ?? new Date().toISOString().slice(0, 10));
    const fy = getFYFromDate(date);
    const paymentKey = `${fy}/Payments/${Date.now()}_${file.name}`;

    const fileBuffer = await file.arrayBuffer();
    await uploadRawToR2(paymentKey, fileBuffer, file.type, c.env);

    let ocrData: Record<string, unknown> = {};
    try {
      const ocr = await extractDocument(
        fileBuffer,
        file.type,
        "payment_proof",
        c.env.ANTHROPIC_API_KEY,
      );
      if (ocr.type === "payment_proof") ocrData = ocr.data as unknown as Record<string, unknown>;
    } catch (ocrErr) {
      console.error("[expenses/payments] OCR failed (continuing):", ocrErr);
    }

    const amountOverride = formData.get("amount_override");
    const amount = amountOverride ? String(amountOverride) : String(ocrData["amount_inr"] ?? "");

    const now = new Date().toISOString();
    const paymentRow = [
      String(rowNum),
      String(ocrData["date"] ?? date),
      amount,
      String(ocrData["payment_method"] ?? ""),
      String(ocrData["upi_transaction_id"] ?? ""),
      paymentKey,
      String(ocrData["confidence"] ?? "low"),
      now,
    ];
    const paymentRowNum = await appendRow("Payments", paymentRow, c.env);

    const paymentStatus = expRow[11] ?? "unpaid";
    const paymentDate = ocrData["date"] ? String(ocrData["date"]) : null;
    if (paymentDate && paymentStatus === "unpaid") {
      await updateCell("Expenses", rowNum, "A", paymentDate, c.env);
    }

    const { status, totalPaid } = await recalcPaymentStatus(rowNum, c.env);

    return c.json({
      success: true,
      data: { paymentRowNum, paymentKey, ocrData, status, totalPaid },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to add payment";
    console.error("[expenses/payments]", msg);
    return c.json({ success: false, error: msg, code: "SHEET_ERROR" }, 500);
  }
});

app.post("/expenses/:rowNum/payments/manual", ownerOnly, async (c) => {
  const rowNum = parseInt(c.req.param("rowNum") ?? "", 10);
  if (isNaN(rowNum)) {
    return c.json({ success: false, error: "Invalid row number", code: "VALIDATION_ERROR" }, 400);
  }

  const body = (await c.req.json()) as {
    amount?: string;
    date?: string;
    payment_method?: string;
    reference?: string;
  };

  if (!body.amount || !body.reference) {
    return c.json(
      { success: false, error: "amount and reference are required", code: "VALIDATION_ERROR" },
      400,
    );
  }

  try {
    const { paymentRowNum, status, totalPaid } = await addManualPayment(c.env, rowNum, {
      amount: body.amount,
      reference: body.reference,
      date: body.date,
      payment_method: body.payment_method,
    });

    return c.json({
      success: true,
      data: { paymentRowNum, paymentKey: "", status, totalPaid },
    });
  } catch (err) {
    if (err instanceof MutationError) {
      return c.json({ success: false, error: err.message, code: "NOT_FOUND" }, 404);
    }
    const msg = err instanceof Error ? err.message : "Failed to add manual payment";
    console.error("[expenses/payments/manual]", msg);
    return c.json({ success: false, error: msg, code: "SHEET_ERROR" }, 500);
  }
});

app.delete("/expenses/:rowNum/payments/:paymentRow", ownerOnly, async (c) => {
  const expRowNum = parseInt(c.req.param("rowNum") ?? "", 10);
  const paymentRowNum = parseInt(c.req.param("paymentRow") ?? "", 10);
  if (isNaN(expRowNum) || isNaN(paymentRowNum)) {
    return c.json({ success: false, error: "Invalid row numbers", code: "VALIDATION_ERROR" }, 400);
  }

  try {
    const payRow = await getRow("Payments", paymentRowNum, c.env);
    const fileKey = payRow[5] ?? "";
    if (fileKey) {
      try {
        await deleteFromR2(fileKey, c.env);
      } catch (r2Err) {
        console.error("[expenses/payments/delete] R2 cleanup failed:", r2Err);
      }
    }

    await deleteRow("Payments", paymentRowNum, c.env);
    const { status, totalPaid } = await recalcPaymentStatus(expRowNum, c.env);

    return c.json({ success: true, data: { deleted: true, status, totalPaid } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to delete payment";
    console.error("[expenses/payments/delete]", msg);
    return c.json({ success: false, error: msg, code: "SHEET_ERROR" }, 500);
  }
});

app.patch("/transactions/:id/move", ownerOnly, async (c) => {
  const id = c.req.param("id") ?? "";
  const match = id.match(/^Expenses-(\d+)$/);
  if (!match) {
    return c.json(
      {
        success: false,
        error: "Invalid id format. Must be Expenses-RowNum",
        code: "VALIDATION_ERROR",
      },
      400,
    );
  }
  const rowNum = parseInt(match[1]!, 10);

  try {
    const result = await moveBusinessType(c.env, rowNum);
    return c.json({ success: true, data: { id, ...result } });
  } catch (err) {
    if (err instanceof MutationError) {
      return c.json({ success: false, error: err.message, code: "NOT_FOUND" }, 404);
    }
    const msg = err instanceof Error ? err.message : "Failed to move transaction";
    console.error("[transactions/move]", msg);
    return c.json({ success: false, error: msg, code: "SHEET_ERROR" }, 500);
  }
});

app.patch("/transactions/:id", ownerOnly, async (c) => {
  const id = c.req.param("id") ?? "";
  const match = id.match(/^(Income|Expenses)-(\d+)$/);
  if (!match) {
    return c.json(
      {
        success: false,
        error: "Invalid id format. Expected: Tab-RowNum",
        code: "VALIDATION_ERROR",
      },
      400,
    );
  }

  const tab = match[1]!;
  const rowNum = parseInt(match[2]!, 10);

  try {
    const body = (await c.req.json()) as { values: string[] };
    if (!body.values || !Array.isArray(body.values)) {
      return c.json(
        {
          success: false,
          error: "Request body must include values array",
          code: "VALIDATION_ERROR",
        },
        400,
      );
    }

    await updateRow(tab, rowNum, body.values, c.env);
    return c.json({ success: true, data: { id, updated: true } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to update transaction";
    console.error("[transactions/patch]", msg);
    return c.json({ success: false, error: msg, code: "SHEET_ERROR" }, 500);
  }
});

app.delete("/transactions/:id", ownerOnly, async (c) => {
  const id = c.req.param("id") ?? "";
  const match = id.match(/^(Income|Expenses)-(\d+)$/);
  if (!match) {
    return c.json(
      {
        success: false,
        error: "Invalid id format. Expected: Tab-RowNum",
        code: "VALIDATION_ERROR",
      },
      400,
    );
  }

  const tab = match[1]!;
  const rowNum = parseInt(match[2]!, 10);

  try {
    const row = await getRow(tab, rowNum, c.env);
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
        await deleteFromR2(key, c.env);
      } catch (r2Err) {
        console.error("[transactions/delete] R2 cleanup failed (continuing):", r2Err);
      }
    }

    if (tab === "Expenses") {
      try {
        const payments = await getPaymentsForExpense(rowNum, c.env);
        for (const p of payments) {
          if (p.file_key) {
            try {
              await deleteFromR2(p.file_key, c.env);
            } catch {
              /* continue */
            }
          }
          await deleteRow("Payments", p.paymentRow, c.env);
        }
      } catch (payErr) {
        console.error("[transactions/delete] Payment cleanup failed (continuing):", payErr);
      }
    }

    await deleteRow(tab, rowNum, c.env);
    return c.json({ success: true, data: { id, deleted: true, fileDeleted: !!fileKey } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to delete transaction";
    console.error("[transactions/delete]", msg);
    return c.json({ success: false, error: msg, code: "SHEET_ERROR" }, 500);
  }
});

app.get("/dashboard/summary", async (c) => {
  const fy = c.req.query("fy") ?? getCurrentFY();

  try {
    const data = await getDashboardSummary(c.env, fy);
    return c.json({ success: true, data });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to compute summary";
    console.error("[dashboard/summary]", msg);
    return c.json({ success: false, error: msg, code: "SHEET_ERROR" }, 500);
  }
});

app.get("/dashboard/monthly", async (c) => {
  const fy = c.req.query("fy") ?? getCurrentFY();

  try {
    const months = await getMonthlyBreakdown(c.env, fy);
    return c.json({ success: true, data: { fy, months } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to compute monthly data";
    console.error("[dashboard/monthly]", msg);
    return c.json({ success: false, error: msg, code: "SHEET_ERROR" }, 500);
  }
});

app.get("/tax/estimate", async (c) => {
  const fy = c.req.query("fy") ?? getCurrentFY();

  try {
    const stored = await c.env.FINANCE_KV.get(`tax_estimate_${fy}`);
    const estimated_annual = stored ? parseFloat(stored) : null;
    return c.json({ success: true, data: { fy, estimated_annual } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to read estimate";
    return c.json({ success: false, error: msg, code: "SHEET_ERROR" }, 500);
  }
});

app.put("/tax/estimate", ownerOnly, async (c) => {
  const body = (await c.req.json()) as { fy?: string; estimated_annual?: number };

  if (!body.fy || typeof body.estimated_annual !== "number" || body.estimated_annual < 0) {
    return c.json(
      {
        success: false,
        error: "fy (string) and estimated_annual (non-negative number) are required",
        code: "VALIDATION_ERROR",
      },
      400,
    );
  }

  try {
    await c.env.FINANCE_KV.put(`tax_estimate_${body.fy}`, String(body.estimated_annual));
    return c.json({
      success: true,
      data: { fy: body.fy, estimated_annual: body.estimated_annual },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to save estimate";
    return c.json({ success: false, error: msg, code: "SHEET_ERROR" }, 500);
  }
});

app.onError((err, c) => {
  if (err instanceof ZodError) {
    return c.json({ success: false, error: err.message, code: "VALIDATION_ERROR" }, 400);
  }
  console.error(err);
  return c.json({ success: false, error: "Internal server error", code: "INTERNAL_ERROR" }, 500);
});
