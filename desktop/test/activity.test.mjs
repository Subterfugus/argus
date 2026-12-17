import { test } from "node:test";
import assert from "node:assert/strict";
import { groupHistory, matchesHistory, mergeHistory } from "../src/dashboard/activityHistory.ts";
const at = new Date(2026, 11, 16, 12).getTime();
const notice = { id: "a", at, tool: "notice", status: "done", risk: "safe", label: "Reminder", detail: "Shown on PC" };
test("activity groups matching notices by local day and device while keeping delivery details", () => {
  const older = { ...notice, id: "b", at: at - 2000, detail: "Sent to phone" };
  const days = [...groupHistory([notice, { ...notice, id: "c", tool: "write_file" }, older,
    { ...notice, id: "d", device: "phone" }, { ...notice, id: "e", undoable: true },
    { ...notice, id: "f", conversationId: "chat" }, { ...notice, id: "g", at: at - 86400000 }]).values()];
  assert.deepEqual(days.map(rows => rows.length), [5, 1]);
  assert.deepEqual(days[0][0].entries, [notice, older]);
});
test("history searches the original detail and device and preserves the previous risk filters", () => {
  assert.ok(matchesHistory(notice, "Notifications", "shown"));
  assert.ok(matchesHistory({ ...notice, device: "phone" }, "Phone", "pixel", "Pixel 9"));
  assert.ok(matchesHistory({ ...notice, risk: "risky" }, "Changes", ""));
  assert.ok(!matchesHistory(notice, "Problems", ""));
  assert.ok(matchesHistory({ ...notice, status: "error" }, "Problems", ""));
});
test("a delayed page retains live actions and an undo updates without reordering", () => {
  const newer = { ...notice, at: at + 1, id: "b" };
  const undo = { ...notice, status: "undone" };
  assert.deepEqual(mergeHistory([notice], [newer, undo]), [newer, undo]);
});
