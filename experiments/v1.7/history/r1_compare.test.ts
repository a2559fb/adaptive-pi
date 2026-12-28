import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import type { SourceManifest } from "./manifest.ts";
import {
  R1_RANKER_VERSIONS,
  parseAndValidateR1Plan,
  runR1Comparison,
  type R1PlanRow,
} from "./r1_compare.ts";
import { createSyntheticSessionFixture, msgEntry, sessionHeader } from "./fixtures/synthetic.ts";

const tempDirs: string[] = [];
function makeTmp(label: string): string {
  const d = mkdtempSync(join(tmpdir(), `r1cmp-${label}-`));
  tempDirs.push(d);
  return d;
}

function makeObsDb(dir: string, contents: Array<{ id: string; content: string; ts: number }>): string {
  const p = join(dir, "obs.sqlite");
  const db = new DatabaseSync(p);
  db.exec(`CREATE TABLE memory_records(
    id TEXT PRIMARY KEY, kind TEXT, content TEXT, status TEXT,
    created_at INTEGER, valid_until INTEGER, session_id TEXT, allowed_providers TEXT
  )`);
  const ins = db.prepare("INSERT INTO memory_records VALUES (?, 'observation', ?, 'active', ?, NULL, NULL, NULL)");
  for (const c of contents) ins.run(c.id, c.content, c.ts);
  db.close();
  return p;
}

function makeGitRepo(dir: string, readme: string): { gitDir: string; head: string } {
  const repo = join(dir, "repo");
  execFileSync("git", ["init", repo], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "config", "user.email", "syn@example.invalid"], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "config", "user.name", "Synthetic"], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "config", "commit.gpgsign", "false"], { stdio: "ignore" });
  writeFileSync(join(repo, "README.md"), readme, "utf8");
  execFileSync("git", ["-C", repo, "add", "README.md"], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "commit", "--no-gpg-sign", "-m", "initial"], {
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: "2026-12-01T00:30:00Z",
      GIT_COMMITTER_DATE: "2026-12-01T00:30:00Z",
    },
  });
  const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  return { gitDir: repo, head };
}

