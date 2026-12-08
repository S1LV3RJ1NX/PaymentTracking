import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Upload } from "../Upload";
import { extractFile, confirmUpload, cancelUpload, createManualExpense } from "../../api/upload";
import type { ExtractResponse, ConfirmResponse } from "../../api/upload";

const dropState = vi.hoisted(() => ({ files: null as File[] | null }));

vi.mock("../../api/upload", () => ({
  extractFile: vi.fn(),
  confirmUpload: vi.fn(),
  cancelUpload: vi.fn(),
  createManualExpense: vi.fn(),
}));

vi.mock("react-dropzone", () => ({
  useDropzone: vi
    .fn()
    .mockImplementation(
      ({ onDrop, multiple }: { onDrop: (f: File[]) => void; multiple?: boolean }) => ({
        getRootProps: () => ({
          onClick: () => {
            const files =
              dropState.files ??
              (multiple
                ? [
                    new File(["a"], "a.pdf", { type: "application/pdf" }),
                    new File(["b"], "b.pdf", { type: "application/pdf" }),
                  ]
                : [new File(["test"], "test.pdf", { type: "application/pdf" })]);
            onDrop(files);
          },
        }),
        getInputProps: () => ({}),
        isDragActive: false,
      }),
    ),
}));

const TODAY = new Date().toISOString().slice(0, 10);
const MANUAL_TOGGLE = /No document — enter reference & amount manually/;

function axiosError(data: Record<string, unknown>, code?: string) {
  return Object.assign(new Error("Request failed"), {
    isAxiosError: true,
    code,
    response: { data },
  });
}

function extracted(
  uploadType: ExtractResponse["data"]["uploadType"],
  fields: Record<string, unknown>,
  status: "confirmed" | "review" = "confirmed",
  fileKey = "FY26-27/doc.pdf",
): ExtractResponse {
  return { success: true, data: { status, uploadType, extracted: fields, fileKey } };
}

function confirmed(data: Partial<ConfirmResponse["data"]> = {}): ConfirmResponse {
  return {
    success: true,
    data: { uploadType: "expense", fileKey: "FY26-27/doc.pdf", ...data },
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** FieldInput / ComboInput labels are not linked to their controls, so find the sibling control. */
function field(label: string): HTMLInputElement {
  const el = screen
    .getByText(label, { selector: "label" })
    .parentElement!.querySelector("input, select");
  if (!el) throw new Error(`No control for label ${label}`);
  return el as HTMLInputElement;
}

async function pickFileAndExtract(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByText("Tap to select or drop file"));
  await user.click(screen.getByRole("button", { name: "Upload & Extract" }));
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const fn of [extractFile, confirmUpload, cancelUpload, createManualExpense]) {
    vi.mocked(fn).mockReset();
  }
  dropState.files = null;
});

