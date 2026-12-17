import { describe, expect, it, vi } from "vitest";

import { HOLD_TO_CONFIRM_MS, HoldController, holdLabel } from "./hold";

describe("HoldController", () => {
  it("does not confirm before 1500ms and rolls back on early release", () => {
    let now = 0;
    const onConfirm = vi.fn();
    const controller = new HoldController({
      now: () => now,
      onConfirm,
    });

    controller.start();
    now += HOLD_TO_CONFIRM_MS - 1;
    expect(controller.tick()).toBeCloseTo(0.9993, 3);
    expect(onConfirm).not.toHaveBeenCalled();

    expect(controller.release()).toBe("idle");
    expect(controller.getProgress()).toBe(0);
    expect(controller.getPhase()).toBe("idle");
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("fires once after a continuous 1500ms hold and vibrates", () => {
    let now = 0;
    const onConfirm = vi.fn();
    const onVibrate = vi.fn();
    const controller = new HoldController({
      now: () => now,
      onConfirm,
      onVibrate,
    });

    controller.start();
    now += HOLD_TO_CONFIRM_MS;
    expect(controller.tick()).toBe(1);
    expect(controller.tick()).toBe(1);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onVibrate).toHaveBeenCalledWith(25);
    expect(controller.getPhase()).toBe("complete");
  });

  it("labels the three hold states", () => {
    expect(holdLabel("idle", 0)).toBe("Hold to delete");
    expect(holdLabel("holding", 0.4)).toBe("Keep holding...");
    expect(holdLabel("complete", 1)).toBe("Deleted");
  });
});
