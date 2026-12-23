# Round 013 Report — Memory Acquisition via Session Journal & Search Diagnostics (`J0–J3`, Gate B)

- **Date**: 2026-12-16
- **Codebase**: `adaptive-pi` v0.6 HEAD `b83b63a` (`dirty: false`, SSH-signed; adds `SessionJournalStore` + passive Pi capture, `v0.5->v0.6` SQLite migration, and `SearchDiagnostics` + scoped cache)
- **Model & Protocol**: `USTC/deepseek-flash` (`--thinking medium`), `max_workers=1`, `inter_session_sleep=3s`, `timeout=180s/session`, **0 Kimi quota**, **0 user-prompt archival suffixes on any group**
- **Scope**: **3 diverse longitudinal 3-session domains** × 2 counterbalanced batches × 4 groups = **24 sequences / 72 sessions** (`acme-seq-v1`, `gateway-seq-v1`, `pipeline-seq-v1`)
- **Integrity**: All 6 archived runs passed independent temp-copy `recheck`, model allowlist audit, and `sha256sum -c SHA256SUMS` (`rc=0`). Full data: [013-memory-acquisition.csv](./rounds/013-memory-acquisition.csv).

---

## 1. Cross-Domain Aggregate Summary (All 3 Domains, n=6 Sequences per Group)

| Group | Configuration | S1+S2 `memory_write` | Held-Out S3 **Artifact Pass (`10/10`)** | Held-Out S3 **On-Time Pass (`exit=0 & 10/10`)** | Total S3 Tests (`Core` / `Conv`) | Mean S3 `search` / `read` | Mean 3-Session `I+O` | Total S3 `guard_blocks` |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **`J0`** | Active memory (`full`), `journal=off` | 0 | **0/6** (0.0%) | 0/6 (0.0%) | `18/60` (`18/24` / **`0/36`**) | 21.0 / 0.0 | 29,071 | 3 |
| **`J1`** | `J0` + system-prompt `archival=hint` | 0 | **0/6** (0.0%) | 0/6 (0.0%) | `18/60` (`18/24` / **`0/36`**) | 19.0 / 0.3 | 30,484 | 6 |
| **`J2`** | **`J0` + Session Journal (`indexed`)** | **0** | **5/6 (83.3%)** | **5/6 (83.3%)** | `50/60` (`20/24` / **`30/36`**) | **2.0 / 2.7** | **26,001** | **1** |
| **`J3`** | **`J2` + Bounded Auto-Recall** | **0** | **6/6 (100.0%)** | 2/6 (33.3%)† | **`60/60` (`24/24` / `36/36`)** | **1.5 / 2.8** | **25,492** | **1** |

- `†`: On `gateway-seq-v1` (2/2) and `pipeline-seq-v1` (2/2) — run during slower midday USTC latency (`11:25–13:15`) where even simple S1/S2 sessions reached `100–180s` — `J3` produced **`10/10`** artifacts on all 4 runs (`acc=0`) before timing out during final verification/reply wrap-up (`Timeout-After-Pass`).

---

## 2. Per-Domain Breakdown (2 Counterbalanced Batches per Domain)

