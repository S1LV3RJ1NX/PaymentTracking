import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, within, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Transactions } from "../Transactions";
import { FYProvider } from "../../context/FYContext";
import {
  getTransactions,
  updateTransaction,
  deleteTransaction,
  moveTransaction,
  attachFira,
  addExpensePayment,
  replaceBill,
  addManualPayment,
  downloadFiles,
} from "../../api/transactions";
import type { TransactionRow, TransactionsResponse } from "../../api/transactions";

vi.mock("../../api/transactions", () => ({
  getTransactions: vi.fn(),
  updateTransaction: vi.fn(),
  deleteTransaction: vi.fn(),
  moveTransaction: vi.fn(),
  attachFira: vi.fn(),
  addExpensePayment: vi.fn(),
  replaceBill: vi.fn(),
  addManualPayment: vi.fn(),
  downloadFiles: vi.fn(),
}));

vi.mock("../../components/FilePreview", () => ({
  FilePreview: (props: {
    fileKey: string;
    tabLabels?: [string, string];
    firaFileKey?: string;
    expenseRowNum?: number;
    invoiceAmount?: number;
    onClose: () => void;
    onPaymentsChanged?: () => void;
  }) => (
    <div data-testid="file-preview">
      <pre>
        {JSON.stringify({
          fileKey: props.fileKey,
          tabLabels: props.tabLabels ?? null,
          firaFileKey: props.firaFileKey ?? null,
          expenseRowNum: props.expenseRowNum ?? null,
          invoiceAmount: props.invoiceAmount ?? null,
        })}
      </pre>
      <button onClick={props.onPaymentsChanged}>payments changed</button>
      <button onClick={props.onClose}>close preview</button>
    </div>
  ),
}));

function currentFY(): string {
  const now = new Date();
  const start = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  return `FY${String(start % 100).padStart(2, "0")}-${String((start + 1) % 100).padStart(2, "0")}`;
}

const FY = currentFY();
const TODAY = new Date().toISOString().slice(0, 10);

function expenseRow(rowNum: number, values: Record<string, string>): TransactionRow {
  return {
    id: `Expenses-${rowNum}`,
    rowNum,
    tab: "Expenses",
    values: {
      date: "2026-03-15",
      description: "",
      category: "other",
      amount_inr: "0",
      business_pct: "100",
      claimable_inr: "",
      paid_via: "",
      vendor: "",
      file_key: "",
      confidence: "high",
      added_at: "",
      payment_status: "",
      total_paid: "",
      ...values,
    },
  };
}

const INTERNET = expenseRow(2, {
  date: "2026-03-15",
  description: "Internet",
  category: "internet",
  amount_inr: "2,000",
  file_key: "FY25-26/Expenses/internet.jpg",
  payment_status: "paid",
});
const TRAVEL = expenseRow(3, {
  date: "2026-02-10",
  description: "Travel",
  category: "travel",
  amount_inr: "1,500.5",
  confidence: "low",
  payment_status: "partial",
});
const GYM = expenseRow(4, {
  date: "2026-02-01",
  description: "Gym",
  category: "custom_cat",
  amount_inr: "abc",
  business_pct: "0",
  file_key: "FY25-26/Expenses/gym.pdf",
});
const EXPENSES = [INTERNET, TRAVEL, GYM];

const INVOICE: TransactionRow = {
  id: "Income-2",
  rowNum: 2,
  tab: "Income",
  values: {
    date: "2026-03-01",
    client: "Acme",
    invoice_number: "INV-1",
    foreign_amount: "1000",
    inr_amount: "83000",
    skydo_prn: "PRN1",
    fira_drive_url: "FY25-26/FIRA/f1.pdf",
    fira_ref: "",
    file_key: "FY25-26/Income/inv1.pdf",
    confidence: "high",
    added_at: "",
    currency: "USD",
  },
};
const INVOICE_NO_FIRA: TransactionRow = {
  id: "Income-3",
  rowNum: 3,
  tab: "Income",
  values: {
    date: "2026-02-01",
    client: "Globex",
    invoice_number: "INV-2",
    inr_amount: "50000",
    file_key: "FY25-26/Income/inv2.pdf",
    fira_drive_url: "",
    confidence: "medium",
  },
};

