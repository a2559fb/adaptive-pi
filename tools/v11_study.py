"""Adaptive Pi v1.1 R2 offline planner and paired decisions. Never launches Pi or a provider."""
from __future__ import annotations

import argparse
import copy
import itertools
import json
import math
import random
import statistics
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / 'experiments/manifests/adaptive-pi-v1.1-pilot-r2.yaml'
W = '032-W'
FLASH = 'USTC/deepseek-flash'
KIMI = 'Proxy/Kimi-K3.1-Pro'
ROUTES = {'autonomous_joint': 80, 'autonomous_solo': 48, 'external_policy': 48}


def load_manifest(path=MANIFEST):
    # YAML 1.2 preserves quoted batch IDs and accepts indentless sequences in R2.
    cmd = ['node', '-e', 'console.log(JSON.stringify(require("yaml").parse(require("fs").readFileSync(0,"utf8"))))']
    m = json.loads(subprocess.check_output(cmd, cwd=ROOT, input=Path(path).read_bytes()))
    validate_manifest(m)
    return m


def batches(m):
    return {b['id']: b for b in m['batches']}


def validate_manifest(m):
    bs = batches(m)
    if (m['schema'] != 'adaptive-pi-study-draft-3' or m['baseline'] != '2acfa2d'
            or m['development_only'] is not True or m['preflight']['null_is_authorization'] is not False
            or m['verification']['frozen'] != 'K1' or m['verification']['verification_evidence'] != 'off'
            or m['verification']['public_ci'] is not True or m['verification']['keep_telemetry'] is not True
            or m['defaults']['deadline_s'] != 300 or m['defaults']['root_concurrency'] != 1):
        raise ValueError('not the R2 development protocol')
    d = m['defaults']
    if (d['models'] != {'flash_low': dict(resource=FLASH, effort='low'),
                        'flash_high': dict(resource=FLASH, effort='high'),
                        'kimi': dict(resource=KIMI, effort='low')}
            or d.get('allowed_resources') != [FLASH, KIMI]
            or d['upgrade']['target'] != 'kimi' or m['arms']['W7']['root'] != 'kimi'
            or d.get('provider_quotas') != {'USTC': 'unlimited', KIMI: 'unlimited'}):
        raise ValueError('unexpected study resource, effort or quota policy')
    if (d['peer_shell'] is not False or d['peer_network'] is not False or d['recursive_spawn'] is not False
            or d['root_is_only_target_writer'] is not True or d['hidden_evaluator_visible_to_models'] is not False
            or d['upgrade']['limit_per_task'] != 1 or d['upgrade']['policy'] != 'on_failure'
            or d['upgrade']['auto_escalate_on_global_limit'] is not False or d['history'] != 'frozen_empty_per_cell'):
        raise ValueError('unsafe study defaults')
    counts = {'032-A': 0, '032-B': 6, '032-C': 6, W: 64, '033': 24, '034': 48, '035': 80}
    if set(bs) != counts.keys() or len(bs) != len(m['batches']):
        raise ValueError('missing, duplicate or obsolete batch')
    for key, b in bs.items():
        if key == '032-A':
            if b['stage'] != 'offline_only' or b['expected_runs'] != 0:
                raise ValueError('032-A must be offline')
            continue
        axes = b['axes']
        if any(len(set(v)) != len(v) for v in axes.values()):
            raise ValueError('duplicate allocation')
        n = math.prod(map(len, axes.values()))
        if key == '035':
            if len(b['routes']) != 3 or {r['name']: r['expected_runs'] for r in b['routes']} != ROUTES:
                raise ValueError('035 routes')
            for r in b['routes']:
                if n * len(set(r['arm'])) != r['expected_runs'] or not {'W0','W7'} <= set(r['arm']):
                    raise ValueError('035 controls or allocation')
        elif n != counts[key] or n != b['expected_runs']:
            raise ValueError(f'{key} allocation')
    if (bs[W]['axes'] != dict(task=m['slots']['development'], arm=['W0','W1','W2','W3'], window=['A','B'])
            or bs['032-B']['elapsed_s_inclusive'] != [60, 90] or bs['032-B']['max_prefixes'] != 3
            or bs['032-B']['axes']['branch'] != ['continue_flash_locked','force_kimi_once']
            or bs['032-C']['axes']['arm'] != ['C0','C1']):
        raise ValueError('unexpected pilot or diagnostic treatment')
    p = bs[W]['pilot_subset']
    if (p['task'] != ['B1','E1','V1','D1'] or p['window'] != ['A'] or p['included_in_batch'] is not True
            or p['expected_runs'] != 16 or m['totals']['first_flash_only_root_runs'] != 16
            or m['totals']['main_matrix_max'] != sum(counts[k] for k in (W,'033','034','035'))):
        raise ValueError('pilot or matrix total')
    return dict(schema=m['schema'], execute=m['execute'], batch_max=counts, main_matrix_max=216, pilot=16)


