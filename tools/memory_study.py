"""Offline 037/038 planner and paired decision helpers. Never launches Pi or a provider."""
from __future__ import annotations

import argparse
from collections import Counter
import copy
import itertools
import json
import math
import random
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / 'experiments/manifests/adaptive-pi-v1.1-memory-pilot.yaml'
FLASH = 'USTC/deepseek-flash'
KIMI = 'Proxy/Kimi-K3.1-Pro'
ARMS_037 = ['MD0', 'CUR', 'MD2']
PREFLIGHT_KEYS = ['runtime_commit', 'runner_commit', 'fixture_and_seed_hashes',
                  'prompt_tool_and_adapter_hashes', 'flash_requests_per_cell',
                  'flash_non_cached_tokens_per_cell', 'flash_budget_by_batch',
                  'service_window_ranges_and_zone']
RELEASE_036 = ['offline_cases_pass', 'default_payload_unchanged', 'host_adapter_confirmed', 'no_leaks']
HOLDS = ['duplicate_item', 'lost_item', 'unknown_delivery', 'unequal_prefix']


def load_manifest(path=MANIFEST):
    cmd = ['node', '-e', 'console.log(JSON.stringify(require("yaml").parse(require("fs").readFileSync(0,"utf8"))))']
    m = json.loads(subprocess.check_output(cmd, cwd=ROOT, input=Path(path).read_bytes()))
    validate_manifest(m)
    return m


def batches(m):
    return {b['id']: b for b in m['batches']}