function response(rows: TransactionRow[]): TransactionsResponse {
  const months: Record<string, TransactionRow[]> = {};
  for (const r of rows) (months[r.values.date!.slice(0, 7)] ??= []).push(r);
  return { rows, months, total: rows.length };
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

function rowOf(text: string): HTMLElement {
  return screen.getByText(text, { selector: "td" }).closest("tr")!;
}

function renderPage() {
  return render(
    <FYProvider>
      <Transactions />
    </FYProvider>,
  );
}

async function renderLoaded() {
  renderPage();
  await screen.findByText("Internet", { selector: "td" });
}

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  localStorage.setItem("role", "owner");
  vi.mocked(getTransactions).mockImplementation(async (tab) =>
    response(tab === "Income" ? [INVOICE, INVOICE_NO_FIRA] : EXPENSES),
  );
});

describe("Transactions: listing, tabs and filters", () => {
  it("loads business expenses for the current FY and formats rows", async () => {
    await renderLoaded();

    expect(getTransactions).toHaveBeenCalledWith("Expenses", FY, { business: "true" });
    expect(screen.getByText("Mar 2026")).toBeInTheDocument();
    expect(screen.getByText("Feb 2026")).toBeInTheDocument();
    expect(within(rowOf("Internet")).getByText("₹2,000")).toBeInTheDocument();
    expect(within(rowOf("Internet")).getByText("Paid")).toBeInTheDocument();
    expect(within(rowOf("Travel")).getByText("₹1,500.5")).toBeInTheDocument();
    expect(within(rowOf("Travel")).getByText("Partial")).toBeInTheDocument();
    expect(within(rowOf("Gym")).getByText("abc")).toBeInTheDocument();
    expect(within(rowOf("Gym")).getByText("—")).toBeInTheDocument();
    expect(screen.getByText(`3 transactions in ${FY}`)).toBeInTheDocument();
  });

  it("shows an empty state", async () => {
    vi.mocked(getTransactions).mockResolvedValue(response([]));
    renderPage();

    expect(await screen.findByText(`No transactions for ${FY}`)).toBeInTheDocument();
    expect(screen.getByText(`0 transactions in ${FY}`)).toBeInTheDocument();
  });

  it("shows a load failure instead of an empty list", async () => {
    vi.mocked(getTransactions).mockRejectedValue(new Error("Network Error"));
    renderPage();

    expect(
      await screen.findByText("Couldn't load transactions. Please try again."),
    ).toBeInTheDocument();
    expect(screen.queryByText(`No transactions for ${FY}`)).not.toBeInTheDocument();
  });

  it("Income tab loads without a business filter and hides the sub-toggle", async () => {
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(screen.getByRole("button", { name: "Income" }));

    expect(await screen.findByText("Acme")).toBeInTheDocument();
    expect(getTransactions).toHaveBeenLastCalledWith("Income", FY, {});
    expect(screen.queryByRole("button", { name: "Business" })).not.toBeInTheDocument();
    expect(within(rowOf("Acme")).getByText("₹83,000")).toBeInTheDocument();
    expect(screen.getByText(`2 transactions in ${FY}`)).toBeInTheDocument();
  });

  it("business filter toggles between business, non-business and all", async () => {
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(screen.getByRole("button", { name: "Non-business" }));
    await waitFor(() =>
      expect(getTransactions).toHaveBeenLastCalledWith("Expenses", FY, { business: "false" }),
    );

    await user.click(screen.getByRole("button", { name: "Non-business" }));
    await waitFor(() => expect(getTransactions).toHaveBeenLastCalledWith("Expenses", FY, {}));

    await user.click(screen.getByRole("button", { name: "Business" }));
    await waitFor(() =>
      expect(getTransactions).toHaveBeenLastCalledWith("Expenses", FY, { business: "true" }),
    );
  });

  it("debounces search and sends the trimmed query once typing stops", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    vi.mocked(getTransactions).mockClear();

    await user.type(screen.getByPlaceholderText("Search transactions..."), " uber ");

    expect(getTransactions).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(getTransactions).toHaveBeenCalledWith("Expenses", FY, {
        business: "true",
        q: "uber",
      }),
    );
    expect(getTransactions).toHaveBeenCalledTimes(1);
  });

  it("treats a whitespace-only search as no query", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    vi.mocked(getTransactions).mockClear();

    await user.type(screen.getByPlaceholderText("Search transactions..."), "   ");

    await waitFor(() => expect(getTransactions).toHaveBeenCalledTimes(1));
    expect(getTransactions).toHaveBeenCalledWith("Expenses", FY, { business: "true" });
  });
});

