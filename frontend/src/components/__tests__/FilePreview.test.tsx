import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import { FilePreview } from "../FilePreview";
import type { PaymentEntry } from "../../api/transactions";

vi.mock("../../api/client", () => ({
  api: { get: vi.fn() },
}));

vi.mock("../../api/transactions", () => ({
  getExpensePayments: vi.fn(),
  addExpensePayment: vi.fn(),
  deleteExpensePayment: vi.fn(),
  addManualPayment: vi.fn(),
}));

vi.mock("../../lib/compressImage", () => ({
  maybeCompressImage: vi.fn(),
}));

import { api } from "../../api/client";
import {
  getExpensePayments,
  addExpensePayment,
  deleteExpensePayment,
  addManualPayment,
} from "../../api/transactions";
import { maybeCompressImage } from "../../lib/compressImage";

function mimeFor(url: string): string {
  if (url.endsWith(".png")) return "image/png";
  if (url.endsWith(".pdf")) return "application/pdf";
  return "application/octet-stream";
}

function payment(overrides: Partial<PaymentEntry>): PaymentEntry {
  return {
    paymentRow: 2,
    expense_row: "12",
    date: "2026-04-10",
    amount_inr: "600",
    payment_method: "upi",
    upi_txn_id: "UPI123",
    file_key: "payments/p1.png",
    confidence: "high",
    added_at: "",
    ...overrides,
  };
}

let urlCounter = 0;
const createObjectURL = vi.fn(() => `blob:mock/${++urlCounter}`);
const revokeObjectURL = vi.fn();
URL.createObjectURL = createObjectURL;
URL.revokeObjectURL = revokeObjectURL;

beforeEach(() => {
  vi.clearAllMocks();
  urlCounter = 0;
  vi.mocked(api.get).mockImplementation(async (url: string) => ({
    data: new Blob(["bytes"], { type: mimeFor(url) }),
  }));
  vi.mocked(getExpensePayments).mockResolvedValue([]);
  vi.mocked(maybeCompressImage).mockImplementation(async (f) => f);
});

describe("FilePreview document pane", () => {
  it("fetches the file as a blob and previews an image with a download link", async () => {
    render(<FilePreview fileKey="bills/2026/receipt one.png" onClose={vi.fn()} />);

    const img = await screen.findByRole("img", { name: "receipt one.png" });
    expect(img).toHaveAttribute("src", "blob:mock/1");
    expect(api.get).toHaveBeenCalledWith(
      `/files/${encodeURIComponent("bills/2026/receipt one.png")}`,
      { responseType: "blob" },
    );
    const download = screen.getByRole("link", { name: /Download/ });
    expect(download).toHaveAttribute("href", "blob:mock/1");
    expect(download).toHaveAttribute("download", "receipt one.png");
    expect(screen.queryByRole("button", { name: "Document" })).not.toBeInTheDocument();
  });

  it("renders PDFs in an iframe", async () => {
    render(<FilePreview fileKey="invoices/inv.pdf" onClose={vi.fn()} />);

    const frame = await screen.findByTitle("inv.pdf");
    expect(frame.tagName).toBe("IFRAME");
    expect(frame).toHaveAttribute("src", "blob:mock/1");
  });

  it("shows a fallback for unsupported types but still offers download", async () => {
    render(<FilePreview fileKey="misc/data.bin" onClose={vi.fn()} />);

    expect(await screen.findByText("Preview not available for this file type")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Download/ })).toBeInTheDocument();
  });

  it("shows an error and no download link when the fetch fails", async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error("404"));
    render(<FilePreview fileKey="gone.png" onClose={vi.fn()} />);

    expect(await screen.findByText("Failed to load file")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Download/ })).not.toBeInTheDocument();
  });

  it("revokes the object URL on unmount", async () => {
    const { unmount } = render(<FilePreview fileKey="a.png" onClose={vi.fn()} />);
    await screen.findByRole("img");

    unmount();

    expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock/1");
  });

  it("closes from the X button and backdrop but not from inside the dialog", async () => {
    const onClose = vi.fn();
    const { container } = render(<FilePreview fileKey="a.png" onClose={onClose} />);
    await screen.findByRole("img");

    fireEvent.click(screen.getByRole("img"));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Close preview" }));
    fireEvent.click(container.firstElementChild!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

describe("FilePreview FIRA tab", () => {
  it("switches between multiple FIRA files", async () => {
    render(
      <FilePreview
        fileKey="income/inv.pdf"
        firaFileKey="fira/one.png,fira/two.pdf,"
        tabLabels={["Invoice", "FIRA"]}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Invoice" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Payments/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^FIRA/ }));

    expect(await screen.findByRole("img", { name: "one.png" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "FIRA #2" }));
    expect(await screen.findByTitle("two.pdf")).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith(`/files/${encodeURIComponent("fira/two.pdf")}`, {
      responseType: "blob",
    });

    fireEvent.click(screen.getByRole("button", { name: "Invoice" }));
    expect(await screen.findByTitle("inv.pdf")).toBeInTheDocument();
  });

  it("uses the second tab label for the FIRA tab", async () => {
    render(
      <FilePreview
        fileKey="inv.pdf"
        firaFileKey="fira/only.pdf"
        tabLabels={["Skydo Invoice", "Bank FIRA"]}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Skydo Invoice" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Bank FIRA" })).toBeInTheDocument();
  });

  it("shows no FIRA picker for a single FIRA file", async () => {
    render(<FilePreview fileKey="inv.pdf" firaFileKey="fira/only.pdf" onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "FIRA" }));

    expect(await screen.findByTitle("only.pdf")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "FIRA #1" })).not.toBeInTheDocument();
  });
});