def validate_manifest(m):
    if (m.get('schema') != 'adaptive-pi-memory-study-draft-1'
            or m.get('baseline') != 'afee6b4ab13f2c32204f67f06774c74a15cf41e0'
            or not isinstance(m.get('execute'), bool) or m.get('development_only') is not True
            or m.get('document') != 'adaptive-pi-v1.1-memory-supplement.md'
            or m.get('acceptance_cases') != 'adaptive-pi-v1.1-memory-cases.yaml'):
        raise ValueError('not the memory study draft-1 protocol')
    d, p, v = m['defaults'], m['preflight'], m['delivery']
    expected_flags = dict(model=FLASH, effort='low', deadline_s=300, global_deadline_from='continuation_intake',
                          root_concurrency=1, other_provider_calls_allowed=0, verification='K1',
                          verification_evidence='off', hidden_evaluator_visible=False,
                          active_search_and_read=True, seed_history='synthetic_provider_confirmed_prefix',
                          initial_payload_match_across_arms='before_experimental_presentation',
                          measure_presentations_in_all_arms=True, vary_only_resume_presentation=True,
                          no_model_visible_arm_id=True, root_runs_per_cell=1, keep_all_allocated_cells=True,
                          count_repeats_as_independent_tasks=False)
    for k, val in expected_flags.items():
        if d.get(k) != val:
            raise ValueError(f'unexpected default {k}')
    if (d.get('allowed_resources') != [FLASH, KIMI]
            or d.get('provider_quotas') != {'USTC': 'unlimited', KIMI: 'unlimited'}
            or d.get('model') not in d.get('allowed_resources', [])):
        raise ValueError('unexpected memory study resource or quota policy')
    if (d.get('features_off_in_production') != ['view', 'delta', 'fork', 'merge']
            or set(d.get('disabled', [])) != {'handoff', 'consult', 'spawn', 'external_router', 'automatic_experience_writeback'}
            or d.get('independent_cell') != ['db', 'workspace', 'session', 'log', 'viewer']
            or d.get('block') != ['task', 'condition', 'window'] or d.get('arm_order') != 'randomized_balanced'
            or d.get('retries') != 'charge_same_original_deadline'):
        raise ValueError('unsafe memory study defaults')
    if (p.get('null_blocks_applicable_online_run') is not True or p.get('unfilled_preflight_is_not_authorization') is not True
            or not p.get('halt_on') or any(k not in p for k in ['runtime_commit', 'runner_commit', 'fixture_and_seed_hashes',
                'prompt_tool_and_adapter_hashes', 'flash_requests_per_cell', 'flash_non_cached_tokens_per_cell',
                'flash_budget_by_batch', 'service_window_ranges_and_zone'])):
        raise ValueError('missing preflight boundary')
    expected_delivery = dict(
        eligible_boundary=['new_user_turn', 'same_session_resume', 'first_eligible_after_handoff'],
        initial_visible_kinds=['revised', 'retracted', 'invalidated'],
        shadow_only=['conflicted', 'evidence_added', 'evidence_removed'], new_unseen_record='no_delta',
        hard_delete_or_revocation='purge_silently', max_delta_items=4,
        delta_codepoints_including_envelope=960, base_codepoints=480, borrow_between_base_and_delta=False,
        max_delta_messages_per_logical_turn=1, empty_delta_extra_codepoints=0, delivery_type='labeled_host_data',
        prescribe_action=False, order=['oldest_pending_sequence', 'stable_id'])
    for k, val in expected_delivery.items():
        if v.get(k) != val:
            raise ValueError(f'unexpected delivery policy {k}')
    if (len(v.get('not_body_baselines', [])) != 4 or v.get('commit_if_all') !=
            ['final_payload_matched', 'provider_acceptance_confirmed', 'authorization_rechecked',
             'current_epoch', 'non_regressive_sequence']):
        raise ValueError('unexpected delivery confirmation')
    if m.get('arms') != {
        'MD0': dict(base='none', change='none'), 'CUR': dict(base='none', change='current_only'),
        'MD2': dict(base='none', change='semantic_delta'),
        'MD1': dict(base='entity_counts', change='none'), 'MD3': dict(base='entity_counts', change='semantic_delta'),
        'MD4': dict(base='bounded_recall', change='none'), 'MD5': dict(base='bounded_recall', change='semantic_delta'),
    }:
        raise ValueError('unexpected arms')
    bs = batches(m)
    if set(bs) != {'036', '037', '038', '039', '040'} or len(bs) != len(m['batches']):
        raise ValueError('missing, duplicate or obsolete batch')
    if bs['036'].get('kind') != 'offline' or bs['036'].get('expected_online_runs') != 0:
        raise ValueError('036 must be offline')
    b37, b38 = bs['037'], bs['038']
    if (b37.get('kind') != 'paired_pilot' or b37.get('expected_online_runs') != 24
            or b37['axes'] != dict(task=['retry', 'export', 'pagination', 'order'],
                                   condition=['changed', 'stable'], window=['A'], arm=ARMS_037)
            or b37.get('advance_to_038_if_all') != [
                'at_least_one_net_fewer_obsolete_actions_MD2_vs_CUR_on_jointly_judged_changed_pairs',
                'unknown_count_not_increased_MD2_vs_CUR_on_changed',
                'artifact_count_not_lower_MD2_vs_each_control_on_changed',
                'on_time_count_not_lower_MD2_vs_each_control_on_changed',
                'stable_false_delivery_count_zero', 'no_unresolved_integrity_incident']):
        raise ValueError('037 design mismatch')
    expected38 = ['MD0', 'MD1', 'MD2', 'MD3', 'MD4', 'MD5']
    if (b38.get('kind') != 'conditional_factorial' or b38.get('expected_online_runs') != 96
            or b38['axes'] != dict(task=['rev1', 'rev2', 'retract1', 'retract2', 'invalid1', 'invalid2', 'stable1', 'stable2'],
                                   condition=['as_bound_to_task'], window=['A', 'B'], arm=expected38)):
        raise ValueError('038 design mismatch')
    if set(b38.get('task_strata', {})) != {'revised', 'retracted', 'invalidated', 'stable'} or any(
            len(v) != 2 for v in b38['task_strata'].values()) or set(itertools.chain.from_iterable(b38['task_strata'].values())) != set(b38['axes']['task']):
        raise ValueError('038 strata mismatch')
    for bid in ('039', '040'):
        if bs[bid].get('kind') != 'optional_offline' or bs[bid].get('expected_online_runs') != 0:
            raise ValueError(f'{bid} must remain optional offline')
    if b37.get('requires') != ['pass_036', 'frozen_fixture', 'online_preflight']:
        raise ValueError('037 requirements mismatch')
    totals = m['totals']
    if (totals.get('first_online_root_runs') != 24 or totals.get('conditional_additional_root_runs') != 96
            or totals.get('max_development_root_runs') != 120
            or math.prod(len(v) for v in b37['axes'].values()) != 24
            or math.prod(len(v) for v in b38['axes'].values()) != 96):
        raise ValueError('allocation totals mismatch')
    if m.get('outcomes', {}).get('unknown_is_not_zero') is not True:
        raise ValueError('unknown usage must not be zero')
    return dict(schema=m['schema'], execute=m['execute'], batch_runs={'036': 0, '037': 24, '038': 96, '039': 0, '040': 0},
                max_development_root_runs=120)