def positive(x):
    return type(x) in (float, int) and math.isfinite(x) and x > 0


def route(b):
    return next((r for r in b.get('routes', []) if r['name'] == b['selected_route']), None)


def evaluate_batch_gate(m, batch_id, evidence=None, *, continuation=False):
    """Return blockers, not execution authority. Evidence is explicit, not inferred from nulls."""
    validate_manifest(m)
    b = batches(m)[batch_id]
    if batch_id == '032-A':
        return []
    evidence = evidence or {}
    pf = m['preflight']
    missing = [] if m['execute'] is True else ['execute']
    missing += [k for k in ('runtime_commit', 'runner_commit', 'fixture_manifest_with_hashes',
                             'prompt_and_tool_schema_hashes') if not pf.get(k)]
    if 'window' in b['axes']:
        missing += [k for k in ('window_a_local_range', 'window_b_local_range', 'timezone') if not pf.get(k)]
    for k in ('service_concurrency_ceiling', 'flash_team_request_cap', 'flash_team_io_cap'):
        if type(pf.get(k)) is not int or pf[k] < 1:
            missing.append(k)
    required = set(pf['offline_checks'] + b['requires']) - {'frozen_verification'}
    if evidence.get('incidents') != []:
        missing.append('incident_clearance')
    if batch_id == W and continuation:
        required.add('pilot_accepted_unchanged')
    if batch_id in ('032-B', '032-C'):
        required.update(('first_root_upgrade_without_pending_return', 'snapshot_restore', 'single_writer', 'budget_atomicity'))
    if batch_id == '035':
        r = route(b)
        if not r:
            missing.append('selected_route')
        else:
            required.update(r['requires'])
            if r['name'] == 'external_policy':
                params = m['policy_parameters']
                policy = params['selected_policy']
                if policy == 'failed_current_ci_takeover':
                    required.update(params[policy]['requires'])
                    if not positive(params[policy]['reserve_ms']) or params[policy]['reserve_ms'] >= 300000:
                        missing.append('reserve_ms')
                elif policy == 'entry_only':
                    if not params[policy]['rule_version'] or params[policy]['missing_metadata_fallback'] not in ('kimi','flash_low'):
                        missing.append('entry_only_metadata')
                else:
                    missing.append('selected_policy')
            elif evidence.get('clock_mode') not in ('C0','C1'):
                missing.append('clock_mode')
    if 'frozen_F2' in required and m['selection_032W']['frozen_F2'] not in ('W2', 'W3'):
        missing.append('selection_032W.frozen_F2')
    width = {'033': 4, W: 2, '034': 2}.get(batch_id, 2 if b.get('selected_route') == 'autonomous_joint' else 1)
    if positive(pf.get('service_concurrency_ceiling')) and pf['service_concurrency_ceiling'] < width:
        missing.append('insufficient_concurrency')
    return missing + sorted(k for k in required if evidence.get(k) is not True)