describe("Upload: manual entry (no document)", () => {
  it("only offers manual mode for the Expense type", async () => {
    const user = userEvent.setup();
    render(<Upload />);

    expect(screen.getByLabelText(MANUAL_TOGGLE)).not.toBeChecked();

    for (const label of ["Skydo Invoice", "FIRA / BIRC", "Other"]) {
      await user.click(screen.getByText(label));
      expect(screen.queryByLabelText(MANUAL_TOGGLE)).not.toBeInTheDocument();
    }
  });

  it("swaps the drop zone for the manual form with sensible defaults", async () => {
    const user = userEvent.setup();
    render(<Upload />);

    await user.click(screen.getByLabelText(MANUAL_TOGGLE));

    expect(screen.queryByText("Tap to select or drop file")).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/description \(optional\)/i)).not.toBeInTheDocument();
    expect(field("Date")).toHaveValue(TODAY);
    expect(field("Amount (INR)")).toHaveValue(null);
    expect(field("Description")).toHaveValue("");
    expect(field("Reference number")).toHaveValue("");
    expect(field("Category")).toHaveValue("other");
    expect(field("Vendor (optional)")).toHaveValue("");
    expect(field("Payment method")).toHaveValue("bank");
    expect(screen.getByRole("button", { name: "Save Entry" })).toBeDisabled();
  });

  it("saves the entry with every field, trimmed text and the selected business %", async () => {
    vi.mocked(createManualExpense).mockResolvedValueOnce({
      rowNum: 9,
      paymentRowNum: 4,
      status: "paid",
      totalPaid: 1234.5,
    });
    const user = userEvent.setup();
    render(<Upload />);

    await user.click(screen.getByLabelText(MANUAL_TOGGLE));
    fireEvent.change(field("Date"), { target: { value: "2026-11-30" } });
    await user.type(field("Amount (INR)"), "1234.5");
    await user.type(field("Description"), "  NEFT to landlord  ");
    await user.type(field("Reference number"), " UTR123 ");
    await user.clear(field("Category"));
    await user.type(field("Category"), "Office Supplies");
    await user.tab();
    expect(field("Category")).toHaveValue("office_supplies");
    await user.type(field("Vendor (optional)"), " Landlord ");
    await user.selectOptions(field("Payment method"), "upi");
    await user.click(screen.getByRole("button", { name: "Non-business" }));

    await user.click(screen.getByRole("button", { name: "Save Entry" }));

    expect(createManualExpense).toHaveBeenCalledTimes(1);
    expect(createManualExpense).toHaveBeenCalledWith({
      date: "2026-11-30",
      amount: 1234.5,
      description: "NEFT to landlord",
      reference: "UTR123",
      category: "office_supplies",
      vendor: "Landlord",
      payment_method: "upi",
      businessPct: 0,
    });
    expect(await screen.findByText("Manual expense recorded")).toBeInTheDocument();
    expect(screen.getByText("Saved without a document and marked paid.")).toBeInTheDocument();
  });

  it("'Add another' returns to an empty manual form", async () => {
    vi.mocked(createManualExpense).mockResolvedValueOnce({
      rowNum: 9,
      paymentRowNum: 4,
      status: "paid",
      totalPaid: 50,
    });
    const user = userEvent.setup();
    render(<Upload />);

    await user.click(screen.getByLabelText(MANUAL_TOGGLE));
    await user.type(field("Amount (INR)"), "50");
    await user.type(field("Description"), "Bank charge");
    await user.click(screen.getByRole("button", { name: "Save Entry" }));
    await user.click(await screen.findByRole("button", { name: "Add another" }));

    expect(screen.getByLabelText(MANUAL_TOGGLE)).toBeChecked();
    expect(field("Amount (INR)")).toHaveValue(null);
    expect(field("Description")).toHaveValue("");
    expect(field("Date")).toHaveValue(TODAY);
    expect(screen.getByRole("button", { name: "Save Entry" })).toBeDisabled();
  });

  it("keeps Save disabled until amount and a non-blank description are entered", async () => {
    const user = userEvent.setup();
    render(<Upload />);
    await user.click(screen.getByLabelText(MANUAL_TOGGLE));
    const save = screen.getByRole("button", { name: "Save Entry" });

    await user.type(field("Amount (INR)"), "10");
    expect(save).toBeDisabled();
    await user.type(field("Description"), "   ");
    expect(save).toBeDisabled();
    await user.type(field("Description"), "x");
    expect(save).toBeEnabled();
  });

  it("rejects a non-positive amount without calling the API", async () => {
    const user = userEvent.setup();
    render(<Upload />);
    await user.click(screen.getByLabelText(MANUAL_TOGGLE));

    await user.type(field("Amount (INR)"), "0");
    await user.type(field("Description"), "Zero");
    await user.click(screen.getByRole("button", { name: "Save Entry" }));

    expect(screen.getByText("Enter a positive amount and a description.")).toBeInTheDocument();
    expect(createManualExpense).not.toHaveBeenCalled();

    await user.click(screen.getByLabelText(MANUAL_TOGGLE));
    expect(
      screen.queryByText("Enter a positive amount and a description."),
    ).not.toBeInTheDocument();
  });

  it("shows the server's error message and stays on the form", async () => {
    vi.mocked(createManualExpense).mockRejectedValueOnce(
      axiosError({ error: "Duplicate reference UTR123" }),
    );
    const user = userEvent.setup();
    render(<Upload />);
    await user.click(screen.getByLabelText(MANUAL_TOGGLE));
    await user.type(field("Amount (INR)"), "99");
    await user.type(field("Description"), "Dup");
    await user.click(screen.getByRole("button", { name: "Save Entry" }));

    expect(await screen.findByText("Duplicate reference UTR123")).toBeInTheDocument();
    expect(screen.queryByText("Manual expense recorded")).not.toBeInTheDocument();
    expect(field("Amount (INR)")).toHaveValue(99);
    expect(screen.getByRole("button", { name: "Save Entry" })).toBeEnabled();
  });

  it("falls back to a generic message for non-axios errors", async () => {
    vi.mocked(createManualExpense).mockRejectedValueOnce(new Error("boom"));
    const user = userEvent.setup();
    render(<Upload />);
    await user.click(screen.getByLabelText(MANUAL_TOGGLE));
    await user.type(field("Amount (INR)"), "1");
    await user.type(field("Description"), "x");
    await user.click(screen.getByRole("button", { name: "Save Entry" }));

    expect(await screen.findByText("Failed to save entry. Please try again.")).toBeInTheDocument();
  });

  it("disables the form and type buttons while saving", async () => {
    const pending = deferred<Awaited<ReturnType<typeof createManualExpense>>>();
    vi.mocked(createManualExpense).mockReturnValueOnce(pending.promise);
    const user = userEvent.setup();
    render(<Upload />);
    await user.click(screen.getByLabelText(MANUAL_TOGGLE));
    await user.type(field("Amount (INR)"), "1");
    await user.type(field("Description"), "x");
    await user.click(screen.getByRole("button", { name: "Save Entry" }));

    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    expect(field("Amount (INR)")).toBeDisabled();
    expect(screen.getByText("Skydo Invoice").closest("button")).toBeDisabled();
    expect(screen.queryByLabelText(MANUAL_TOGGLE)).not.toBeInTheDocument();

    pending.resolve({ rowNum: 1, paymentRowNum: 1, status: "paid", totalPaid: 1 });
    expect(await screen.findByText("Manual expense recorded")).toBeInTheDocument();
  });

  it("switching to another document type turns manual mode off", async () => {
    const user = userEvent.setup();
    render(<Upload />);
    await user.click(screen.getByLabelText(MANUAL_TOGGLE));
    expect(screen.getByRole("button", { name: "Save Entry" })).toBeInTheDocument();

    await user.click(screen.getByText("Other"));
    expect(screen.queryByRole("button", { name: "Save Entry" })).not.toBeInTheDocument();
    expect(screen.getByText("Tap to select or drop file")).toBeInTheDocument();

    await user.click(screen.getByText("Expense"));
    expect(screen.getByLabelText(MANUAL_TOGGLE)).not.toBeChecked();
  });

  it("manual mode and batch mode are mutually exclusive", async () => {
    const user = userEvent.setup();
    render(<Upload />);

    await user.click(screen.getByLabelText(MANUAL_TOGGLE));
    expect(screen.queryByLabelText("Batch mode (multiple files)")).not.toBeInTheDocument();
    await user.click(screen.getByLabelText(MANUAL_TOGGLE));

    await user.click(screen.getByLabelText("Batch mode (multiple files)"));
    expect(screen.queryByLabelText(MANUAL_TOGGLE)).not.toBeInTheDocument();
  });
});