describe("Transactions: owner vs CA visibility", () => {
  it("owner sees attach, move, edit and delete on expenses", async () => {
    await renderLoaded();
    const row = rowOf("Internet");

    expect(within(row).getByLabelText("View file")).toBeInTheDocument();
    expect(within(row).getByLabelText("Attach document")).toBeInTheDocument();
    expect(within(row).getByLabelText("Move to Non-business")).toBeInTheDocument();
    expect(within(row).getByLabelText("Edit")).toBeInTheDocument();
    expect(within(row).getByLabelText("Delete")).toBeInTheDocument();
    expect(within(rowOf("Travel")).queryByLabelText("View file")).not.toBeInTheDocument();
    expect(within(rowOf("Gym")).getByLabelText("Move to Business")).toBeInTheDocument();
  });

  it("CA (role in localStorage) gets read-only expense rows", async () => {
    localStorage.setItem("role", "ca");
    await renderLoaded();
    const row = rowOf("Internet");

    expect(within(row).getByLabelText("View file")).toBeInTheDocument();
    expect(within(row).queryByLabelText("Attach document")).not.toBeInTheDocument();
    expect(within(row).queryByLabelText("Move to Non-business")).not.toBeInTheDocument();
    expect(within(rowOf("Gym")).queryByLabelText("Move to Business")).not.toBeInTheDocument();
    expect(within(row).queryByLabelText("Edit")).not.toBeInTheDocument();
    expect(within(row).queryByLabelText("Delete")).not.toBeInTheDocument();
  });

  it("CA cannot attach FIRA or add a batch reference", async () => {
    localStorage.setItem("role", "ca");
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(within(rowOf("Internet")).getByRole("checkbox"));
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add Reference" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Income" }));
    await screen.findByText("Acme");
    expect(screen.queryByLabelText("Attach FIRA")).not.toBeInTheDocument();
    expect(screen.queryByText("1 selected")).not.toBeInTheDocument();
  });

  it("no stored role is treated as non-owner", async () => {
    localStorage.removeItem("role");
    await renderLoaded();
    expect(screen.queryByLabelText("Edit")).not.toBeInTheDocument();
  });
});