def generate_batch_schedule(m, batch_id, *, pilot_only=False, continuation=False):
    """Preview only. Random cyclic permutations balance positions within each complete cycle."""
    validate_manifest(m)
    b = batches(m)[batch_id]
    if (pilot_only or continuation) and (batch_id != W or (pilot_only and continuation)):
        raise ValueError('only 032-W has a pilot')
    if batch_id == '032-A':
        return []
    axes = b['axes']
    key = 'branch' if 'branch' in axes else 'arm'
    if batch_id == '035' and not route(b):
        raise ValueError('035 deferred: preregister exactly one route')
    arms = list((route(b) or axes)[key])
    blocks = list(itertools.product(axes.get('window', [None]), axes['task']))
    if batch_id == W:
        blocks.sort(key=lambda p: not (p[0] == 'A' and p[1] in b['pilot_subset']['task']))
    rng = random.Random(f"{m['defaults']['order_seed']}:{batch_id}")
    rows = []
    for i, (window, task) in enumerate(blocks):
        shift = i % len(arms)
        if shift == 0:
            rng.shuffle(arms)
        for pos, arm in enumerate(arms[shift:] + arms[:shift]):
            rows.append(dict(cell_index=len(rows)+1, batch=batch_id, task=task, window=window,
                             block_position=pos, **{key: arm}))
    return rows[:16] if pilot_only else rows[16:] if continuation else rows


def arm_runtime_env(m, batch_id, arm, evidence, *, intake_ms, public_files=None, continuation=False):
    """Construct a clean per-cell overlay only for implemented arms. No inherited feature switches."""
    blockers = evaluate_batch_gate(m, batch_id, evidence, continuation=continuation)
    if blockers:
        raise ValueError('blocked: ' + ', '.join(blockers))
    if batch_id not in (W, '033', '032-C') or arm not in batches(m)[batch_id]['axes']['arm']:
        raise ValueError('unsupported arm; no live runner')
    if type(intake_ms) is not int or intake_ms <= 0:
        raise ValueError('intake timestamp required')
    spec = m['arms'][arm]
    size = spec.get('start', 1)
    pf, models = m['preflight'], m['defaults']['models']
    allowed = [FLASH]
    # The shared Flash workload is a matched treatment, not a provider spending cap.
    limits = {FLASH: dict(maxRequests=pf['flash_team_request_cap'], maxNonCachedTokens=pf['flash_team_io_cap'])}
    env = dict(MEMORY_MODE='off', MEMORY_DB=':memory:', MEMORY_DISCLOSURE='off', JOURNAL_MODE='off',
               TELEMETRY_MODE='on', TELEMETRY_INDEX='0', VERIFICATION_EVIDENCE='off', WORKSPACE_GUARD='1',
               PROMPT_MODE='off', REQUEST_CLOCK=str(int(arm == 'C1')), REQUEST_AUDIT='1',
               DEADLINE_MS='300000', INTAKE_EPOCH_MS=str(intake_ms), FIXED_TEAM_SIZE=str(size),
               ENVELOPE_CONCURRENCY=str(pf['service_concurrency_ceiling']), DISABLE_SIDE_CHANNELS='1',
               COMPUTE_MODE='full' if spec['upgrade'] or size > 1 else 'off', PEER_COMMUNICATION='off')
    if size > 1:
        if not public_files:
            raise ValueError('public snapshot required')
        env.update(PEER_FILES=json.dumps(public_files), PEER_COMMUNICATION=spec['communication'], MAX_AGENTS=str(size-1))
    if spec['upgrade']:
        if batch_id != '032-C':
            raise ValueError('unexpected upgrade treatment')
        target = models[m['defaults']['upgrade']['target']]
        allowed.append(target['resource'])
        env.update(UPGRADE_TARGET=target['resource'], UPGRADE_EFFORT=target['effort'])
    env.update(ALLOWED_RESOURCES=','.join(allowed), RESOURCE_LIMITS=json.dumps(limits))
    return {'ADAPTIVE_PI_' + k: v for k,v in env.items()}