describe("Upload: single-document review forms", () => {
  it("Skydo: edits amount received and upper-cases currency before confirming", async () => {
    vi.mocked(extractFile).mockResolvedValueOnce(
      extracted("skydo_invoice", {
        date: "2026-11-02",
        payer: "Acme Inc",
        invoice_number: "INV-7",
        foreign_amount: 1000,
        currency: "USD",
        net_inr_received: 83000,
        skydo_prn: "PRN1",
        skydo_charges_inr: 250,
      }),
    );
    vi.mocked(confirmUpload).mockResolvedValueOnce(
      confirmed({ uploadType: "skydo_invoice", incomeRowNum: 5 }),
    );
    const user = userEvent.setup();
    render(<Upload />);
    await user.click(screen.getByText("Skydo Invoice"));
    await pickFileAndExtract(user);

    expect(await screen.findByText("Review skydo invoice")).toBeInTheDocument();
    expect(field("Payer")).toHaveValue("Acme Inc");
    expect(field("Amount received")).toHaveValue(1000);
    expect(field("Currency")).toHaveValue("USD");

    await user.clear(field("Amount received"));
    await user.type(field("Amount received"), "1500");
    await user.clear(field("Currency"));
    await user.type(field("Currency"), "eur");
    expect(field("Currency")).toHaveValue("EUR");
    fireEvent.change(field("Date"), { target: { value: "2026-11-03" } });
    await user.clear(field("Payer"));
    await user.type(field("Payer"), "Globex");
    await user.clear(field("Invoice number"));
    await user.type(field("Invoice number"), "INV-8");
    await user.clear(field("Net INR received"));
    await user.type(field("Net INR received"), "125000");
    await user.clear(field("Skydo PRN"));
    await user.type(field("Skydo PRN"), "PRN2");
    await user.clear(field("Skydo charges (INR)"));
    await user.type(field("Skydo charges (INR)"), "300");

    await user.click(screen.getByRole("button", { name: "Confirm & Save" }));

    expect(confirmUpload).toHaveBeenCalledWith(
      "skydo_invoice",
      "FY26-27/doc.pdf",
      {
        date: "2026-11-03",
        payer: "Globex",
        invoice_number: "INV-8",
        foreign_amount: 1500,
        currency: "EUR",
        net_inr_received: 125000,
        skydo_prn: "PRN2",
        skydo_charges_inr: 300,
      },
      100,
    );
    expect(await screen.findByText("saved")).toBeInTheDocument();
    expect(screen.getByText("Saved as: doc.pdf")).toBeInTheDocument();
  });

  it("Skydo: shows USD when OCR found no currency and clears numeric fields to empty", async () => {
    vi.mocked(extractFile).mockResolvedValueOnce(
      extracted("skydo_invoice", { payer: "Acme", foreign_amount: 10 }, "review"),
    );
    const user = userEvent.setup();
    render(<Upload />);
    await user.click(screen.getByText("Skydo Invoice"));
    await pickFileAndExtract(user);

    expect(await screen.findByText("review")).toBeInTheDocument();
    expect(field("Currency")).toHaveValue("USD");
    await user.clear(field("Amount received"));
    expect(field("Amount received")).toHaveValue(null);
  });

  it("FIRA: edits fields and shows the linked income row after confirm", async () => {
    vi.mocked(extractFile).mockResolvedValueOnce(
      extracted("fira", {
        processed_date: "2026-11-05",
        inr_amount: 83000,
        remitter_name: "Acme",
        transaction_ref: "TRX1",
      }),
    );
    vi.mocked(confirmUpload).mockResolvedValueOnce(
      confirmed({ uploadType: "fira", linked: true, matchedRow: 7 }),
    );
    const user = userEvent.setup();
    render(<Upload />);
    await user.click(screen.getByText("FIRA / BIRC"));
    await pickFileAndExtract(user);

    expect(await screen.findByText("Review fira")).toBeInTheDocument();
    fireEvent.change(field("Processed date"), { target: { value: "2026-11-06" } });
    await user.clear(field("INR amount"));
    await user.type(field("INR amount"), "84000");
    await user.clear(field("Remitter name"));
    await user.type(field("Remitter name"), "Acme Ltd");
    await user.clear(field("Transaction ref"));
    await user.type(field("Transaction ref"), "TRX2");
    await user.click(screen.getByRole("button", { name: "Confirm & Save" }));

    expect(confirmUpload).toHaveBeenCalledWith(
      "fira",
      "FY26-27/doc.pdf",
      {
        processed_date: "2026-11-06",
        inr_amount: 84000,
        remitter_name: "Acme Ltd",
        transaction_ref: "TRX2",
      },
      100,
    );
    expect(await screen.findByText("FIRA linked to Income row 7")).toBeInTheDocument();
  });

  it("FIRA: shows the server message when it could not be linked", async () => {
    vi.mocked(extractFile).mockResolvedValueOnce(extracted("fira", { inr_amount: 1 }));
    vi.mocked(confirmUpload).mockResolvedValueOnce(
      confirmed({ uploadType: "fira", linked: false, message: "No matching income row" }),
    );
    const user = userEvent.setup();
    render(<Upload />);
    await user.click(screen.getByText("FIRA / BIRC"));
    await pickFileAndExtract(user);
    await user.click(await screen.findByRole("button", { name: "Confirm & Save" }));

    expect(await screen.findByText("No matching income row")).toBeInTheDocument();
  });

  it("Other: falls back to amount_inr / vendor and sends edits with non-business %", async () => {
    vi.mocked(extractFile).mockResolvedValueOnce(
      extracted("other", { date: "2026-11-01", amount_inr: 400, vendor: "Shop" }),
    );
    vi.mocked(confirmUpload).mockResolvedValueOnce(confirmed({ uploadType: "other" }));
    const user = userEvent.setup();
    render(<Upload />);
    await user.click(screen.getByText("Other"));
    await pickFileAndExtract(user);

    expect(await screen.findByText("Review other")).toBeInTheDocument();
    expect(field("Amount")).toHaveValue(400);
    expect(field("Vendor / Client")).toHaveValue("Shop");

    fireEvent.change(field("Date"), { target: { value: "2026-11-09" } });
    await user.clear(field("Amount"));
    await user.type(field("Amount"), "450");
    await user.type(field("Description"), "Stationery");
    await user.clear(field("Vendor / Client"));
    await user.type(field("Vendor / Client"), "Big Shop");
    await user.click(screen.getByRole("button", { name: "Non-business" }));
    await user.click(screen.getByRole("button", { name: "Confirm & Save" }));

    expect(confirmUpload).toHaveBeenCalledWith(
      "other",
      "FY26-27/doc.pdf",
      {
        date: "2026-11-09",
        amount_inr: 400,
        amount: 450,
        vendor: "Shop",
        description: "Stationery",
        vendor_or_client: "Big Shop",
      },
      0,
    );
  });

  it("Expense: edits every field, toggles expense type and passes the typed description", async () => {
    vi.mocked(extractFile).mockResolvedValueOnce(
      extracted(
        "expense",
        { date: "2026-11-01", amount_inr: 999, vendor: "ACT", category: "internet" },
        "review",
      ),
    );
    vi.mocked(confirmUpload).mockResolvedValueOnce(confirmed({ rowNum: 4 }));
    const user = userEvent.setup();
    render(<Upload />);
    await user.type(screen.getByLabelText("Description (optional)"), "Broadband Nov");
    await pickFileAndExtract(user);

    expect(extractFile).toHaveBeenCalledWith(expect.any(File), "expense", "Broadband Nov");
    expect(await screen.findByText("Review expense")).toBeInTheDocument();
    expect(field("Description")).toHaveValue("Broadband Nov");
    expect(field("Payment method")).toHaveValue("other");

    fireEvent.change(field("Date"), { target: { value: "2026-11-02" } });
    await user.clear(field("Amount (INR)"));
    await user.type(field("Amount (INR)"), "1099");
    await user.clear(field("Vendor"));
    await user.type(field("Vendor"), "Airtel");
    await user.clear(field("Category"));
    await user.type(field("Category"), "Telephone");
    await user.tab();
    await user.selectOptions(field("Payment method"), "card");
    await user.click(screen.getByRole("button", { name: "Non-business" }));
    await user.click(screen.getByRole("button", { name: "Business" }));
    await user.click(screen.getByRole("button", { name: "Confirm & Save" }));

    expect(confirmUpload).toHaveBeenCalledWith(
      "expense",
      "FY26-27/doc.pdf",
      {
        date: "2026-11-02",
        amount_inr: 1099,
        vendor: "Airtel",
        category: "telephone",
        description: "Broadband Nov",
        payment_method: "card",
      },
      100,
    );
  });

  it("shows confirm errors inside the review form and allows retry", async () => {
    vi.mocked(extractFile).mockResolvedValueOnce(extracted("expense", { amount_inr: 5 }));
    vi.mocked(confirmUpload)
      .mockRejectedValueOnce(axiosError({ error: "Sheet is locked" }))
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(confirmed());
    const user = userEvent.setup();
    render(<Upload />);
    await pickFileAndExtract(user);

    await user.click(await screen.findByRole("button", { name: "Confirm & Save" }));
    expect(await screen.findByText("Sheet is locked")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Confirm & Save" }));
    expect(
      await screen.findByText("Failed to save transaction. Please try again."),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Confirm & Save" }));
    expect(await screen.findByText("saved")).toBeInTheDocument();
    expect(confirmUpload).toHaveBeenCalledTimes(3);
  });

  it("disables the review form while confirming", async () => {
    vi.mocked(extractFile).mockResolvedValueOnce(extracted("expense", { amount_inr: 5 }));
    const pending = deferred<ConfirmResponse>();
    vi.mocked(confirmUpload).mockReturnValueOnce(pending.promise);
    const user = userEvent.setup();
    render(<Upload />);
    await pickFileAndExtract(user);
    await user.click(await screen.findByRole("button", { name: "Confirm & Save" }));

    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(field("Vendor")).toBeDisabled();

    pending.resolve(confirmed());
    expect(await screen.findByText("saved")).toBeInTheDocument();
  });

  it("Cancel deletes the uploaded file and returns to the start", async () => {
    vi.mocked(extractFile).mockResolvedValueOnce(extracted("expense", { amount_inr: 5 }));
    vi.mocked(cancelUpload).mockResolvedValueOnce(undefined);
    const user = userEvent.setup();
    render(<Upload />);
    await pickFileAndExtract(user);
    await user.click(await screen.findByRole("button", { name: "Cancel" }));

    expect(cancelUpload).toHaveBeenCalledWith("FY26-27/doc.pdf");
    expect(await screen.findByText("Tap to select or drop file")).toBeInTheDocument();
    expect(confirmUpload).not.toHaveBeenCalled();
  });

  it("Cancel still resets when the cleanup call fails", async () => {
    vi.mocked(extractFile).mockResolvedValueOnce(extracted("expense", { amount_inr: 5 }));
    vi.mocked(cancelUpload).mockRejectedValueOnce(new Error("gone"));
    const user = userEvent.setup();
    render(<Upload />);
    await pickFileAndExtract(user);
    await user.click(await screen.findByRole("button", { name: "Cancel" }));

    expect(await screen.findByText("Tap to select or drop file")).toBeInTheDocument();
  });

  it("shows a processing indicator and disables controls while extracting", async () => {
    const pending = deferred<ExtractResponse>();
    vi.mocked(extractFile).mockReturnValueOnce(pending.promise);
    const user = userEvent.setup();
    render(<Upload />);
    await pickFileAndExtract(user);

    expect(screen.getByText("Processing with OCR…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Processing…" })).toBeDisabled();
    expect(screen.getByText("FIRA / BIRC").closest("button")).toBeDisabled();
    expect(screen.queryByLabelText("Batch mode (multiple files)")).not.toBeInTheDocument();

    pending.resolve(extracted("expense", { amount_inr: 1 }));
    expect(await screen.findByText("Review expense")).toBeInTheDocument();
  });
});

describe("Upload: extraction error messages", () => {
  it.each([
    [axiosError({ code: "VALIDATION_ERROR", error: "File too large" }), "File too large"],
    [axiosError({ code: "OCR_FAILED", error: "blurry" }), "OCR failed: blurry"],
    [
      axiosError({ code: "OCR_FAILED" }),
      "Could not read the document. Try a clearer image or PDF.",
    ],
    [axiosError({ code: "STORAGE_ERROR" }), "Failed to save file. Please try again."],
    [axiosError({}, "ECONNABORTED"), "Upload timed out. Check your connection and try again."],
    [axiosError({ code: "OTHER" }), "Failed to process document. Please try again."],
  ])("maps %#", async (err, message) => {
    vi.mocked(extractFile).mockRejectedValueOnce(err);
    const user = userEvent.setup();
    render(<Upload />);
    await pickFileAndExtract(user);

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Upload & Extract" })).toBeEnabled();
  });
});

describe("Upload: batch mode", () => {
  it("is only available for Expense and Other", async () => {
    const user = userEvent.setup();
    render(<Upload />);
    await user.click(screen.getByLabelText("Batch mode (multiple files)"));
    expect(screen.getByText("Tap to select or drop files")).toBeInTheDocument();

    await user.click(screen.getByText("Other"));
    expect(screen.getByLabelText("Batch mode (multiple files)")).toBeChecked();

    await user.click(screen.getByText("Skydo Invoice"));
    expect(screen.queryByLabelText("Batch mode (multiple files)")).not.toBeInTheDocument();
    expect(screen.getByText("Tap to select or drop file")).toBeInTheDocument();
  });

  it("extracts each file, lets the user edit, and confirms only reviewable items", async () => {
    vi.mocked(extractFile)
      .mockResolvedValueOnce(
        extracted(
          "expense",
          { vendor: "ACT", amount_inr: 100, description: "Net", date: "2026-11-01" },
          "confirmed",
          "k/a.pdf",
        ),
      )
      .mockRejectedValueOnce(axiosError({ code: "OCR_FAILED", error: "blurry" }));
    vi.mocked(confirmUpload).mockResolvedValueOnce(confirmed({ fileKey: "k/a.pdf" }));
    const user = userEvent.setup();
    render(<Upload />);

    await user.click(screen.getByLabelText("Batch mode (multiple files)"));
    expect(screen.queryByLabelText("Description (optional)")).not.toBeInTheDocument();
    await user.click(screen.getByText("Tap to select or drop files"));
    expect(screen.getByText("2 files selected")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Upload & Extract 2 files" }));

    expect(await screen.findByText("Review 2 Documents")).toBeInTheDocument();
    expect(extractFile).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ name: "a.pdf" }),
      "expense",
    );
    expect(extractFile).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ name: "b.pdf" }),
      "expense",
    );
    expect(screen.getByText("OCR failed: blurry")).toBeInTheDocument();

    await user.clear(field("Vendor"));
    await user.type(field("Vendor"), "Airtel");
    await user.clear(field("Amount"));
    await user.type(field("Amount"), "120");
    await user.clear(field("Description"));
    await user.type(field("Description"), "Broadband");
    fireEvent.change(field("Date"), { target: { value: "2026-11-02" } });

    await user.click(screen.getByRole("button", { name: "Confirm 1 expense" }));

    expect(confirmUpload).toHaveBeenCalledTimes(1);
    expect(confirmUpload).toHaveBeenCalledWith(
      "expense",
      "k/a.pdf",
      { vendor: "Airtel", amount_inr: 120, description: "Broadband", date: "2026-11-02" },
      100,
    );
    expect(await screen.findByText("1 expense saved, 1 failed")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Upload more" }));
    expect(screen.getByLabelText("Batch mode (multiple files)")).not.toBeChecked();
    expect(screen.getByText("Tap to select or drop file")).toBeInTheDocument();
  });

  it("uses the batch business % and pluralises the summary", async () => {
    vi.mocked(extractFile)
      .mockResolvedValueOnce(extracted("expense", { amount_inr: 1 }, "confirmed", "k/a"))
      .mockResolvedValueOnce(extracted("expense", { amount_inr: 2 }, "confirmed", "k/b"));
    vi.mocked(confirmUpload).mockResolvedValue(confirmed());
    const user = userEvent.setup();
    render(<Upload />);

    await user.click(screen.getByLabelText("Batch mode (multiple files)"));
    await user.click(screen.getByRole("button", { name: "Non-business" }));
    await user.click(screen.getByText("Tap to select or drop files"));
    await user.click(screen.getByRole("button", { name: "Upload & Extract 2 files" }));
    await user.click(await screen.findByRole("button", { name: "Confirm 2 expenses" }));

    expect(confirmUpload).toHaveBeenNthCalledWith(1, "expense", "k/a", { amount_inr: 1 }, 0);
    expect(confirmUpload).toHaveBeenNthCalledWith(2, "expense", "k/b", { amount_inr: 2 }, 0);
    expect(await screen.findByText("2 expenses saved")).toBeInTheDocument();
  });

  it("stays on review with per-item errors when every confirm fails", async () => {
    dropState.files = [new File(["a"], "only.pdf", { type: "application/pdf" })];
    vi.mocked(extractFile).mockResolvedValueOnce(extracted("expense", { amount_inr: 1 }));
    vi.mocked(confirmUpload).mockRejectedValueOnce(axiosError({ error: "Row write failed" }));
    const user = userEvent.setup();
    render(<Upload />);

    await user.click(screen.getByLabelText("Batch mode (multiple files)"));
    await user.click(screen.getByText("Tap to select or drop files"));
    await user.click(screen.getByRole("button", { name: "Upload & Extract 1 file" }));
    expect(await screen.findByText("Review 1 Document")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Confirm 1 expense" }));

    expect(await screen.findByText("Row write failed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm 0 expenses" })).toBeDisabled();
    expect(screen.getByText("error")).toBeInTheDocument();
  });

  it("shows generic batch error messages for extract and confirm failures", async () => {
    dropState.files = [
      new File(["a"], "a.pdf", { type: "application/pdf" }),
      new File(["b"], "b.pdf", { type: "application/pdf" }),
      new File(["c"], "c.pdf", { type: "application/pdf" }),
    ];
    vi.mocked(extractFile)
      .mockResolvedValueOnce(extracted("expense", { amount_inr: 1 }, "confirmed", "k/a"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(axiosError({ code: "OCR_FAILED" }));
    vi.mocked(confirmUpload).mockRejectedValueOnce(new Error("offline"));
    const user = userEvent.setup();
    render(<Upload />);

    await user.click(screen.getByLabelText("Batch mode (multiple files)"));
    await user.click(screen.getByText("Tap to select or drop files"));
    await user.click(screen.getByRole("button", { name: "Upload & Extract 3 files" }));

    expect(await screen.findByText("Failed to process document.")).toBeInTheDocument();
    expect(screen.getByText("Could not read the document.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Confirm 1 expense" }));
    expect(await screen.findByText("Failed to save.")).toBeInTheDocument();
  });

  it("uses the server error for a non-OCR extract failure", async () => {
    dropState.files = [new File(["a"], "a.pdf", { type: "application/pdf" })];
    vi.mocked(extractFile).mockRejectedValueOnce(axiosError({ error: "Unsupported file" }));
    const user = userEvent.setup();
    render(<Upload />);
    await user.click(screen.getByLabelText("Batch mode (multiple files)"));
    await user.click(screen.getByText("Tap to select or drop files"));
    await user.click(screen.getByRole("button", { name: "Upload & Extract 1 file" }));

    expect(await screen.findByText("Unsupported file")).toBeInTheDocument();
  });

  it("shows progress while extracting and confirming", async () => {
    const ex = deferred<ExtractResponse>();
    const conf = deferred<ConfirmResponse>();
    vi.mocked(extractFile)
      .mockReturnValueOnce(ex.promise)
      .mockResolvedValueOnce(extracted("expense", { amount_inr: 2 }, "confirmed", "k/b"));
    vi.mocked(confirmUpload).mockReturnValueOnce(conf.promise).mockResolvedValueOnce(confirmed());
    const user = userEvent.setup();
    render(<Upload />);

    await user.click(screen.getByLabelText("Batch mode (multiple files)"));
    await user.click(screen.getByText("Tap to select or drop files"));
    await user.click(screen.getByRole("button", { name: "Upload & Extract 2 files" }));

    expect(screen.getByText("Processing 1 of 2…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Processing…" })).toBeDisabled();
    ex.resolve(extracted("expense", { amount_inr: 1 }, "confirmed", "k/a"));

    await user.click(await screen.findByRole("button", { name: "Confirm 2 expenses" }));
    expect(screen.getByRole("button", { name: "Saving 1 of 2…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    conf.resolve(confirmed());

    expect(await screen.findByText("2 expenses saved")).toBeInTheDocument();
  });

  it("Cancel on the batch review discards everything and leaves batch mode", async () => {
    vi.mocked(extractFile).mockResolvedValue(extracted("expense", { amount_inr: 1 }));
    const user = userEvent.setup();
    render(<Upload />);
    await user.click(screen.getByLabelText("Batch mode (multiple files)"));
    await user.click(screen.getByText("Tap to select or drop files"));
    await user.click(screen.getByRole("button", { name: "Upload & Extract 2 files" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));

    expect(confirmUpload).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Batch mode (multiple files)")).not.toBeChecked();
    await user.click(screen.getByLabelText("Batch mode (multiple files)"));
    expect(screen.getByRole("button", { name: "Upload & Extract 0 files" })).toBeDisabled();
  });

  it("collapses and expands item cards; Other items have no inline fields", async () => {
    vi.mocked(extractFile).mockResolvedValue(extracted("other", { amount: 1 }));
    const user = userEvent.setup();
    render(<Upload />);
    await user.click(screen.getByText("Other"));
    await user.click(screen.getByLabelText("Batch mode (multiple files)"));
    await user.click(screen.getByText("Tap to select or drop files"));
    await user.click(screen.getByRole("button", { name: "Upload & Extract 2 files" }));

    const card = await screen.findByRole("button", { name: /#1 a\.pdf/ });
    expect(within(card).getByText("review")).toBeInTheDocument();
    expect(screen.queryByText("Vendor", { selector: "label" })).not.toBeInTheDocument();
    await user.click(card);
    await user.click(card);
  });

  it("toggles an expense card's inline editor", async () => {
    dropState.files = [new File(["a"], "a.pdf", { type: "application/pdf" })];
    vi.mocked(extractFile).mockResolvedValueOnce(extracted("expense", { vendor: "X" }));
    const user = userEvent.setup();
    render(<Upload />);
    await user.click(screen.getByLabelText("Batch mode (multiple files)"));
    await user.click(screen.getByText("Tap to select or drop files"));
    await user.click(screen.getByRole("button", { name: "Upload & Extract 1 file" }));

    const card = await screen.findByRole("button", { name: /#1 a\.pdf/ });
    expect(field("Vendor")).toHaveValue("X");
    await user.click(card);
    expect(screen.queryByText("Vendor", { selector: "label" })).not.toBeInTheDocument();
    await user.click(card);
    await user.clear(field("Amount"));
    expect(field("Amount")).toHaveValue(null);
  });
});

describe("Upload: share target", () => {
  const originalCaches = (globalThis as { caches?: unknown }).caches;

  afterEach(() => {
    (globalThis as { caches?: unknown }).caches = originalCaches;
    window.history.replaceState({}, "", "/");
  });

  it("loads a file shared into the PWA and cleans up the cache", async () => {
    const del = vi.fn().mockResolvedValue(true);
    const res = {
      blob: () => Promise.resolve(new Blob(["pdf"], { type: "application/pdf" })),
      headers: new Headers({ "X-Filename": "shared-bill.pdf" }),
    };
    (globalThis as { caches?: unknown }).caches = {
      open: vi.fn().mockResolvedValue({ match: vi.fn().mockResolvedValue(res), delete: del }),
    };
    window.history.replaceState({}, "", "/upload?shared=1");

    render(<Upload />);

    expect(await screen.findByText("shared-bill.pdf")).toBeInTheDocument();
    await waitFor(() => expect(window.location.search).toBe(""));
    expect(del).toHaveBeenCalledWith("shared-file");
    expect(screen.getByRole("button", { name: "Upload & Extract" })).toBeEnabled();
  });

  it("ignores a missing Cache API", async () => {
    (globalThis as { caches?: unknown }).caches = undefined;
    window.history.replaceState({}, "", "/upload?shared=1");

    render(<Upload />);

    await waitFor(() => expect(window.location.pathname).toBe("/upload"));
    expect(window.location.search).toBe("");
    expect(screen.getByText("Tap to select or drop file")).toBeInTheDocument();
  });
});
