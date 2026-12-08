import { describe, it, expect, vi, beforeEach } from "vitest";
import { api } from "../client";
import { getTaxEstimate, saveTaxEstimate } from "../tax";

vi.mock("../client", () => ({
  api: { get: vi.fn(), put: vi.fn() },
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("tax api", () => {
  it("getTaxEstimate returns the saved annual estimate", async () => {
    vi.mocked(api.get).mockResolvedValue({
      data: { success: true, data: { estimated_annual: 2500000 } },
    });

    await expect(getTaxEstimate("FY25-26")).resolves.toBe(2500000);
    expect(api.get).toHaveBeenCalledWith("/tax/estimate?fy=FY25-26");
  });

  it("getTaxEstimate returns null when nothing is saved", async () => {
    vi.mocked(api.get).mockResolvedValue({
      data: { success: true, data: { estimated_annual: null } },
    });

    await expect(getTaxEstimate("FY24-25")).resolves.toBeNull();
  });

  it("saveTaxEstimate PUTs fy and amount", async () => {
    vi.mocked(api.put).mockResolvedValue({ data: { success: true } });

    await expect(saveTaxEstimate("FY25-26", 3000000)).resolves.toBeUndefined();

    expect(api.put).toHaveBeenCalledWith("/tax/estimate", {
      fy: "FY25-26",
      estimated_annual: 3000000,
    });
  });

  it("saveTaxEstimate propagates failures", async () => {
    vi.mocked(api.put).mockRejectedValue(new Error("403"));

    await expect(saveTaxEstimate("FY25-26", 1)).rejects.toThrow("403");
  });
});