describe("Transactions: edit, move, delete", () => {
  it("edits a row and saves all values in the row's column order", async () => {
    vi.mocked(updateTransaction).mockResolvedValue(undefined);
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(within(rowOf("Internet")).getByLabelText("Edit"));
    expect(screen.getByText("Edit Transaction")).toBeInTheDocument();

    const descInput = screen.getByDisplayValue("Internet");
    await user.clear(descInput);
    await user.type(descInput, "Broadband");
    const category = screen.getByDisplayValue("internet");
    expect(category).toHaveAttribute("list", "edit-category-list");
    expect(document.querySelector('#edit-category-list option[value="custom_cat"]')).not.toBeNull();
    await user.clear(category);
    await user.type(category, "Telephone");
    await user.tab();
    vi.mocked(getTransactions).mockClear();
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(updateTransaction).toHaveBeenCalledWith(
      "Expenses-2",
      Object.keys(INTERNET.values).map((k) =>
        k === "description" ? "Broadband" : k === "category" ? "telephone" : INTERNET.values[k],
      ),
    );
    expect(screen.queryByText("Edit Transaction")).not.toBeInTheDocument();
    await waitFor(() => expect(getTransactions).toHaveBeenCalled());
  });

  it("edit modal closes on Cancel and on backdrop click without saving", async () => {
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(within(rowOf("Internet")).getByLabelText("Edit"));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Edit Transaction")).not.toBeInTheDocument();

    await user.click(within(rowOf("Internet")).getByLabelText("Edit"));
    await user.click(screen.getByText("Edit Transaction"));
    expect(screen.getByText("Edit Transaction")).toBeInTheDocument();
    await user.click(screen.getByText("Edit Transaction").parentElement!.parentElement!);
    expect(screen.queryByText("Edit Transaction")).not.toBeInTheDocument();
    expect(updateTransaction).not.toHaveBeenCalled();
  });

  it("edits an income row, including the currency column", async () => {
    const user = userEvent.setup();
    vi.mocked(updateTransaction).mockResolvedValue(undefined);
    await renderLoaded();
    await user.click(screen.getByRole("button", { name: "Income" }));
    await screen.findByText("Acme");
    await user.click(within(rowOf("Acme")).getByLabelText("Edit"));

    expect(screen.getByText("fira drive url")).toBeInTheDocument();
    expect(screen.getByText("foreign amount")).toBeInTheDocument();
    const client = screen.getByDisplayValue("Acme");
    await user.clear(client);
    await user.type(client, "Acme Corp");
    const currency = screen.getByDisplayValue("USD");
    await user.clear(currency);
    await user.type(currency, "GBP");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(updateTransaction).toHaveBeenCalledWith("Income-2", [
      "2026-03-01",
      "Acme Corp",
      "INV-1",
      "1000",
      "83000",
      "PRN1",
      "FY25-26/FIRA/f1.pdf",
      "",
      "FY25-26/Income/inv1.pdf",
      "high",
      "",
      "GBP",
    ]);
  });

  it("moves an expense between business and non-business", async () => {
    vi.mocked(moveTransaction).mockResolvedValue({ business_pct: "0", claimable_inr: "0" });
    const user = userEvent.setup();
    await renderLoaded();
    vi.mocked(getTransactions).mockClear();

    await user.click(within(rowOf("Internet")).getByLabelText("Move to Non-business"));
    expect(moveTransaction).toHaveBeenCalledWith("Expenses-2");
    await waitFor(() => expect(getTransactions).toHaveBeenCalledTimes(1));

    await user.click(within(rowOf("Gym")).getByLabelText("Move to Business"));
    expect(moveTransaction).toHaveBeenLastCalledWith("Expenses-4");
  });

  it("asks for confirmation before deleting", async () => {
    vi.mocked(deleteTransaction).mockResolvedValue(undefined);
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(within(rowOf("Travel")).getByLabelText("Delete"));
    expect(screen.getByText("Delete transaction?")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Delete transaction?")).not.toBeInTheDocument();
    expect(deleteTransaction).not.toHaveBeenCalled();

    await user.click(within(rowOf("Travel")).getByLabelText("Delete"));
    await user.click(screen.getByText("Delete transaction?"));
    expect(screen.getByText("Delete transaction?")).toBeInTheDocument();
    await user.click(screen.getByText("Delete transaction?").parentElement!.parentElement!);
    expect(screen.queryByText("Delete transaction?")).not.toBeInTheDocument();

    await user.click(within(rowOf("Travel")).getByLabelText("Delete"));
    const dialog = screen.getByText("Delete transaction?").parentElement!;
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(deleteTransaction).toHaveBeenCalledWith("Expenses-3");
    expect(screen.queryByText("Delete transaction?")).not.toBeInTheDocument();
  });
});

describe("Transactions: adding payments", () => {
  const file = new File(["img"], "pay.png", { type: "image/png" });

  it("expense with a document offers payment vs bill and uploads a payment with amount override", async () => {
    vi.mocked(addExpensePayment).mockResolvedValue({
      paymentRowNum: 1,
      paymentKey: "k",
      status: "partial",
      totalPaid: 1500,
    });
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(within(rowOf("Internet")).getByLabelText("Attach document"));
    expect(screen.getByText("Attach Document")).toBeInTheDocument();
    expect(screen.getByText("What are you attaching?")).toBeInTheDocument();
    expect(screen.getByText("Expense amount: ₹2,000")).toBeInTheDocument();

    await user.type(screen.getByPlaceholderText("e.g. 1388.44"), "1500");
    vi.mocked(getTransactions).mockClear();
    await user.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, file);

    expect(addExpensePayment).toHaveBeenCalledWith(2, file, "1500");
    await waitFor(() => expect(screen.queryByText("Attach Document")).not.toBeInTheDocument());
    expect(getTransactions).toHaveBeenCalled();
  });

  it("uploads a payment without override when the amount is blank", async () => {
    vi.mocked(addExpensePayment).mockResolvedValue({
      paymentRowNum: 1,
      paymentKey: "k",
      status: "paid",
      totalPaid: 1500.5,
    });
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(within(rowOf("Travel")).getByLabelText("Attach document"));
    expect(screen.getByText("Add Payment Proof")).toBeInTheDocument();
    expect(screen.queryByText("What are you attaching?")).not.toBeInTheDocument();
    await user.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, file);

    expect(addExpensePayment).toHaveBeenCalledWith(3, file, undefined);
  });

  it("replaces the bill when 'Replace Bill / Invoice' is chosen", async () => {
    vi.mocked(replaceBill).mockResolvedValue({
      fileKey: "k",
      amount_inr: "2100",
      status: "partial",
      totalPaid: 2000,
    });
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(within(rowOf("Internet")).getByLabelText("Attach document"));
    await user.click(screen.getByRole("radio", { name: /Replace Bill \/ Invoice/ }));
    expect(screen.queryByPlaceholderText("e.g. 1388.44")).not.toBeInTheDocument();
    expect(screen.queryByText("No file? Enter reference manually")).not.toBeInTheDocument();
    await user.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, file);

    expect(replaceBill).toHaveBeenCalledWith(2, file);
    expect(addExpensePayment).not.toHaveBeenCalled();
    await user.click(within(rowOf("Internet")).getByLabelText("Attach document"));
    await user.click(screen.getByRole("radio", { name: /Add Payment Proof/ }));
    expect(screen.getByPlaceholderText("e.g. 1388.44")).toBeInTheDocument();
  });

  it("shows OCR progress, then the upload error, and keeps the modal open", async () => {
    const pending = deferred<Awaited<ReturnType<typeof addExpensePayment>>>();
    vi.mocked(addExpensePayment).mockReturnValueOnce(pending.promise);
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(within(rowOf("Travel")).getByLabelText("Attach document"));
    await user.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, file);

    expect(await screen.findByText("Processing with OCR…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();

    pending.reject(new Error("Could not read amount"));
    expect(await screen.findByText("Could not read amount")).toBeInTheDocument();
    expect(screen.getByText("Add Payment Proof")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Add Payment Proof")).not.toBeInTheDocument();
  });

  it("ignores an empty file selection", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    await user.click(within(rowOf("Travel")).getByLabelText("Attach document"));
    fireEvent.change(document.querySelector<HTMLInputElement>('input[type="file"]')!, {
      target: { files: [] },
    });
    expect(addExpensePayment).not.toHaveBeenCalled();
  });

  it("records a manual payment reference prefilled with the expense amount", async () => {
    vi.mocked(addManualPayment).mockResolvedValue({
      paymentRowNum: 5,
      status: "paid",
      totalPaid: 1500.5,
    });
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(within(rowOf("Travel")).getByLabelText("Attach document"));
    await user.click(screen.getByRole("button", { name: "No file? Enter reference manually" }));

    expect(screen.getByPlaceholderText("e.g. 2776.88")).toHaveValue(1500.5);
    expect(screen.getByText("Expense amount: ₹1,500.5")).toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Save Reference" });
    expect(save).toBeDisabled();

    await user.type(screen.getByPlaceholderText("UPI txn ID or bank ref"), "UTR999");
    const dateInput = document.querySelector<HTMLInputElement>('input[type="date"]')!;
    expect(dateInput).toHaveValue(TODAY);
    fireEvent.change(dateInput, { target: { value: "2026-03-20" } });
    await user.selectOptions(screen.getByRole("combobox"), "bank");
    await user.clear(screen.getByPlaceholderText("e.g. 2776.88"));
    await user.type(screen.getByPlaceholderText("e.g. 2776.88"), "1000");
    await user.click(save);

    expect(addManualPayment).toHaveBeenCalledWith(3, {
      amount: "1000",
      date: "2026-03-20",
      payment_method: "bank",
      reference: "UTR999",
    });
    await waitFor(() => expect(screen.queryByText("Add Payment Proof")).not.toBeInTheDocument());
  });

  it("shows a manual reference error and can switch back to file upload", async () => {
    vi.mocked(addManualPayment).mockRejectedValue(new Error("Reference already used"));
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(within(rowOf("Internet")).getByLabelText("Attach document"));
    await user.click(screen.getByRole("button", { name: "No file? Enter reference manually" }));
    expect(screen.queryByPlaceholderText("e.g. 1388.44")).not.toBeInTheDocument();
    await user.type(screen.getByPlaceholderText("UPI txn ID or bank ref"), "UTR1");
    await user.click(screen.getByRole("button", { name: "Save Reference" }));

    expect(await screen.findByText("Reference already used")).toBeInTheDocument();
    expect(addManualPayment).toHaveBeenCalledWith(2, {
      amount: "2000",
      date: TODAY,
      payment_method: "upi",
      reference: "UTR1",
    });

    await user.click(screen.getByRole("button", { name: "Upload a file instead" }));
    expect(screen.getByPlaceholderText("e.g. 1388.44")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "No file? Enter reference manually" }));
    await user.click(screen.getByRole("radio", { name: /Replace Bill/ }));
    expect(screen.queryByPlaceholderText("UPI txn ID or bank ref")).not.toBeInTheDocument();
  });

  it("closes the attach modal on backdrop click", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    await user.click(within(rowOf("Travel")).getByLabelText("Attach document"));
    await user.click(screen.getByText("Add Payment Proof"));
    expect(screen.getByText("Add Payment Proof")).toBeInTheDocument();
    await user.click(screen.getByText("Add Payment Proof").parentElement!.parentElement!);
    expect(screen.queryByText("Add Payment Proof")).not.toBeInTheDocument();
  });
});