function makeR1Rows(blockId: string, queryRef: string, factId = "D01", category = "decision"): R1PlanRow[] {
  return (["U", "B", "C"] as const).map((arm, idx) => ({
    stage: "R1",
    block_id: blockId,
    run_id: `${blockId}-${arm}`,
    order_in_block: idx + 1,
    arm,
    resolved_arm: arm,
    gate: "clear",
    status: "planned",
    fact_id: factId,
    category,
    query_type: "Q3",
    query_ref: queryRef,
    project_alias: "SYN",
    snapshot_ref: "snap-r1",
    as_of_utc: "2026-12-02T00:00:00Z",
    ranker_version: R1_RANKER_VERSIONS[arm],
    top_k: 5,
    item_cp: 400,
    total_cp: 2000,
  }));
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("R1 3-arm comparator synthetic tests (R1-S01..R1-S06, model_requests=0)", () => {
  it("R1-S01: strict plan parser accepts valid R1 CSV and rejects unbound W, blank snapshot, unknown ranker, duplicate run_id", () => {
    const header = "stage,block_id,run_id,order_in_block,arm,resolved_arm,gate,status,fact_id,category,query_type,query_ref,project_alias,snapshot_ref,as_of_utc,ranker_version,top_k,item_cp,total_cp";
    const good = [
      header,
      "R1,R1-01,R1-01-U,1,U,U,clear,planned,D01,decision,Q3,D01-Q3,PA,snap-1,2026-12-02T00:00:00Z,v1.7-r1-U-unified-bm25,5,400,2000",
      "R1,R1-01,R1-01-B,2,B,B,clear,planned,D01,decision,Q3,D01-Q3,PA,snap-1,2026-12-02T00:00:00Z,v1.7-r1-B-source-rank-merge,5,400,2000",
      "R1,R1-01,R1-01-C,3,C,C,clear,planned,D01,decision,Q3,D01-Q3,PA,snap-1,2026-12-02T00:00:00Z,v1.7-r1-C-gj-reserve-unified-fill,5,400,2000",
    ].join("\n");
    const ok = parseAndValidateR1Plan(`\uFEFF${good}`, { knownQueries: { "D01-Q3": "q" }, requireRankerVersion: true });
    assert.equal(ok.valid, true);
    assert.equal(ok.rows.length, 3);

    const badR2 = [
      header,
      "R2,R2-01,R2-01-U,1,U,U,hold,planned,VD01,decision,Q3,VD01-Q3,PA,snap-1,2026-12-02T00:00:00Z,,5,400,2000",
      "R2,R2-01,R2-01-W,2,W,,hold,planned,VD01,decision,Q3,VD01-Q3,PA,,2026-12-02T00:00:00Z,bogus-ranker,5,400,2000",
      "R2,R2-01,R2-01-W,3,W,,hold,planned,VD01,decision,Q3,VD01-Q3,PA,snap-1,2026-12-02T00:00:00Z,,5,400,2000",
    ].join("\n");
    const fail = parseAndValidateR1Plan(badR2, { stage: "R2" });
    assert.equal(fail.valid, false);
    assert.ok(fail.errors.some((e) => e.includes("unbound_W_resolved_arm")));
    assert.ok(fail.errors.some((e) => e.includes("blank_snapshot_ref")));
    assert.ok(fail.errors.some((e) => e.includes("unknown_ranker_version")));
    assert.ok(fail.errors.some((e) => e.includes("duplicate_run_id")));
  });

  it("R1-S02: B/C surface minority J evidence crowded out by O noise under unified U; C displays items in unified BM25 order", () => {
    const dir = makeTmp("s02");
    const obsList = [];
    for (let i = 1; i <= 8; i++) {
      obsList.push({
        id: `o${i}`,
        content: `CROWDTERM CROWDTERM CROWDTERM obs filler ${i}`,
        ts: Date.parse("2026-12-01T00:00:00Z") + i * 1000,
      });
    }
    const obsDb = makeObsDb(dir, obsList);
    const { gitDir, head } = makeGitRepo(dir, "# Contract\nCROWDTERM engineering doc note");
    const sessPath = createSyntheticSessionFixture(dir, "s.jsonl", [
      sessionHeader("syn-r1-s02"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "CROWDTERM critical decision reason with extra context words" }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-r1",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      sqlite_path: obsDb,
      git_dir: gitDir,
      git_head: head,
      allowed_sessions: [{ session_alias: "S1", file_path: sessPath, branch_id: "b1", allowed_leaf_id: "e1" }],
    };
    const out = runR1Comparison({
      manifests: { SYN: manifest },
      queries: { "D01-Q3": "CROWDTERM" },
      plan_rows: makeR1Rows("R1-01", "D01-Q3"),
      index_dir: join(dir, "idx"),
      auth_clock: () => Date.parse("2026-12-02T12:00:00Z"),
    });
    const rU = out.runs.find((r) => r.arm === "U")!;
    const rB = out.runs.find((r) => r.arm === "B")!;
    const rC = out.runs.find((r) => r.arm === "C")!;
    assert.equal(rU.hits.filter((h) => h.source === "session").length, 0);
    assert.equal(rB.hits.filter((h) => h.source === "session").length, 1);
    assert.equal(rC.hits.filter((h) => h.source === "session").length, 1);
    assert.equal(rC.hits.some((h) => h.source === "doc" || h.source === "git"), true);
    assert.ok(rU.shown_chars <= 2000 && rB.shown_chars <= 2000 && rC.shown_chars <= 2000);
    assert.equal(out.model_requests, 0);

    // Regression: even with candidate_limit_per_source=3 (J ranked >3 in OGJ), unified_bm25 stays finite!
    const lowCap = runR1Comparison({
      manifests: { SYN: manifest },
      queries: { "D01-Q3": "CROWDTERM" },
      plan_rows: makeR1Rows("R1-01-CAP", "D01-Q3"),
      index_dir: join(dir, "idx-cap"),
      candidate_limit_per_source: 3,
      auth_clock: () => Date.parse("2026-12-02T12:00:00Z"),
    });
    const capB = lowCap.runs.find((r) => r.arm === "B")!;
    const jProv = capB.candidate_provenance?.find((p) => p.source === "session");
    assert.ok(jProv, "session candidate must appear in B provenance");
    assert.ok(jProv.unified_bm25 !== null && Number.isFinite(jProv.unified_bm25), "unified_bm25 must be finite past limit");
    assert.ok(jProv.unified_rank !== null && jProv.unified_rank > 3);
  });

  it("R1-S03: emits pool_unified_diag and source_order_shift_diag for B/C", () => {
    const dir = makeTmp("s03");
    const obsDb = makeObsDb(dir, [{ id: "o1", content: "ALPHA common obs", ts: Date.parse("2026-12-01T00:00:00Z") }]);
    const { gitDir, head } = makeGitRepo(dir, "# Doc\nALPHA BETA engineering");
    const sessPath = createSyntheticSessionFixture(dir, "s3.jsonl", [
      sessionHeader("syn-r1-s03"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "ALPHA first note" }] }),
      msgEntry({ id: "e2", parentId: "e1", ts: "2026-12-01T02:00:00Z", role: "user", content: [{ type: "text", text: "ALPHA BETA second note" }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-r1",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      sqlite_path: obsDb,
      git_dir: gitDir,
      git_head: head,
      allowed_sessions: [{ session_alias: "S1", file_path: sessPath, branch_id: "b1", allowed_leaf_id: "e2" }],
    };
    const out = runR1Comparison({
      manifests: { SYN: manifest },
      queries: { "D01-Q3": "ALPHA BETA" },
      plan_rows: makeR1Rows("R1-02", "D01-Q3"),
      index_dir: join(dir, "idx"),
      auth_clock: () => Date.parse("2026-12-02T12:00:00Z"),
    });
    const rB = out.runs.find((r) => r.arm === "B")!;
    assert.ok(rB.pool_unified_top5_ids && rB.pool_unified_top5_ids.length > 0);
    assert.ok(rB.source_order_shift_diag);
    assert.equal(rB.source_order_shift_diag!.j_candidates_count, 2);
  });

  it("R1-S04: clean blind packets strip class, fact_id, arm, resolved_arm, ranker_version, and top10", () => {
    const dir = makeTmp("s04");
    const sessPath = createSyntheticSessionFixture(dir, "s4.jsonl", [
      sessionHeader("syn-r1-s04"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "BLINDCHECKTOKEN visible fact" }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-r1",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: sessPath, branch_id: "b1", allowed_leaf_id: "e1" }],
    };
    const out = runR1Comparison({
      manifests: { SYN: manifest },
      queries: { "N01-QN": "BLINDCHECKTOKEN" },
      public_task_prompts: { "N01-QN": "Public user question without label" },
      plan_rows: makeR1Rows("R1-37", "N01-QN", "N01", "negative"),
      index_dir: join(dir, "idx"),
      auth_clock: () => Date.parse("2026-12-02T12:00:00Z"),
    });
    assert.equal(out.blind_packets.length, 3);
    for (const pkt of out.blind_packets) {
      const keys = Object.keys(pkt);
      for (const forbidden of ["class", "fact_id", "arm", "resolved_arm", "ranker_version", "top10", "top10_diag", "query_ref", "run_id", "block_id"]) {
        assert.ok(!keys.includes(forbidden), `blind packet leaked field: ${forbidden}`);
      }
      assert.equal(pkt.blinding_level, "partial_blind_source_metadata_visible");
      assert.equal(pkt.public_task_prompt, "Public user question without label");
      assert.ok(out.blind_key_map[pkt.packet_id]);
    }
  });

  it("R1-S05: records segmented timing, cold->warm cache state, and shared data_view_hash/scope_hash across U/B/C", () => {
    const dir = makeTmp("s05");
    const sessPath = createSyntheticSessionFixture(dir, "s5.jsonl", [
      sessionHeader("syn-r1-s05"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "TIMINGTOKEN sample" }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-r1",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [{ session_alias: "S1", file_path: sessPath, branch_id: "b1", allowed_leaf_id: "e1" }],
    };
    const out = runR1Comparison({
      manifests: { SYN: manifest },
      queries: { "Q1": "TIMINGTOKEN" },
      plan_rows: makeR1Rows("R1-01", "Q1"),
      index_dir: join(dir, "idx"),
      auth_clock: () => Date.parse("2026-12-02T12:00:00Z"),
    });
    assert.equal(out.runs[0]!.timing.cache_state, "cold");
    assert.equal(out.runs[1]!.timing.cache_state, "warm");
    assert.equal(out.runs[2]!.timing.cache_state, "warm");
    const views = new Set(out.runs.map((r) => r.data_view_hash));
    const scopes = new Set(out.runs.map((r) => r.scope_hash));
    assert.equal(views.size, 1);
    assert.equal(scopes.size, 1);
    for (const r of out.runs) {
      assert.ok(r.timing.e2e_wall_ms >= 0);
      assert.ok(r.timing.view_verify_ms >= 0);
      assert.ok(r.index_bytes > 0);
    }
  });

  it("R1-S06: advancing authClock past retention expires session immediately inside runR1Comparison", () => {
    const dir = makeTmp("s06");
    const sessPath = createSyntheticSessionFixture(dir, "s6.jsonl", [
      sessionHeader("syn-r1-s06"),
      msgEntry({ id: "e1", parentId: null, ts: "2026-12-01T01:00:00Z", role: "user", content: [{ type: "text", text: "RETENTIONS06" }] }),
    ]);
    const manifest: SourceManifest = {
      snapshot_id: "snap-r1",
      project_alias: "SYN",
      as_of_utc: "2026-12-02T00:00:00Z",
      policy_revision: "p1",
      allowed_sessions: [
        {
          session_alias: "S1",
          file_path: sessPath,
          branch_id: "b1",
          allowed_leaf_id: "e1",
          retention_until_ms: Date.parse("2026-12-05T00:00:00Z"),
        },
      ],
    };
    let calls = 0;
    const out = runR1Comparison({
      manifests: { SYN: manifest },
      queries: { "Q1": "RETENTIONS06" },
      plan_rows: makeR1Rows("R1-01", "Q1"),
      index_dir: join(dir, "idx"),
      // First 4 calls are builds (before deadline), query calls are past deadline!
      auth_clock: () => {
        calls++;
        return calls <= 4
          ? Date.parse("2026-12-04T00:00:00Z")
          : Date.parse("2026-12-06T00:00:00Z");
      },
    });
    for (const r of out.runs) {
      assert.equal(r.search_status, "no_match");
      assert.equal(r.hits.length, 0);
    }
  });
});
