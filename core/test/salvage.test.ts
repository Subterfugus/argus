import { test } from "node:test";
import assert from "node:assert/strict";
import { salvageToolCalls, visibleLength } from "../src/providers/local.ts";

test("leaked Qwen tool calls are recovered and removed from the reply", () => {
  const text = "Here's the map:\n\n<tool_call>\n<function=nearby_places>\n<parameter=category>\ncoffee\n</parameter>\n<parameter=limit>\n5\n</parameter>\n</function>\n</tool_call>";
  const r = salvageToolCalls(text, new Set(["nearby_places"]));
  assert.equal(r.text, "Here's the map:");
  assert.deepEqual(r.calls.map((c) => [c.name, c.arguments]), [["nearby_places", { category: "coffee", limit: 5 }]]);
  // Hermes JSON form, and unknown tools are left alone.
  assert.equal(salvageToolCalls('<tool_call>{"name":"get_weather","arguments":{"city":"Leeds"}}</tool_call>', new Set(["get_weather"])).calls[0]!.name, "get_weather");
  const unknown = salvageToolCalls("<tool_call><function=rm_rf></function></tool_call>", new Set(["x"]));
  assert.equal(unknown.calls.length, 0);
  assert.match(unknown.text, /rm_rf/);
});

test("streaming holds back a possible tool call tag", () => {
  assert.equal(visibleLength("Hello <tool"), 6);
  assert.equal(visibleLength("Hello <tool_call>\n<function"), 6);
  assert.equal(visibleLength("a < b"), 5);
  assert.equal(visibleLength("plain"), 5);
});
