import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { centerExcerpt, renderPage, visibleDirectReplacement, RENDER_VERSION } from "./render.ts";

describe("v1.9 code-point visible renderer", () => {
  it("returned range and ellipsis-checked body match exactly at the right tail", () => {
    const text = "a".repeat(500) + "\n+legacyToken = preserve_end!";
    const r = centerExcerpt(text, ["legacyToken"], 400);
    assert.ok(Array.from(r.excerpt).length <= 400);
    const body = r.excerpt.replace(/^…/, "").replace(/…$/, "");
    const [lo, hi] = r.range_cp;
    assert.equal(body, Array.from(text).slice(lo, hi).join(""));
    assert.equal(hi - lo, Array.from(body).length);
    assert.equal(r.clipped_right, false);
    assert.equal(r.excerpt.endsWith("!"), true);
    assert.equal(r.excerpt.endsWith("…"), false);
  });
  it("marks and shortens clipped windows on both ends without losing range alignment", () => {
    const text = "x".repeat(200) + " query " + "y".repeat(1000) + " END!";
    const r = centerExcerpt(text, ["query"], 160);
    const body = r.excerpt.replace(/^…/, "").replace(/…$/, "");
    const [lo, hi] = r.range_cp;
    assert.equal(body, Array.from(text).slice(lo, hi).join(""));
    assert.ok(Array.from(r.excerpt).length <= 160);
    assert.equal(r.clipped_left, true);
    assert.equal(r.clipped_right, true);
    assert.equal(r.excerpt.startsWith("…") && r.excerpt.endsWith("…"), true);
  });
  it("page renderer keeps every formatted item <= itemCp and total <= totalCp", () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({
      segment_id: `s${i}`, event_id: `e${i}`, source: "session", actor: "user", occurred_at: "2026-12-01T00:00:00Z",
      text: `query ${i} ` + "z".repeat(900),
    }));
    const page = renderPage(rows, "query", { topK: 5, itemCp: 400, totalCp: 2000 });
    assert.equal(page.hits.length, 5);
    assert.ok(page.shownChars <= 2000);
    for (const h of page.hits) assert.ok(Array.from(h.formatted).length <= 400, `${Array.from(h.formatted).length}`);
    assert.ok(page.hits.every((h) => h.render_version === RENDER_VERSION));
  });
  it("future-R regression: only complete visible direct replacement segments qualify", () => {
    const base = "file: src/a.rs\n@@ -1 +1 @@\n-legacyToken = enabled_for_batch_processing\n+legacyToken = disabled_for_batch_processing";
    const good = visibleDirectReplacement(base, "legacyToken batch");
    assert.equal(good.path, "src/a.rs");
    assert.deepEqual(good.oldLines, ["legacyToken = enabled_for_batch_processing"]);
    assert.deepEqual(good.newLines, ["legacyToken = disabled_for_batch_processing"]);
    assert.equal(good.contiguous, true);
    const separated = visibleDirectReplacement("file: src/a.rs\n@@ -1,3 +1,3 @@\n-legacyToken = enabled_for_batch_processing\n context alpha\n context beta\n+legacyToken = disabled_for_batch_processing", "legacyToken batch");
    assert.equal(separated.contiguous, false);
    const hidden = "commit b2b2b2b legacyToken " + "x".repeat(480) + "\n" + base;
    const preamble = hidden.slice(0, 120);
    const clipped = visibleDirectReplacement(`…${preamble}…`, "legacyToken batch");
    assert.equal(clipped.path, null);
    assert.deepEqual(clipped.oldLines, []);
  });
});
