"""Recompute a bounded, content-free 032-A export from sealed private rounds."""
import argparse
from collections import Counter, defaultdict
from hashlib import sha256
import json
from pathlib import Path

from v11_study import load_manifest, preview

FLASH = 'USTC/deepseek-flash'
ASTRA = 'openai-codex/gpt-6.3-astra'
MODELS = {FLASH: 'flash', ASTRA: 'astra'}


def sealed_cells(batch, pattern, count):
    seals = {line[66:]: line[:64] for line in (batch/'SHA256SUMS').read_text().splitlines()}
    cells = sorted((batch/'cells').glob(pattern))
    if len(cells) != count:
        raise ValueError('incomplete allocation')
    for cell in cells:
        data = {}
        for name in ['config_snapshot.json', 'result.json', 'logs/events.jsonl', 'logs/trace.jsonl', 'final.diff']:
            path = cell/name
            blob = path.read_bytes()
            if sha256(blob).hexdigest() != seals[path.relative_to(batch).as_posix()]:
                raise ValueError('unsealed input: ' + name)
            if name.endswith('jsonl'):
                data[name] = [json.loads(s) for s in blob.splitlines() if s]
            elif name.endswith('json'):
                data[name] = json.loads(blob)
            else:
                data[name] = bool(blob.strip())
        yield data


def audit_r3(cell, slots):
    result, cfg = cell['result.json'], cell['config_snapshot.json']
    if result['task'] not in slots or result['entry'] != 'R3_abundant_first':
        raise ValueError('unexpected cell')
    env = cfg['effectiveConfig']['envOverrides']
    traces = [t for t in cell['logs/trace.jsonl'] if t['type'] == 'root_inference']
    tools = {}
    turns = []
    for e in cell['logs/events.jsonl']:
        msg = e.get('message', {})
        if e['type'] == 'message_end' and msg.get('role') == 'system':
            tools.update({t['name']: t for t in msg.get('toolsAdded', [])})
            for name in msg.get('toolsRemoved', []):
                tools.pop(name, None)
        if e['type'] == 'message_start' and msg.get('role') == 'assistant':
            trace = traces[len(turns)]
            effort = trace['metadata'].get('providerPayloadEffort')
            if effort not in ('low', None):
                raise ValueError('unexpected effort')
            turns.append(dict(index=len(turns)+1, model=MODELS[trace['resourceId']],
                control_version=int(trace['metadata']['controlVersion']), payload_effort=effort,
                cancelled=trace['status']=='cancelled', host_tools_sha256=sha256(json.dumps(
                    tools, sort_keys=True, separators=(',',':')).encode()).hexdigest() if tools else None,
                host_handoff='handoff' in tools, host_get_resources='get_resources' in tools,
                provider_tools_sha256=None, astra_authorized=ASTRA in cfg['authorizedResources'],
                astra_resolvable=None, available_budget=None, clock_sent_ms=None, sampled_at=None,
                get_resources=0, list_models=0, handoff_attempt=0, rejection=None, bash=0))
        if e['type'] == 'tool_execution_start':
            key = e['toolName']
            if key not in ('get_resources','list_models','handoff','bash'):
                raise ValueError('unclassified tool')
            turns[-1]['handoff_attempt' if key == 'handoff' else key] += 1
    if len(turns) != len(traces):
        raise ValueError('trace alignment')
    return dict(task=result['task'], requests=turns, first_target_request=next(
        (r['index'] for r in turns if r['model']=='astra'), None),
        handoff_commits=int(result['telemetry']['handoffCommittedCount']),
        configured_deadline_ms=int(env['ADAPTIVE_PI_DEADLINE_MS']),
        configured_request_cap=env.get('ADAPTIVE_PI_ENVELOPE_MAX_REQUESTS'),
        watchdog_exit_124=result['exitCode']==124, wall_ms=float(result['wallMs']),
        final_diff_nonempty=cell['final.diff'], on_time_pass=result['onTimePass'] is True,
        artifact_pass=result['artifactPass'] is True, restorable_early_snapshot=False)


def audit_memory(cell):
    result = cell['result.json']
    counts = defaultdict(Counter)
    for event in cell['logs/events.jsonl']:
        msg = event.get('message', {})
        if event['type'] == 'message_end' and msg.get('role') == 'assistant':
            model = MODELS[msg['provider'] + '/' + msg['model']]
            counts[model]['turns'] += 1
            for block in msg['content']:
                if block['type'] == 'toolCall' and block['name'] in (
                    'memory_search','memory_read','memory_aggregate','wait_agents','spawn_agent','handoff','consult_model'):
                    counts[model][block['name']] += 1
    telemetry = result['telemetry']
    return dict(order=int(result['order']), by_root_model=counts, timeout=result['exitCode']==124,
                metered_flash_io=int(telemetry['abundantIo']), metered_astra_io=int(telemetry['scarceIo']),
                missing_usage_count=int(telemetry['missingUsageCount']), unfinished=bool(telemetry['streamUnfinished']),
                valid_clarification=None, unsupported_guess=None)


def audit(raw):
    m = load_manifest()
    src = raw/'rounds/v1.0-pilot'
    r3 = [audit_r3(c, m['slots']['diagnostic']) for c in sealed_cells(src/'031-unseen-escalation','*__R3_abundant_first',3)]
    memory = [audit_memory(c) for c in sealed_cells(src/'027-discovery','*',24)]
    return dict(online_runs=0, verification='K1', provider_payload_archived=False,
                baseline_clock_reconstructible=None, r3=r3, memory_027=memory, plan=preview(m))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('raw', type=Path)
    args = parser.parse_args()
    print(json.dumps(audit(args.raw), indent=2, allow_nan=False))
