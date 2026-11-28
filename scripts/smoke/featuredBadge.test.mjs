// featuredBadge(): the words on the row resolveVerdict() features.
// A one-party ballot is endorse-or-reject, not a race: when "ไม่รับรอง" leads,
// a "ผู้ชนะ" trophy on that row read as if rejection had beaten someone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveVerdict, featuredBadge } from "../../src/utils/electionVerdict.js";

const party = (id, number, score) => ({ id, number, score, name: number > 0 ? `พรรค${id}` : "" });

test("multi-party winner keeps ผู้ชนะ with a trophy", () => {
  const v = resolveVerdict([party(1, 1, 5), party(2, 2, 3), party(3, 0, 1)], { revealed: true });
  assert.equal(v.outcome, "winner");
  assert.deepEqual(featuredBadge(v), { th: "ผู้ชนะ", en: "WINNER", trophy: true });
});

test("single party, ไม่รับรอง leads: no trophy, no ผู้ชนะ", () => {
  const v = resolveVerdict([party(1, 1, 2), party(6, -1, 3), party(2, 0, 1)], { revealed: true });
  assert.equal(v.outcome, "disapproved");
  const b = featuredBadge(v);
  assert.equal(b.trophy, false);
  assert.notEqual(b.th, "ผู้ชนะ");
});

test("single party, approved: same neutral badge", () => {
  const v = resolveVerdict([party(1, 1, 4), party(6, -1, 1), party(2, 0, 0)], { revealed: true });
  assert.equal(v.outcome, "approved");
  assert.equal(featuredBadge(v).trophy, false);
});
