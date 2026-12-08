import { describe, it, expect } from "vitest";
import { computeTax } from "../../shared/tax";

describe("computeTax", () => {
  it("returns zero tax for zero gross", () => {
    const t = computeTax(0);
    expect(t.totalTax).toBe(0);
    expect(t.is44ADA).toBe(false);
    expect(t.effectiveRate).toBe(0);
  });

  it("applies the full Sec 87A rebate when taxable income is within ₹12L", () => {
    // ₹20L gross -> ₹10L deemed profit under 44ADA -> ₹40,000 tax + 4% cess, fully rebated
    const t = computeTax(2000000);
    expect(t.is44ADA).toBe(true);
    expect(t.taxableIncome).toBe(1000000);
    expect(t.basicTax).toBe(40000);
    expect(t.cess).toBe(1600);
    expect(t.rebate87A).toBe(41600);
    expect(t.totalTax).toBe(0);
  });

  it("taxes 50% deemed profit under 44ADA up to ₹75L gross", () => {
    // ₹50L gross -> ₹25L taxable
    const t = computeTax(5000000);
    expect(t.is44ADA).toBe(true);
    expect(t.taxableIncome).toBe(2500000);
    expect(t.basicTax).toBe(330000);
    expect(t.surchargeRate).toBe(0);
    expect(t.cess).toBe(13200);
    expect(t.rebate87A).toBe(0);
    expect(t.totalTax).toBe(343200);
    expect(t.effectiveRate).toBeCloseTo(6.864, 3);
  });

  it("taxes the full gross with surcharge above the ₹75L 44ADA limit", () => {
    // ₹1Cr gross -> 44ADA not applicable, 10% surcharge band
    const t = computeTax(10000000);
    expect(t.is44ADA).toBe(false);
    expect(t.taxableIncome).toBe(10000000);
    expect(t.basicTax).toBe(2580000);
    expect(t.surchargeRate).toBe(10);
    expect(t.surcharge).toBe(258000);
    expect(t.cess).toBe(113520);
    expect(t.totalTax).toBe(2951520);
  });
});