describe("FilePreview payments tab – no payments yet", () => {
  async function openPayments(props: Partial<Parameters<typeof FilePreview>[0]> = {}) {
    const utils = render(
      <FilePreview
        fileKey="bills/bill.pdf"
        expenseRowNum={12}
        invoiceAmount={1000}
        onClose={vi.fn()}
        {...props}
      />,
    );
    await waitFor(() => expect(getExpensePayments).toHaveBeenCalledWith(12));
    fireEvent.click(screen.getByRole("button", { name: "Payments" }));
    await screen.findByText("No payment proofs yet");
    return utils;
  }

  it("shows the unpaid status and upload prompt", async () => {
    await openPayments();

    expect(screen.getByText("Unpaid")).toBeInTheDocument();
    expect(screen.getByText("₹0 / ₹1,000")).toBeInTheDocument();
    expect(screen.getByText("Add Payment Proof")).toBeInTheDocument();
  });

  it("treats a failed payments fetch as no payments", async () => {
    vi.mocked(getExpensePayments).mockRejectedValue(new Error("500"));
    await openPayments();

    expect(screen.getByText("Unpaid")).toBeInTheDocument();
  });

  it("uploads a compressed payment proof with the amount override", async () => {
    const onPaymentsChanged = vi.fn();
    const compressed = new File(["small"], "upi.jpg", { type: "image/jpeg" });
    vi.mocked(maybeCompressImage).mockResolvedValue(compressed);
    vi.mocked(addExpensePayment).mockResolvedValue({
      paymentRowNum: 3,
      paymentKey: "k",
      status: "paid",
      totalPaid: 1000,
    });
    const { container } = await openPayments({ onPaymentsChanged });

    fireEvent.change(screen.getByPlaceholderText("Amount (blank = OCR)"), {
      target: { value: "1000" },
    });
    vi.mocked(getExpensePayments).mockResolvedValue([payment({ amount_inr: "1,000" })]);
    const original = new File(["big"], "upi.png", { type: "image/png" });
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [original] },
    });

    await waitFor(() => expect(onPaymentsChanged).toHaveBeenCalledTimes(1));
    expect(maybeCompressImage).toHaveBeenCalledWith(original);
    expect(addExpensePayment).toHaveBeenCalledWith(12, compressed, "1000");
    expect(await screen.findByText("Paid")).toBeInTheDocument();
    expect(screen.getByText("₹1,000 / ₹1,000")).toBeInTheDocument();
  });

  it("sends no override when the amount is blank and shows an error on failure", async () => {
    const onPaymentsChanged = vi.fn();
    vi.mocked(addExpensePayment).mockRejectedValue(new Error("OCR failed"));
    const { container } = await openPayments({ onPaymentsChanged });

    const file = new File(["pdf"], "proof.pdf", { type: "application/pdf" });
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [file] },
    });

    await waitFor(() => expect(addExpensePayment).toHaveBeenCalledWith(12, file, undefined));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't add the payment proof. Please try again.",
    );
    expect(screen.getByText("Add Payment Proof")).toBeInTheDocument();
    expect(onPaymentsChanged).not.toHaveBeenCalled();
    // Cleared so picking the same file again triggers a new upload.
    expect((container.querySelector('input[type="file"]') as HTMLInputElement).value).toBe("");
  });

  it("saves a manual reference prefilled with the invoice amount", async () => {
    const onPaymentsChanged = vi.fn();
    vi.mocked(addManualPayment).mockResolvedValue({
      paymentRowNum: 4,
      status: "paid",
      totalPaid: 1000,
    });
    const { container } = await openPayments({ onPaymentsChanged });

    fireEvent.click(screen.getByRole("button", { name: "No file? Enter reference manually" }));

    const save = screen.getByRole("button", { name: "Save Reference" });
    expect(screen.getByPlaceholderText("Amount (INR) *")).toHaveValue(1000);
    expect(save).toBeDisabled();

    fireEvent.change(screen.getByPlaceholderText("Reference number *"), {
      target: { value: "UTR998" },
    });
    fireEvent.change(container.querySelector('input[type="date"]')!, {
      target: { value: "2026-05-02" },
    });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "bank" } });
    expect(save).toBeEnabled();
    fireEvent.click(save);

    await waitFor(() => expect(onPaymentsChanged).toHaveBeenCalledTimes(1));
    expect(addManualPayment).toHaveBeenCalledWith(12, {
      amount: "1000",
      date: "2026-05-02",
      payment_method: "bank",
      reference: "UTR998",
    });
    expect(screen.queryByPlaceholderText("Reference number *")).not.toBeInTheDocument();
  });

  it("keeps the manual form open when saving fails", async () => {
    vi.mocked(addManualPayment).mockRejectedValue(new Error("boom"));
    await openPayments();

    fireEvent.click(screen.getByRole("button", { name: "No file? Enter reference manually" }));
    fireEvent.change(screen.getByPlaceholderText("Reference number *"), {
      target: { value: "UTR1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Reference" }));

    await waitFor(() => expect(addManualPayment).toHaveBeenCalled());
    expect(await screen.findByRole("button", { name: "Save Reference" })).toBeEnabled();
    expect(screen.getByPlaceholderText("Reference number *")).toHaveValue("UTR1");
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't save the reference.");
  });

  it("shows the server's error message when it gives one", async () => {
    vi.mocked(addManualPayment).mockRejectedValue(
      Object.assign(new Error("Request failed"), {
        isAxiosError: true,
        response: { data: { error: "Expenses row 12 not found" } },
      }),
    );
    await openPayments();

    fireEvent.click(screen.getByRole("button", { name: "No file? Enter reference manually" }));
    fireEvent.change(screen.getByPlaceholderText("Reference number *"), {
      target: { value: "UTR1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Reference" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Expenses row 12 not found");
  });

  it("can switch back from the manual form to file upload", async () => {
    await openPayments({ invoiceAmount: undefined });

    fireEvent.click(screen.getByRole("button", { name: "No file? Enter reference manually" }));
    expect(screen.getByPlaceholderText("Amount (INR) *")).toHaveValue(null);
    expect(screen.queryByText("Unpaid")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Upload a file instead" }));
    expect(screen.getByText("Add Payment Proof")).toBeInTheDocument();
  });
});

describe("FilePreview payments tab – existing payments", () => {
  const filePayment = payment({ paymentRow: 2, amount_inr: "600" });
  const manualPayment = payment({
    paymentRow: 3,
    amount_inr: "1,000",
    payment_method: "bank",
    upi_txn_id: "UTR555",
    file_key: "",
    date: "2026-04-20",
  });

  async function openPayments(invoiceAmount: number, onPaymentsChanged = vi.fn()) {
    const utils = render(
      <FilePreview
        fileKey="bills/bill.pdf"
        expenseRowNum={12}
        invoiceAmount={invoiceAmount}
        onPaymentsChanged={onPaymentsChanged}
        onClose={vi.fn()}
      />,
    );
    const tab = await screen.findByRole("button", { name: /Payments\s*2/ });
    fireEvent.click(tab);
    await screen.findByRole("img", { name: "p1.png" });
    return utils;
  }

  beforeEach(() => {
    vi.mocked(getExpensePayments).mockResolvedValue([filePayment, manualPayment]);
  });

  it("shows partial status with the remaining amount", async () => {
    await openPayments(2000);

    expect(screen.getByText("Partial")).toBeInTheDocument();
    expect(screen.getByText("₹1,600 / ₹2,000")).toBeInTheDocument();
    expect(screen.getByText("(₹400 remaining)")).toBeInTheDocument();
  });

  it("shows overpaid status with the excess", async () => {
    await openPayments(1500);

    expect(screen.getByText("Overpaid")).toBeInTheDocument();
    expect(screen.getByText("(₹100 over)")).toBeInTheDocument();
  });

  it("previews the selected file payment and switches to a manual reference", async () => {
    await openPayments(1600);

    expect(screen.getByText("Paid")).toBeInTheDocument();
    expect(screen.getByText("2026-04-10 · upi · UPI123")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "p1.png" })).toHaveAttribute(
      "src",
      expect.stringMatching(/^blob:mock\//),
    );

    fireEvent.click(screen.getByRole("button", { name: /#2/ }));

    expect(screen.getByText("Manual Reference")).toBeInTheDocument();
    expect(screen.getByText("UTR555")).toBeInTheDocument();
    expect(screen.getByText("₹1,000 · BANK")).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });

  it("removes the selected payment and refreshes the list", async () => {
    const onPaymentsChanged = vi.fn();
    vi.mocked(deleteExpensePayment).mockResolvedValue({ status: "partial", totalPaid: 600 });
    await openPayments(1600, onPaymentsChanged);

    fireEvent.click(screen.getByRole("button", { name: /#2/ }));
    vi.mocked(getExpensePayments).mockResolvedValue([filePayment]);
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));

    await waitFor(() => expect(onPaymentsChanged).toHaveBeenCalledTimes(1));
    expect(deleteExpensePayment).toHaveBeenCalledWith(12, 3);
    expect(await screen.findByText("Partial")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /#2/ })).not.toBeInTheDocument();
  });

  it("shows an error when deleting a payment fails", async () => {
    const onPaymentsChanged = vi.fn();
    vi.mocked(deleteExpensePayment).mockRejectedValue(new Error("403"));
    await openPayments(1600, onPaymentsChanged);

    fireEvent.click(screen.getByRole("button", { name: "Remove" }));

    await waitFor(() => expect(deleteExpensePayment).toHaveBeenCalledWith(12, 2));
    expect(onPaymentsChanged).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /#2/ })).toBeInTheDocument();
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't delete the payment.");
  });

  it("adds another proof from the pill bar", async () => {
    vi.mocked(addExpensePayment).mockResolvedValue({
      paymentRowNum: 5,
      paymentKey: "k",
      status: "overpaid",
      totalPaid: 1700,
    });
    const { container } = await openPayments(1600);
    const pillBar = screen.getByText("+ Add").parentElement!;

    fireEvent.change(within(pillBar).getByPlaceholderText("Amt (blank = OCR)"), {
      target: { value: "100" },
    });
    const file = new File(["x"], "extra.png", { type: "image/png" });
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [file] },
    });

    await waitFor(() => expect(addExpensePayment).toHaveBeenCalledWith(12, file, "100"));
  });
});