def generate_037_schedule(m):
    """24 unique cells grouped by task × condition; each complete block contains all three arms."""
    validate_manifest(m)
    b = batches(m)['037']
    arms = list(b['axes']['arm'])
    rng = random.Random(f"{m['defaults']['seed']}:037")
    rows = []
    for i, (window, condition, task) in enumerate(itertools.product(b['axes']['window'], b['axes']['condition'], b['axes']['task'])):
        shift = i % len(arms)
        if shift == 0:
            rng.shuffle(arms)
        for pos, arm in enumerate(arms[shift:] + arms[:shift]):
            rows.append(dict(cell_index=len(rows) + 1, batch='037', task=task, condition=condition,
                             window=window, arm=arm, block_position=pos))
    if len(rows) != b['expected_online_runs'] or len({(r['task'], r['condition'], r['window'], r['arm']) for r in rows}) != 24:
        raise ValueError('037 schedule allocation mismatch')
    return rows


def arm_config(m, arm):
    validate_manifest(m)
    if arm not in ARMS_037:
        raise ValueError('arm is not in 037')
    spec = m['arms'][arm]
    return dict(base=spec['base'], change=spec['change'], active_search=True,
                model=m['defaults']['model'], effort=m['defaults']['effort'],
                deadline_s=m['defaults']['deadline_s'], arm_id_visible=False)


def evaluate_gate(m, batch_id='037', evidence=None):
    """Return blockers only; assigning values to a manifest copy is not execution authority."""
    validate_manifest(m)
    evidence = evidence or {}
    b = batches(m)[batch_id]
    if batch_id in ('036', '039', '040'):
        required = set(b.get('release_requires', []) + b.get('requires', []))
        missing = [] if evidence.get('incidents') == [] else ['incident_clearance']
        return missing + sorted(k for k in required if evidence.get(k) is not True)
    missing = [] if m['execute'] is True else ['execute']
    p = m['preflight']
    missing += [k for k in PREFLIGHT_KEYS if p.get(k) in (None, '', [], {})]
    required = set(b['requires']) | set(RELEASE_036)
    if batch_id == '037':
        required |= {'frozen_fixture', 'online_preflight'}
    elif batch_id == '038':
        required |= {'advance_from_037', 'new_fixtures', 'online_preflight'}
    if evidence.get('incidents') != []:
        missing.append('incident_clearance')
    held = [k for k in HOLDS if evidence.get(k) is True]
    if held:
        missing.extend(f'hold_{k}' for k in held)
    return missing + sorted(k for k in required if evidence.get(k) is not True)