describe("Transactions: FIRA attach", () => {
  it("attaches every selected FIRA file to the income row", async () => {
    vi.mocked(attachFira).mockResolvedValue({ firaFileKey: "k" });
    const f1 = new File(["1"], "fira1.pdf", { type: "application/pdf" });
    const f2 = new File(["2"], "fira2.pdf", { type: "application/pdf" });
    const user = userEvent.setup();
    await renderLoaded();
    await user.click(screen.getByRole("button", { name: "Income" }));
    await screen.findByText("Globex");

    await user.click(within(rowOf("Globex")).getByLabelText("Attach FIRA"));
    expect(screen.getByText("Attach FIRA Certificate")).toBeInTheDocument();
    expect(screen.queryByText("No file? Enter reference manually")).not.toBeInTheDocument();
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input).toHaveAttribute("multiple");
    await user.upload(input, [f1, f2]);

    await waitFor(() => expect(attachFira).toHaveBeenCalledTimes(2));
    expect(attachFira).toHaveBeenNthCalledWith(1, "Income-3", f1);
    expect(attachFira).toHaveBeenNthCalledWith(2, "Income-3", f2);
    expect(screen.queryByText("Attach FIRA Certificate")).not.toBeInTheDocument();
  });

  it("keeps the modal open with the error when a later FIRA file fails", async () => {
    vi.mocked(attachFira)
      .mockResolvedValueOnce({ firaFileKey: "k" })
      .mockRejectedValueOnce(new Error("Second file is not a FIRA"));
    const f1 = new File(["1"], "fira1.pdf", { type: "application/pdf" });
    const f2 = new File(["2"], "fira2.pdf", { type: "application/pdf" });
    const user = userEvent.setup();
    await renderLoaded();
    await user.click(screen.getByRole("button", { name: "Income" }));
    await screen.findByText("Globex");

    await user.click(within(rowOf("Globex")).getByLabelText("Attach FIRA"));
    await user.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, [f1, f2]);

    await waitFor(() => expect(attachFira).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Second file is not a FIRA")).toBeInTheDocument();
    expect(screen.getByText("Attach FIRA Certificate")).toBeInTheDocument();
  });

  it("attaches a single FIRA file and shows errors", async () => {
    vi.mocked(attachFira).mockRejectedValue(new Error("Not a FIRA"));
    const f1 = new File(["1"], "fira1.pdf", { type: "application/pdf" });
    const user = userEvent.setup();
    await renderLoaded();
    await user.click(screen.getByRole("button", { name: "Income" }));
    await screen.findByText("Acme");

    await user.click(within(rowOf("Acme")).getByLabelText("Attach FIRA"));
    await user.upload(document.querySelector<HTMLInputElement>('input[type="file"]')!, f1);

    expect(attachFira).toHaveBeenCalledWith("Income-2", f1);
    expect(await screen.findByText("Not a FIRA")).toBeInTheDocument();
  });
});

