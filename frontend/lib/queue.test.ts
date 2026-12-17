import { describe, expect, it } from "vitest";

import {
  clampSwipeOffset,
  computeDropIndex,
  insertQueueItem,
  moveQueueItemToIndex,
  shouldRemoveOnSwipe,
} from "./queue";

describe("queue ordering", () => {
  it("moves an item to an absolute index", () => {
    expect(moveQueueItemToIndex(["a", "b", "c", "d"], 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveQueueItemToIndex(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveQueueItemToIndex(["a", "b"], 1, 1)).toEqual(["a", "b"]);
  });

  it("inserts an undo row at its original position", () => {
    expect(insertQueueItem(["a", "c"], "b", 1)).toEqual(["a", "b", "c"]);
    expect(insertQueueItem(["a"], "b", 9)).toEqual(["a", "b"]);
  });

  it("computes the drop index from row centers", () => {
    expect(computeDropIndex([100, 180, 260], 90)).toBe(0);
    expect(computeDropIndex([100, 180, 260], 150)).toBe(1);
    expect(computeDropIndex([100, 180, 260], 300)).toBe(2);
  });

  it("removes only after a left swipe past 30% width", () => {
    expect(shouldRemoveOnSwipe(-100, 300)).toBe(true);
    expect(shouldRemoveOnSwipe(-89, 300)).toBe(false);
    expect(clampSwipeOffset(20, 300)).toBe(0);
    expect(clampSwipeOffset(-500, 300)).toBe(-345);
  });
});