def first_snapshot(boundaries):
    """Consume chronological safe-boundary observations; never reselect a corrupt cut."""
    for boundary in boundaries:
        if boundary['terminal'] or boundary['elapsed_ms'] > 90000:
            break
        if boundary['safe'] is True and boundary['elapsed_ms'] >= 60000:
            return boundary if boundary['restorable'] is True else None
    return None


def paired_rows(m, batch, rows):
    key = 'branch' if batch == '032-B' else 'arm'
    expected = {(r['task'], r['window'], r[key]) for r in generate_batch_schedule(m, batch)}
    pairs = {}
    for r in rows:
        cell = r.get('task'), r.get('window'), r.get(key)
        if (cell not in expected or r.get('batch', batch) != batch or type(r.get('on_time_pass')) is not bool
                or type(r.get('artifact_pass')) is not bool or (r['on_time_pass'] and not r['artifact_pass'])):
            return None
        expected.remove(cell)
        pairs.setdefault(cell[:2], {})[cell[2]] = r
    return None if expected else pairs


def select_032_f2(m, rows):
    pairs = paired_rows(m, W, rows)
    if not pairs or any(type(r.get('flash_io')) is not int or r['flash_io'] < 0 or r.get('missing_usage')
                        or (r['on_time_pass'] and (not positive(r.get('wall_ms')) or r['wall_ms'] > 300000)) for r in rows):
        return dict(status='hold_selection', selected=None)
    def count(a, k):
        return sum(p[a][k] for p in pairs.values())
    candidates = [a for a in ('W2','W3') if count(a,'artifact_pass') >= count('W0','artifact_pass')]
    if candidates:
        a = min(candidates, key=lambda a: (-count(a,'on_time_pass'), -count(a,'artifact_pass'), count(a,'flash_io'), a))
        wins = count(a,'on_time_pass') - count('W0','on_time_pass')
        times = [p[a]['wall_ms']-p['W0']['wall_ms'] for p in pairs.values()
                 if p[a]['on_time_pass'] and p['W0']['on_time_pass']]
        if wins > 0 or (wins == 0 and times and statistics.median(times) < 0):
            return dict(status='advance_to_034', selected=a, net_wins=wins,
                        joint_median_delta_ms=statistics.median(times) if times else None)
    return dict(status='pause_team_branch', selected=None)


def diagnostic_pairs(m, rows):
    """Only count hard rescues with matching prefix and a real takeover. Unavailable pairs stay explicit."""
    tasks = m['slots']['diagnostic']
    pairs = {t: {} for t in tasks}
    for r in rows:
        t, b = r['task'], r['branch']
        if (t not in pairs or b in pairs[t] or b not in batches(m)['032-B']['axes']['branch']
                or type(r.get('on_time_pass')) is not bool):
            raise ValueError('invalid or duplicate diagnostic cell')
        pairs[t][b] = r
    results = {}
    for task, pair in pairs.items():
        flash, target = pair.get('continue_flash_locked'), pair.get('force_kimi_once')
        if not flash or not target:
            results[task] = 'unavailable'
            continue
        if (not flash.get('prefix_hash') or flash['prefix_hash'] != target.get('prefix_hash')
                or not 210000 <= flash['remaining_ms'] <= 240000 or flash['remaining_ms'] != target['remaining_ms']):
            raise ValueError('unequal prefixes or clocks')
        if flash['on_time_pass'] and not target['on_time_pass']:
            results[task] = 'reverse_loss'
        elif not flash['on_time_pass'] and target['on_time_pass']:
            results[task] = 'rescue' if target.get('handoff_commit') is True and target.get('first_target_request') is True else 'unconfirmed'
        else:
            results[task] = 'tie'
    return dict(pairs=results, observed_hard_rescue_032B=any(results[t] == 'rescue' for t in tasks[1:]))


