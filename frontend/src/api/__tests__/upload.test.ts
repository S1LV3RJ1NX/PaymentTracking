import { describe, it, expect, vi, beforeEach } from "vitest";
import { api } from "../client";
import { extractFile, confirmUpload, cancelUpload, createManualExpense } from "../upload";

vi.mock("../client", () => ({
  api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("extractFile", () => {
  const file = new File(["%PDF"], "invoice.pdf", { type: "application/pdf" });
  const response = {
    success: true,
    data: {
      status: "review",
      uploadType: "skydo_invoice",
      extracted: { amount: 10 },
      fileKey: "k",
    },
  };

  it("posts file and type as multipart with a 60s timeout", async () => {
    vi.mocked(api.post).mockResolvedValue({ data: response });

    const result = await extractFile(file, "skydo_invoice");

    const [url, form, config] = vi.mocked(api.post).mock.calls[0]!;
    expect(url).toBe("/upload/extract");
    expect(form).toBeInstanceOf(FormData);
    const entries = Object.fromEntries((form as FormData).entries());
    expect(Object.keys(entries)).toEqual(["file", "type"]);
    expect((entries.file as File).name).toBe("invoice.pdf");
    expect(entries.type).toBe("skydo_invoice");
    expect(config).toEqual({
      headers: { "Content-Type": "multipart/form-data" },
      timeout: 60_000,
    });
    expect(result).toEqual(response);
  });

  it("includes the description when provided", async () => {
    vi.mocked(api.post).mockResolvedValue({ data: response });

    await extractFile(file, "expense", "AWS bill");

    const form = vi.mocked(api.post).mock.calls[0]![1] as FormData;
    expect(form.get("description")).toBe("AWS bill");
    expect(form.get("type")).toBe("expense");
  });

  it("propagates request failures", async () => {
    vi.mocked(api.post).mockRejectedValue(new Error("timeout"));

    await expect(extractFile(file, "skydo_invoice")).rejects.toThrow("timeout");
  });
});

describe("confirmUpload", () => {
  it("posts the confirmed fields with businessPct", async () => {
    const response = { success: true, data: { uploadType: "expense", fileKey: "k", rowNum: 7 } };
    vi.mocked(api.post).mockResolvedValue({ data: response });

    const result = await confirmUpload("expense", "k", { amount: 10 }, 50);

    expect(api.post).toHaveBeenCalledWith("/upload/confirm", {
      uploadType: "expense",
      fileKey: "k",
      fields: { amount: 10 },
      businessPct: 50,
    });
    expect(result).toEqual(response);
  });

  it("sends businessPct null when omitted or null, but keeps 0", async () => {
    vi.mocked(api.post).mockResolvedValue({ data: {} });

    await confirmUpload("skydo_invoice", "a", {});
    await confirmUpload("skydo_invoice", "b", {}, null);
    await confirmUpload("expense", "c", {}, 0);

    const pcts = vi
      .mocked(api.post)
      .mock.calls.map((c) => (c[1] as { businessPct: unknown }).businessPct);
    expect(pcts).toEqual([null, null, 0]);
  });
});

describe("cancelUpload", () => {
  it("DELETEs with the fileKey in the request body", async () => {
    vi.mocked(api.delete).mockResolvedValue({ data: { success: true } });

    await expect(cancelUpload("uploads/x.pdf")).resolves.toBeUndefined();

    expect(api.delete).toHaveBeenCalledWith("/upload/cancel", {
      data: { fileKey: "uploads/x.pdf" },
    });
  });
});

describe("createManualExpense", () => {
  it("posts the expense and unwraps the data", async () => {
    const body = {
      date: "2026-05-01",
      amount: 1200,
      description: "Domain",
      reference: "UTR9",
      category: "Software",
      vendor: "Namecheap",
      payment_method: "card",
      businessPct: 100,
    };
    const data = { rowNum: 20, paymentRowNum: 5, status: "paid", totalPaid: 1200 };
    vi.mocked(api.post).mockResolvedValue({ data: { success: true, data } });

    const result = await createManualExpense(body);

    expect(api.post).toHaveBeenCalledWith("/upload/manual", body);
    expect(result).toEqual(data);
  });
});