describe("Transactions: file preview", () => {
  function previewProps() {
    return JSON.parse(screen.getByTestId("file-preview").querySelector("pre")!.textContent!);
  }

  it("opens an expense preview with payment context and refetches on payment changes", async () => {
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(within(rowOf("Internet")).getByLabelText("View file"));
    expect(previewProps()).toEqual({
      fileKey: "FY25-26/Expenses/internet.jpg",
      tabLabels: null,
      firaFileKey: null,
      expenseRowNum: 2,
      invoiceAmount: 2000,
    });

    vi.mocked(getTransactions).mockClear();
    await user.click(screen.getByRole("button", { name: "payments changed" }));
    await waitFor(() => expect(getTransactions).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole("button", { name: "close preview" }));
    expect(screen.queryByTestId("file-preview")).not.toBeInTheDocument();

    await user.click(within(rowOf("Gym")).getByLabelText("View file"));
    expect(previewProps()).toMatchObject({ expenseRowNum: 4, invoiceAmount: 0 });
  });

  it("opens an income preview with the FIRA tab when a FIRA is linked", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    await user.click(screen.getByRole("button", { name: "Income" }));
    await screen.findByText("Acme");

    await user.click(within(rowOf("Acme")).getByLabelText("View file"));
    expect(previewProps()).toEqual({
      fileKey: "FY25-26/Income/inv1.pdf",
      tabLabels: ["Skydo Invoice", "FIRA"],
      firaFileKey: "FY25-26/FIRA/f1.pdf",
      expenseRowNum: null,
      invoiceAmount: null,
    });
    await user.click(screen.getByRole("button", { name: "close preview" }));

    await user.click(within(rowOf("Globex")).getByLabelText("View file"));
    expect(previewProps()).toMatchObject({ tabLabels: null, firaFileKey: null });
  });
});