def select_clock(m, rows):
    pairs = paired_rows(m, '032-C', rows)
    if not pairs:
        return None
    wins = [p['C1'] for p in pairs.values() if p['C1']['on_time_pass'] and not p['C0']['on_time_pass']]
    losses = sum(p['C0']['on_time_pass'] and not p['C1']['on_time_pass'] for p in pairs.values())
    if (len(wins) > losses and not any(p['C0']['artifact_pass'] and not p['C1']['artifact_pass'] for p in pairs.values())
            and all(r.get('handoff_commit') is True and r.get('first_target_request') is True for r in wins)):
        return 'C1'
    return 'C0'



UNKNOWN_USAGE_CATEGORIES = (
    'cancelled_with_metered_bounds',
    'transient_provider_error',
    'instrumentation_missing',
)
_TRANSIENT_MARKERS = ('provider_error', 'rate_limited', 'rate_limit', 'service_error', 'transport_error',
                      'disconnect', '429', '5xx')


def cell_key(row, key_fields=('batch', 'task', 'window', 'arm', 'branch', 'condition')):
    return tuple((field, row.get(field)) for field in key_fields if field in row)


def classify_unknown_usage(row):
    if row.get('missing_usage') is not True:
        return None
    explicit = row.get('unknown_usage_category') or row.get('usage_unknown_category')
    if explicit in UNKNOWN_USAGE_CATEGORIES:
        return explicit
    if row.get('cancelled_with_metered_bounds') is True or row.get('cancelled_metered_bounds') is True:
        return 'cancelled_with_metered_bounds'
    if row.get('transient_provider_error') is True or row.get('provider_error') is True:
        return 'transient_provider_error'
    issues = [str(item).lower() for item in (row.get('issues') or [])]
    if any(marker in issue for issue in issues for marker in _TRANSIENT_MARKERS):
        return 'transient_provider_error'
    return 'instrumentation_missing'


def unknown_usage_counts(rows):
    counts = {category: 0 for category in UNKNOWN_USAGE_CATEGORIES}
    for row in rows:
        category = classify_unknown_usage(row)
        if category is not None:
            counts[category] += 1
    return counts


def _retry_id(row, key_fields):
    key = '|'.join(f'{k}={row.get(k)}' for k in key_fields if k in row)
    return f'{key}:retry_01'


def validate_retry_rows(rows, retries, *, key_fields=('batch', 'task', 'window', 'arm', 'branch'), max_per_cell=1):
    if type(max_per_cell) is not int or max_per_cell != 1:
        raise ValueError('pre-registered retry limit is at most 1 per cell')
    originals = {cell_key(row, key_fields): row for row in rows}
    if len(originals) != len(rows):
        raise ValueError('duplicate original cell key')
    seen = set()
    for retry in retries or []:
        key = cell_key(retry, key_fields)
        original = originals.get(key)
        if original is None or retry is original:
            raise ValueError('retry must reference an allocated original cell')
        if retry.get('retry_index') != 1 or retry.get('retry_id') != _retry_id(original, key_fields):
            raise ValueError('retry must use independent pre-registered id retry_01')
        if classify_unknown_usage(original) != 'transient_provider_error':
            raise ValueError('retry is allowed only for transient_provider_error originals')
        if retry.get('retry_of') != [list(part) for part in cell_key(original, key_fields)]:
            raise ValueError('retry_of must point to the original cell key')
        if key in seen:
            raise ValueError('duplicate retry for cell')
        seen.add(key)
    return seen


def apply_sensitivity_retries(rows, retries, *, key_fields=('batch', 'task', 'window', 'arm', 'branch')):
    covered = validate_retry_rows(rows, retries, key_fields=key_fields)
    by_key = {cell_key(retry, key_fields): retry for retry in (retries or [])}
    transient = {cell_key(row, key_fields) for row in rows if classify_unknown_usage(row) == 'transient_provider_error'}
    if not transient <= covered:
        raise ValueError('missing retry for transient cell')
    out = []
    for row in rows:
        key = cell_key(row, key_fields)
        if key in by_key:
            rr = copy.deepcopy(by_key[key])
            for field in key_fields:
                if field in row:
                    rr[field] = row[field]
            out.append(rr)
        else:
            out.append(copy.deepcopy(row))
    return out


