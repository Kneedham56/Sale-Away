import { test } from "node:test";
import assert from "node:assert/strict";
import { laneFor } from "../src/lib/queue";
import { legacyReviseXml } from "../src/lib/ebay/revise";

test("cheap clean items go to quick send, the rest to review", () => {
  const base = { price: 12, decision: "KEEP", flags: [] as string[] };
  assert.equal(laneFor(base, 20), "quick");
  assert.equal(laneFor({ ...base, price: 45 }, 20), "review");
  assert.equal(laneFor({ ...base, price: null }, 20), "review");
  assert.equal(laneFor({ ...base, decision: "DONATE" }, 20), "review");
  assert.equal(laneFor({ ...base, flags: ["eBay requires these specifics: Size."] }, 20), "review");
  assert.equal(laneFor({ ...base, flags: ["Title trimmed to 80 characters."] }, 20), "quick");
});

test("relist sends only the item number plus any new price and package", () => {
  const { item } = legacyReviseXml("123456789012", { price: 169.99 });
  assert.equal(item, "<Item><ItemID>123456789012</ItemID><StartPrice>169.99</StartPrice></Item>");
});