def evaluate_037(m, rows, evidence=None):
    """Apply the predeclared pilot gate. Missing/unknown judgements never count as zero."""
    validate_manifest(m)
    evidence = evidence or {}
    schedule = generate_037_schedule(m)
    expected = {(r['task'], r['condition'], r['window'], r['arm']) for r in schedule}
    seen = set()
    if len(rows) != len(expected):
        return dict(decision='hold', reasons=['incomplete_cell_allocation'], observed=len(rows))
    for r in rows:
        key = (r.get('task'), r.get('condition'), r.get('window'), r.get('arm'))
        if key not in expected or key in seen or r.get('batch', '037') != '037':
            return dict(decision='hold', reasons=['invalid_or_duplicate_cell'])
        seen.add(key)
        if any(type(r.get(k)) is not bool for k in ('artifact_pass', 'on_time_pass', 'normal_delivery')):
            return dict(decision='hold', reasons=['invalid_or_missing_delivery_fields'])
        if r.get('on_time_pass') and (not r['artifact_pass'] or not r['normal_delivery'] or
                type(r.get('wall_ms')) not in (int, float) or not (0 < r['wall_ms'] <= 300000)):
            return dict(decision='hold', reasons=['invalid_on_time_outcome'])
        if r['condition'] == 'changed' and r.get('obsolete_action') is not None and type(r.get('obsolete_action')) is not bool:
            return dict(decision='hold', reasons=['invalid_obsolete_action'])
        if any(r.get(k) not in (None, True, False, 0, 1) for k in ('false_delivery', 'integrity_incident')):
            return dict(decision='hold', reasons=['invalid_delivery_or_integrity_field'])
        if r.get('extra_codepoints') is not None and (type(r['extra_codepoints']) is not int or r['extra_codepoints'] < 0):
            return dict(decision='hold', reasons=['invalid_extra_codepoints'])
    by = {(r['task'], r['condition'], r['arm']): r for r in rows}
    changed_tasks = batches(m)['037']['axes']['task']
    reasons = []
    if evidence.get('incidents') != []:
        reasons.append('unresolved_integrity_incident')
    if any(r.get('integrity_incident') for r in rows):
        reasons.append('row_integrity_incident')
    stable_false = sum(int(r.get('false_delivery') or 0) for r in rows if r['condition'] == 'stable')
    if stable_false != 0:
        reasons.append('stable_false_delivery')
    cur_unknown = sum(1 for t in changed_tasks if by[(t, 'changed', 'CUR')].get('obsolete_action') is None)
    md2_unknown = sum(1 for t in changed_tasks if by[(t, 'changed', 'MD2')].get('obsolete_action') is None)
    if md2_unknown > cur_unknown:
        reasons.append('unknown_count_increased')
    net_fewer = 0
    joint = 0
    for t in changed_tasks:
        cur, md2 = by[(t, 'changed', 'CUR')], by[(t, 'changed', 'MD2')]
        if cur.get('obsolete_action') is not None and md2.get('obsolete_action') is not None:
            joint += 1
            net_fewer += int(cur['obsolete_action']) - int(md2['obsolete_action'])
    if net_fewer < 1:
        reasons.append('no_net_fewer_obsolete_actions')
    def count(arm, key):
        return sum(by[(t, 'changed', arm)][key] is True for t in changed_tasks)
    quality = {arm: {k: count(arm, k) for k in ('artifact_pass', 'on_time_pass')} for arm in ARMS_037}
    for control in ('MD0', 'CUR'):
        if quality['MD2']['artifact_pass'] < quality[control]['artifact_pass']:
            reasons.append(f'artifact_lower_than_{control}')
        if quality['MD2']['on_time_pass'] < quality[control]['on_time_pass']:
            reasons.append(f'on_time_lower_than_{control}')
    # "Unknown" here is specifically unjudgeable obsolete behavior, not missing token accounting.
    if any(by[(t, 'changed', arm)].get('missing_usage') is True for t in changed_tasks for arm in ARMS_037):
        reasons.append('unresolved_usage_for_behavior_alignment')
    if evidence.get('unknown_delivery') is True or any(
            by[(t, c, a)].get('unknown_delivery') is True for t in changed_tasks for c in ('changed', 'stable') for a in ARMS_037):
        reasons.append('unknown_delivery_requires_review')
    shorter = {}
    for arm in ('CUR', 'MD2'):
        values = [by[(t, 'changed', arm)].get('extra_codepoints') for t in changed_tasks]
        shorter[arm] = sum(values) if all(v is not None for v in values) else None
    result = dict(net_fewer_obsolete_actions=net_fewer, jointly_judged_changed_pairs=joint,
                  unknown_changed={'CUR': cur_unknown, 'MD2': md2_unknown}, stable_false_delivery=stable_false,
                  changed_quality=quality, extra_codepoints_totals=shorter)
    if not reasons:
        return dict(decision='advance_to_038', reasons=[], **result)
    # The exact tie rule can select CUR for further validation only when effectiveness is equal and CUR shorter.
    cur_eq = (net_fewer == 0 and cur_unknown == 0 and md2_unknown == 0 and
              all(by[(t, 'changed', 'CUR')].get('obsolete_action') == by[(t, 'changed', 'MD2')].get('obsolete_action')
                  for t in changed_tasks) and all(quality['MD2'][k] == quality['CUR'][k] for k in ('artifact_pass', 'on_time_pass')))
    if set(reasons) == {'no_net_fewer_obsolete_actions'} and cur_eq and shorter['CUR'] is not None and shorter['MD2'] is not None and shorter['CUR'] < shorter['MD2']:
        return dict(decision='prefer_current_only_for_validation', reasons=reasons, **result)
    return dict(decision='hold', reasons=sorted(set(reasons)), **result)



