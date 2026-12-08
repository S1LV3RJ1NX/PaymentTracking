import { describe, it, expect, vi, beforeEach } from "vitest";
import { api } from "../client";
import { getDashboardSummary, getMonthlyBreakdown } from "../dashboard";

vi.mock("../client", () => ({
  api: { get: vi.fn() },
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("dashboard api", () => {
  it("getDashboardSummary GETs the summary for the FY and unwraps data", async () => {
    const summary = {
      fy: "FY25-26",
      income: { ytd_inr: 100, by_client: { Acme: 100 } },
      expenses: { ytd_claimable: 40, by_category: { Software: 40 } },
      non_business_expenses: 5,
      non_business_by_category: { Food: 5 },
      review_count: 2,
    };
    vi.mocked(api.get).mockResolvedValue({ data: { success: true, data: summary } });

    const result = await getDashboardSummary("FY25-26");

    expect(api.get).toHaveBeenCalledWith("/dashboard/summary?fy=FY25-26");
    expect(result).toEqual(summary);
  });

  it("getMonthlyBreakdown GETs the monthly series for the FY", async () => {
    const monthly = {
      fy: "FY24-25",
      months: [
        { month: "Apr", income: 1, expenses: 2, businessExpenses: 1, nonBusinessExpenses: 1 },
      ],
    };
    vi.mocked(api.get).mockResolvedValue({ data: { success: true, data: monthly } });

    const result = await getMonthlyBreakdown("FY24-25");

    expect(api.get).toHaveBeenCalledWith("/dashboard/monthly?fy=FY24-25");
    expect(result).toEqual(monthly);
  });

  it("propagates request failures", async () => {
    vi.mocked(api.get).mockRejectedValue(new Error("network"));

    await expect(getDashboardSummary("FY25-26")).rejects.toThrow("network");
    await expect(getMonthlyBreakdown("FY25-26")).rejects.toThrow("network");
  });
});
