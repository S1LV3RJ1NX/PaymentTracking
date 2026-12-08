import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { HelpModal } from "../HelpModal";

beforeEach(() => {
  localStorage.clear();
});

describe("HelpModal", () => {
  it("shows all sections including Upload for the owner", () => {
    localStorage.setItem("role", "owner");
    render(<HelpModal onClose={vi.fn()} />);

    expect(screen.getByText("How to use this app")).toBeInTheDocument();
    const headings = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    expect(headings).toEqual(["Upload", "Dashboard", "Transactions", "Tax"]);
    expect(screen.getByText(/Claude AI extracts structured data/)).toBeInTheDocument();
  });

  it("hides the owner-only Upload section for the CA role", () => {
    localStorage.setItem("role", "ca");
    render(<HelpModal onClose={vi.fn()} />);

    const headings = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    expect(headings).toEqual(["Dashboard", "Transactions", "Tax"]);
    expect(screen.queryByText(/Claude AI extracts structured data/)).not.toBeInTheDocument();
    expect(screen.getByText(/Section 44ADA presumptive taxation/)).toBeInTheDocument();
  });

  it("hides the Upload section when no role is stored", () => {
    render(<HelpModal onClose={vi.fn()} />);

    expect(screen.queryByRole("heading", { name: "Upload" })).not.toBeInTheDocument();
  });

  it("closes via the X button, the Got it button and the backdrop", () => {
    const onClose = vi.fn();
    const { container } = render(<HelpModal onClose={onClose} />);

    fireEvent.click(screen.getByRole("button", { name: "Close help" }));
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    fireEvent.click(container.firstElementChild!);

    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("does not close when clicking inside the dialog", () => {
    const onClose = vi.fn();
    render(<HelpModal onClose={onClose} />);

    fireEvent.click(screen.getByText("How to use this app"));
    fireEvent.click(screen.getByRole("heading", { name: "Tax" }));

    expect(onClose).not.toHaveBeenCalled();
  });
});