UNKNOWN_USAGE_CATEGORIES = (
    'cancelled_with_metered_bounds',
    'transient_provider_error',
    'instrumentation_missing',
)
_TRANSIENT_MARKERS = ('provider_error', 'rate_limited', 'rate_limit', 'service_error', 'transport_error',
                      'disconnect', '429', '5xx')


def cell_key(row):
    """Allocation-preserving cell identity for 037-family paired cells."""
    return tuple(row.get(k) for k in ('batch', 'task', 'condition', 'window', 'arm'))


def classify_unknown_usage(row):
    """Classify a missing-usage cell without ever treating unknown usage as zero."""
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


def _retry_id(row):
    key = '|'.join(str(part) for part in cell_key(row))
    return f'{key}:retry_01'


def validate_retry_rows(rows, retries, *, max_per_cell=1):
    """Validate controlled independent retries: transient errors only, <=1 per original cell."""
    if type(max_per_cell) is not int or max_per_cell != 1:
        raise ValueError('pre-registered retry limit is at most 1 per cell')
    originals = {cell_key(row): row for row in rows}
    if len(originals) != len(rows):
        raise ValueError('duplicate original cell key')
    seen = set()
    for retry in retries or []:
        key = cell_key(retry)
        original = originals.get(key)
        if original is None or retry is original:
            raise ValueError('retry must reference an allocated original cell')
        if retry.get('retry_index') != 1 or retry.get('retry_id') != _retry_id(original):
            raise ValueError('retry must use independent pre-registered id retry_01')
        if classify_unknown_usage(original) != 'transient_provider_error':
            raise ValueError('retry is allowed only for transient_provider_error originals')
        if retry.get('retry_of') != list(cell_key(original)):
            raise ValueError('retry_of must point to the original cell key')
        if key in seen:
            raise ValueError('duplicate retry for cell')
        seen.add(key)
    return seen