def make_retry_row(original, result_row, *, key_fields=('batch', 'task', 'window', 'arm', 'branch'), retry_index=1):
    if retry_index != 1:
        raise ValueError('only retry_01 is authorized')
    if classify_unknown_usage(original) != 'transient_provider_error':
        raise ValueError('only transient_provider_error cells are retryable')
    if original.get('retry_index') is not None:
        raise ValueError('cannot retry a retry')
    row = copy.deepcopy(result_row)
    for field in key_fields:
        if field in original:
            row[field] = original[field]
    row.update(retry_of=[list(part) for part in cell_key(original, key_fields)], retry_index=1,
               retry_id=_retry_id(original, key_fields))
    return row


def select_032_f2_dual(m, rows, retries=None):
    """Full-allocation 032-W selection plus transient-provider-error sensitivity view."""
    validate_manifest(m)
    originals = copy.deepcopy(rows)
    key_fields = ('batch', 'task', 'window', 'arm')
    primary = select_032_f2(m, originals)
    counts = unknown_usage_counts(originals)
    instrumentation_missing = counts['instrumentation_missing']
    transient = {cell_key(row, key_fields) for row in originals
                 if classify_unknown_usage(row) == 'transient_provider_error'}
    reasons = []
    try:
        covered = validate_retry_rows(originals, retries or [], key_fields=key_fields)
    except ValueError:
        covered = set()
        reasons.append('invalid_retry')
    if transient and not transient <= covered:
        sensitivity = {'status': 'hold_selection', 'selected': None, 'reasons': ['missing_transient_retry']}
        reasons.append('missing_transient_retry')
    elif transient:
        try:
            sensitivity = select_032_f2(m, apply_sensitivity_retries(originals, retries or [], key_fields=key_fields))
        except ValueError:
            sensitivity = {'status': 'hold_selection', 'selected': None, 'reasons': ['invalid_sensitivity']}
            reasons.append('invalid_sensitivity')
    else:
        sensitivity = copy.deepcopy(primary)
    primary_go = primary.get('status') == 'advance_to_034'
    sens_go = sensitivity.get('status') == 'advance_to_034'
    directions_agree = primary_go == sens_go and (not primary_go or primary.get('selected') == sensitivity.get('selected'))
    if instrumentation_missing > 0:
        decision = dict(status='hold_selection', selected=None)
        reasons.append('instrumentation_missing')
    elif not directions_agree:
        decision = dict(status='hold_selection', selected=None)
        reasons.append('primary_sensitivity_disagree')
    elif primary_go:
        decision = dict(status='advance_to_034', selected=primary.get('selected'))
    else:
        decision = dict(status=primary.get('status'), selected=primary.get('selected'))
        if primary.get('status') != sensitivity.get('status'):
            decision = dict(status='hold_selection', selected=None)
    return dict(
        status=decision['status'], selected=decision['selected'], reasons=sorted(set(reasons)),
        primary=primary, sensitivity=sensitivity,
        unknown_usage_categories=counts, instrumentation_missing=instrumentation_missing,
        directions_agree=directions_agree, originals_preserved=rows == originals,
    )

def preview(m):
    return dict(validation=validate_manifest(m), models=m['defaults']['models'],
                allowed_resources=m['defaults']['allowed_resources'], provider_quotas=m['defaults']['provider_quotas'],
                blockers={k: evaluate_batch_gate(m,k) for k in batches(m)},
                pilot_preview=generate_batch_schedule(m, W, pilot_only=True))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('manifest', nargs='?', default=MANIFEST)
    parser.add_argument('batch', nargs='?')
    args = parser.parse_args()
    manifest = load_manifest(args.manifest)
    print(json.dumps(preview(manifest) if not args.batch else dict(blockers=evaluate_batch_gate(manifest,args.batch)), indent=2))
