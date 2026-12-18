import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ConfirmAction } from "./ConfirmAction";

it.each(["disabled", "pending"] as const)("blocks an open confirmation when %s changes", (blocked) => {
  const onConfirm = vi.fn();
  const props = { label: "Refresh now", question: "Sync orders now?", onConfirm };
  const { rerender } = render(<ConfirmAction {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Refresh now" }));

  // A query refresh or another action can make this operation unavailable while its prompt is open.
  rerender(<ConfirmAction {...props} {...{ [blocked]: true }} disabledReason="The connection is paused" />);
  const confirm = screen.getByRole("button", { name: "Confirm" });
  expect(confirm).toBeDisabled();
  fireEvent.click(confirm);
  expect(onConfirm).not.toHaveBeenCalled();

  // Cancelling is still available, even while starting the operation is blocked.
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("button", { name: "Refresh now" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: "Confirm" })).not.toBeInTheDocument();

  rerender(<ConfirmAction {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Refresh now" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  expect(onConfirm).toHaveBeenCalledTimes(1);
});