describe("Transactions: selection, batch reference and download", () => {
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  let downloaded: string[];

  beforeEach(() => {
    downloaded = [];
    URL.createObjectURL = vi.fn().mockReturnValue("blob:x");
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloaded.push(this.download);
    });
    localStorage.setItem("token", "tok");
  });

  afterEach(() => {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    vi.unstubAllGlobals();
  });

  it("select-all toggles every row and Clear empties the selection", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    const [headerBox] = screen.getAllByRole("checkbox");

    await user.click(headerBox!);
    expect(screen.getByText("3 selected")).toBeInTheDocument();
    await user.click(headerBox!);
    expect(screen.queryByText(/selected$/)).not.toBeInTheDocument();

    await user.click(within(rowOf("Travel")).getByRole("checkbox"));
    await user.click(within(rowOf("Gym")).getByRole("checkbox"));
    await user.click(within(rowOf("Gym")).getByRole("checkbox"));
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByText("1 selected")).not.toBeInTheDocument();
  });

  it("downloads a single file directly with the auth token", async () => {
    const blob = new Blob(["img"]);
    const fetchMock = vi.fn().mockResolvedValue({ blob: () => Promise.resolve(blob) });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(within(rowOf("Internet")).getByRole("checkbox"));
    await user.click(within(rowOf("Travel")).getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "Download" }));

    await waitFor(() => expect(downloaded).toEqual(["internet.jpg"]));
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/files/${encodeURIComponent("FY25-26/Expenses/internet.jpg")}`,
      { headers: { Authorization: "Bearer tok" } },
    );
    expect(URL.createObjectURL).toHaveBeenCalledWith(blob);
    expect(downloadFiles).not.toHaveBeenCalled();
  });

  it("zips multiple files via the API", async () => {
    const blob = new Blob(["zip"]);
    const pending = deferred<Blob>();
    vi.mocked(downloadFiles).mockReturnValueOnce(pending.promise);
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(screen.getAllByRole("checkbox")[0]!);
    await user.click(screen.getByRole("button", { name: "Download" }));

    expect(screen.getByRole("button", { name: "Downloading…" })).toBeDisabled();
    expect(downloadFiles).toHaveBeenCalledWith([
      "FY25-26/Expenses/internet.jpg",
      "FY25-26/Expenses/gym.pdf",
    ]);
    pending.resolve(blob);
    await waitFor(() => expect(downloaded).toEqual(["documents.zip"]));
    expect(screen.getByRole("button", { name: "Download" })).toBeEnabled();
  });

  it("does nothing when no selected row has a file, and recovers from download errors", async () => {
    vi.mocked(downloadFiles).mockRejectedValueOnce(new Error("zip failed"));
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(within(rowOf("Travel")).getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "Download" }));
    expect(downloadFiles).not.toHaveBeenCalled();

    await user.click(within(rowOf("Internet")).getByRole("checkbox"));
    await user.click(within(rowOf("Gym")).getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "Download" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Download" })).toBeEnabled());
    expect(downloaded).toEqual([]);
  });

  it("applies one reference to all selected expenses using each row's amount", async () => {
    const pending = deferred<Awaited<ReturnType<typeof addManualPayment>>>();
    vi.mocked(addManualPayment)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ paymentRowNum: 2, status: "paid", totalPaid: 1 });
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(within(rowOf("Internet")).getByRole("checkbox"));
    await user.click(within(rowOf("Travel")).getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "Add Reference" }));

    expect(screen.getByText("Add Reference to 2 expenses")).toBeInTheDocument();
    const apply = screen.getByRole("button", { name: "Apply to All" });
    expect(apply).toBeDisabled();

    await user.type(screen.getByPlaceholderText("UPI txn ID or bank ref"), "NEFT42");
    fireEvent.change(document.querySelector<HTMLInputElement>('input[type="date"]')!, {
      target: { value: "2026-03-31" },
    });
    await user.selectOptions(screen.getByRole("combobox"), "card");
    await user.click(apply);

    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    pending.resolve({ paymentRowNum: 1, status: "paid", totalPaid: 1 });

    await waitFor(() =>
      expect(screen.queryByText("Add Reference to 2 expenses")).not.toBeInTheDocument(),
    );
    const data = { date: "2026-03-31", payment_method: "card", reference: "NEFT42" };
    expect(addManualPayment).toHaveBeenNthCalledWith(1, 2, { ...data, amount: "2000" });
    expect(addManualPayment).toHaveBeenNthCalledWith(2, 3, { ...data, amount: "1500.5" });
    expect(screen.queryByText(/selected$/)).not.toBeInTheDocument();
  });

  it("keeps the batch reference modal open with the error on failure", async () => {
    vi.mocked(addManualPayment).mockRejectedValueOnce(new Error("Row 2 locked"));
    const user = userEvent.setup();
    await renderLoaded();

    await user.click(within(rowOf("Gym")).getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "Add Reference" }));
    expect(screen.getByText("Add Reference to 1 expense")).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText("UPI txn ID or bank ref"), "R1");
    await user.click(screen.getByRole("button", { name: "Apply to All" }));

    expect(await screen.findByText("Row 2 locked")).toBeInTheDocument();
    expect(addManualPayment).toHaveBeenCalledWith(4, {
      amount: "abc",
      date: TODAY,
      payment_method: "upi",
      reference: "R1",
    });
    expect(screen.getByText("1 selected")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("Add Reference to 1 expense")).not.toBeInTheDocument();
  });

  it("closes the batch reference modal on backdrop click", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    await user.click(within(rowOf("Gym")).getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "Add Reference" }));
    await user.click(screen.getByText("Add Reference to 1 expense"));
    expect(screen.getByText("Add Reference to 1 expense")).toBeInTheDocument();
    await user.click(screen.getByText("Add Reference to 1 expense").parentElement!.parentElement!);
    expect(screen.queryByText("Add Reference to 1 expense")).not.toBeInTheDocument();
  });

  it("clears the selection when switching tabs", async () => {
    const user = userEvent.setup();
    await renderLoaded();
    await user.click(within(rowOf("Gym")).getByRole("checkbox"));
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Non-business" }));
    await waitFor(() => expect(screen.queryByText("1 selected")).not.toBeInTheDocument());
  });
});