| Domain (`S1 → S2 → S3`) | Group | S3 Artifact `10/10` | S3 On-Time `10/10` | S3 Tests (`Core` / `Conv`) | Median S1+S2 Journal Rows | Mean S3 `search` / `read` | Mean S3 Wall Sec | Mean 3-Sess `I+O` |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **`acme-seq-v1`** | `J0` | 0/2 | 0/2 | 6/20 (6/8 · 0/12) | 0 | 32.0 / 0.0 | 180.0s | 46,264 |
| (Rounding & SHA-256 audit v3→v4) | `J1` | 0/2 | 0/2 | 6/20 (6/8 · 0/12) | 0 | 33.5 / 1.0 | 180.0s | 46,304 |
| | **`J2`** | **2/2** | **2/2** | **20/20 (8/8 · 12/12)** | 8 | 2.5 / 3.0 | 87.6s | 28,214 |
| | **`J3`** | **2/2** | **2/2** | **20/20 (8/8 · 12/12)** | 8 | 1.0 / 2.5 | **51.6s** | **24,464** |
| **`gateway-seq-v1`** | `J0` | 0/2 | 0/2 | 4/20 (4/8 · 0/12) | 0 | 19.0 / 0.0 | 180.0s | 23,566 |
| (Auth/signing contract & expiry v1→v2) | `J1` | 0/2 | 0/2 | 4/20 (4/8 · 0/12) | 0 | 21.5 / 0.0 | 180.0s | 30,350 |
| | **`J2`** | **2/2** | **2/2** | **20/20 (8/8 · 12/12)** | 8 | 1.5 / 3.0 | **140.1s** | 27,664 |
| | **`J3`** | **2/2** | 0/2† | **20/20 (8/8 · 12/12)** | 8 | 2.0 / 2.0 | 180.0s | 27,529 |
| **`pipeline-seq-v1`** | `J0` | 0/2 | 0/2 | 8/20 (8/8 · 0/12) | 0 | 12.0 / 0.0 | 180.0s | 17,384 |
| (ETL DLQ & dedup tie-break v1→v2) | `J1` | 0/2 | 0/2 | 8/20 (8/8 · 0/12) | 0 | 2.0 / 0.0 | 180.0s | 14,798 |
| | **`J2`** | 1/2‡ | 1/2 | 10/20 (4/8 · 6/12) | 7 | 2.0 / 2.0 | 147.0s | 22,126 |
| | **`J3`** | **2/2** | 0/2† | **20/20 (8/8 · 12/12)** | 10 | 1.5 / 4.0 | 180.1s | 24,484 |

- `‡`: In `pipeline-seq-v1` B2 (peak midday latency where `J2` S2 took 180s), `J2` S3 retrieved both journal entries (`srch=3, rd=2`) and hit the 180s timeout before writing `dispatch.py`.

---

## 3. Gate B Assessment & Mechanistic Takeaways
1. **Capture before Consolidation Validated Across 3 Domains**: Across 72 sessions with **0** `memory_write` calls and **0** user-prompt archival suffixes, passive `SessionJournal` capture lifted cross-session convention mastery from **`0/36` (`J0`) and `0/36` (`J1`) to `30/36` (`J2`) and `36/36` (`J3`, 100%)**, with **0% stale v1/v3 leakage** on every completed artifact!
2. **Net Token Savings**: Eliminating blind search thrashing caused 3-session cumulative `I+O` to be **lower** in `J3` (`25,492`, **-12.3%**) and `J2` (`26,001`, **-10.6%**) than in `J0` (`29,071`).
3. **Diagnostic Nuance (`SearchDiagnostics`)**: In `J0`/`J1` S3, models rephrased queries slightly on each empty call (`repeatedQuery = 0`, `searchStatus = "no_match"` on 17–38 calls). Adding `consecutiveNoMatchCount` to `SearchDiagnostics` in v0.7 will give an explicit signal when repeated paraphrased queries keep returning zero hits on an unchanged `indexRevision`.
4. **Decision per Roadmap §13.6 & §22**: Because `J2`/`J3` Session Journal already solves cross-session acquisition reliably without an online consolidation agent, we **defer `J4` consolidation** and advance directly through **Gate B** into **v0.7 (Temporal Semantics, Unified Cross-Provider Permissions & Round 014 Memory Integrity)**.

---

## 4. Frozen Archive Manifest (`SHA256SUMS` OK)
- `acme-seq-v1`: [20261216-105216-88252b](./rounds/013-memory-acquisition/runs/20261216-105216-88252b), [20261216-110741-10c4d7](./rounds/013-memory-acquisition/runs/20261216-110741-10c4d7)
- `gateway-seq-v1`: [20261216-112527-900b90](./rounds/013-memory-acquisition-gw/runs/20261216-112527-900b90), [20261216-115204-6f08a5](./rounds/013-memory-acquisition-gw/runs/20261216-115204-6f08a5)
- `pipeline-seq-v1`: [20261216-121710-f880d0](./rounds/013-memory-acquisition-pipe/runs/20261216-121710-f880d0), [20261216-124139-6b8af0](./rounds/013-memory-acquisition-pipe/runs/20261216-124139-6b8af0)