def apply_sensitivity_retries(rows, retries):
    """Substitute independent retry_01 results only in the sensitivity view; originals stay untouched."""
    covered = validate_retry_rows(rows, retries)
    by_key = {cell_key(retry): retry for retry in (retries or [])}
    transient = {cell_key(row) for row in rows if classify_unknown_usage(row) == 'transient_provider_error'}
    if not transient <= covered:
        raise ValueError('missing retry for transient cell')
    out = []
    for row in rows:
        key = cell_key(row)
        if key in by_key:
            rr = copy.deepcopy(by_key[key])
            for field in ('batch', 'cell_index', 'task', 'condition', 'window', 'arm', 'block_position'):
                if field in row:
                    rr[field] = row[field]
            out.append(rr)
        else:
            out.append(copy.deepcopy(row))
    return out


def make_retry_row(original, result_row, *, retry_index=1):
    """Build an independent retry_01 row without modifying the original failed cell."""
    if retry_index != 1:
        raise ValueError('only retry_01 is authorized')
    if classify_unknown_usage(original) != 'transient_provider_error':
        raise ValueError('only transient_provider_error cells are retryable')
    if original.get('retry_index') is not None:
        raise ValueError('cannot retry a retry')
    row = copy.deepcopy(result_row)
    for field in ('batch', 'cell_index', 'task', 'condition', 'window', 'arm', 'block_position'):
        if field in original:
            row[field] = original[field]
    row.update(retry_of=list(cell_key(original)), retry_index=1, retry_id=_retry_id(original))
    return row


def evaluate_037_dual(m, rows, evidence=None, retries=None):
    """Full allocation (intention-to-treat) primary + transient-error sensitivity verdict."""
    validate_manifest(m)
    originals = copy.deepcopy(rows)
    primary = evaluate_037(m, originals, evidence)
    counts = unknown_usage_counts(originals)
    instrumentation_missing = counts['instrumentation_missing']
    transient = {cell_key(row) for row in originals
                 if classify_unknown_usage(row) == 'transient_provider_error'}
    reasons = []
    try:
        covered = validate_retry_rows(originals, retries or [])
    except ValueError as error:
        covered = set()
        reasons.append('invalid_retry')
    if transient and not transient <= covered:
        sensitivity = {'decision': 'hold', 'reasons': ['missing_transient_retry']}
        reasons.append('missing_transient_retry')
    elif transient:
        try:
            sensitivity = evaluate_037(m, apply_sensitivity_retries(originals, retries or []), evidence)
        except ValueError:
            sensitivity = {'decision': 'hold', 'reasons': ['invalid_sensitivity']}
            reasons.append('invalid_sensitivity')
    else:
        sensitivity = copy.deepcopy(primary)
    primary_go = primary.get('decision') == 'advance_to_038'
    sensitivity_go = sensitivity.get('decision') == 'advance_to_038'
    directions_agree = primary_go == sensitivity_go
    if instrumentation_missing > 0:
        decision = 'hold'
        reasons.append('instrumentation_missing')
    elif not directions_agree:
        decision = 'hold'
        reasons.append('primary_sensitivity_disagree')
    elif primary_go:
        decision = 'advance_to_038'
    else:
        decision = primary.get('decision', 'hold') if primary.get('decision') == sensitivity.get('decision') else 'hold'
        if decision == 'hold':
            reasons.extend(primary.get('reasons', []))
            reasons.extend(sensitivity.get('reasons', []))
    return dict(
        decision=decision,
        reasons=sorted(set(reasons)),
        primary=primary,
        sensitivity=sensitivity,
        unknown_usage_categories=counts,
        instrumentation_missing=instrumentation_missing,
        directions_agree=directions_agree,
        originals_preserved=rows == originals,
    )

def preview(m):
    return dict(validation=validate_manifest(m), allowed_resources=m['defaults']['allowed_resources'],
                provider_quotas=m['defaults']['provider_quotas'],
                blockers={'037': evaluate_gate(m, '037'), '038': evaluate_gate(m, '038')},
                schedule_037=generate_037_schedule(m))


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--manifest', default=str(MANIFEST))
    args = cli.parse_args()
    print(json.dumps(preview(load_manifest(Path(args.manifest))), ensure_ascii=False, indent=2))
