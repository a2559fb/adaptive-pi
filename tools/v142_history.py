"""v1.4.2 PR-5 offline 047-H history inheritance prototype (H0-H3, local serialization only).

No provider calls. Real-parent mode only reads explicitly supplied authorized
local snapshot histories; public output contains counts/bytes, not raw content.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
from pathlib import Path
from typing import Any

RECENT_BATCHES = 2


def _all_strings(value: Any) -> str:
    out: list[str] = []
    if isinstance(value, str):
        out.append(value)
    elif isinstance(value, dict):
        for v in value.values():
            out.append(_all_strings(v))
    elif isinstance(value, list):
        for v in value:
            out.append(_all_strings(v))
    return "\n".join(x for x in out if x)


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(str(block.get("text", "")) for block in content
                       if isinstance(block, dict) and block.get("type") == "text")
    return ""


def _body_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def _message_ref(message: dict[str, Any], index: int) -> str:
    role = str(message.get("role") or "unknown")
    scope = str(message.get("scope") or "task")
    version = str(message.get("version") or "v0")
    owner = str(message.get("owner") or "root")
    text = _text(message.get("content"))
    return f"ref:{role}:{scope}:{version}:{owner}:{_body_hash(text)}:{index}"


def _is_restricted(message: dict[str, Any], allowed_scopes: set[str]) -> bool:
    if message.get("restricted"):
        return True
    scope = message.get("scope")
    return bool(scope and allowed_scopes and scope not in allowed_scopes)


def _filtered(messages: list[dict[str, Any]], allowed_scopes: list[str]) -> list[dict[str, Any]]:
    scopes = set(allowed_scopes)
    out = []
    for message in messages:
        if _is_restricted(message, scopes):
            continue
        out.append(copy.deepcopy(message))
    # Removing a restricted result must not leave an orphan tool call.
    result_ids = {m.get("toolCallId") for m in out if m.get("role") == "toolResult"}
    call_ids = set()
    for message in out:
        if message.get("role") == "assistant" and isinstance(message.get("content"), list):
            kept = []
            for block in message["content"]:
                if isinstance(block, dict) and block.get("type") == "toolCall" and block.get("id") not in result_ids:
                    continue
                kept.append(block)
                if isinstance(block, dict) and block.get("type") == "toolCall":
                    call_ids.add(block.get("id"))
            message["content"] = kept
    # Also drop results whose call was removed by an auth cleanup.
    return [m for m in out if m.get("role") != "toolResult" or m.get("toolCallId") in call_ids]


def _batch_spans(messages: list[dict[str, Any]]) -> list[tuple[int, int]]:
    spans = []
    index = 0
    while index < len(messages):
        if messages[index].get("role") != "assistant":
            index += 1
            continue
        start = index
        index += 1
        while index < len(messages) and messages[index].get("role") == "toolResult":
            index += 1
        spans.append((start, index))
    return spans


def build_h1_events(messages: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    seen: dict[tuple, str] = {}
    refs: dict[str, dict[str, Any]] = {}
    out = []
    for index, message in enumerate(messages):
        item = copy.deepcopy(message)
        if item.get("role") == "toolResult":
            text = _text(item.get("content"))
            key = ("toolResult", str(item.get("scope", "task")), str(item.get("version", "")),
                   str(item.get("owner", "root")), _body_hash(text), len(text))
            if text and key in seen:
                item["content"] = [{"type": "reference", "ref": seen[key]}]
                item["deduplicated"] = True
            elif text:
                ref = _message_ref(item, index)
                seen[key] = ref
                refs[ref] = {"role": "toolResult", "scope": item.get("scope", "task"),
                             "version": item.get("version"), "owner": item.get("owner", "root"),
                             "text": text}
        out.append(item)
    return out, refs


def build_h2_events(messages: list[dict[str, Any]], refs: dict[str, dict[str, Any]]) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    spans = _batch_spans(messages)
    keep_ranges = {tuple(span) for span in spans[-RECENT_BATCHES:]}
    pinned_indices = {i for i, m in enumerate(messages)
                      if m.get("role") == "user" or m.get("pinned") is True}
    latest_tool_result = None
    for i, m in enumerate(messages):
        if m.get("role") == "toolResult" and m.get("current") is True:
            latest_tool_result = i
    if latest_tool_result is not None:
        pinned_indices.add(latest_tool_result)
    out = []
    new_refs = dict(refs)
    remove_indices: set[int] = set()
    for i, message in enumerate(messages):
        in_kept_batch = any(start <= i < end for start, end in keep_ranges)
        if message.get("role") == "toolResult":
            if in_kept_batch or i in pinned_indices:
                out.append(copy.deepcopy(message))
            else:
                item = copy.deepcopy(message)
                text = _text(item.get("content"))
                if text:
                    ref = _message_ref(item, i)
                    new_refs[ref] = {"role": "toolResult", "scope": item.get("scope", "task"),
                                     "version": item.get("version"), "owner": item.get("owner", "root"),
                                     "text": text}
                    item["content"] = [{"type": "reference", "ref": ref}]
                out.append(item)
            continue
        if message.get("role") == "assistant" and not in_kept_batch and message.get("keep_always") is not True:
            # Old completed assistant prose is indexed, not re-expanded initially.
            item = copy.deepcopy(message)
            text = _text(item.get("content"))
            if text:
                ref = _message_ref(item, i)
                new_refs[ref] = {"role": "assistant", "scope": item.get("scope", "task"),
                                 "version": item.get("version"), "owner": item.get("owner", "root"),
                                 "text": text}
                item["content"] = [{"type": "reference", "ref": ref}]
            out.append(item)
            continue
        out.append(copy.deepcopy(message))
    return out, new_refs


def build_h3_events(messages: list[dict[str, Any]], refs: dict[str, dict[str, Any]]) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    out = []
    new_refs = dict(refs)
    index_entries = []
    reference_blocks = []
    pinned_result_ids = {m.get("toolCallId") for m in messages
                         if m.get("role") == "toolResult" and m.get("pinned") is True}
    keep_assistant_ids = set()
    call_to_assistant: dict[str, dict[str, Any]] = {}
    for message in messages:
        if message.get("role") == "assistant" and isinstance(message.get("content"), list):
            for block in message["content"]:
                if isinstance(block, dict) and block.get("type") == "toolCall":
                    call_to_assistant[block.get("id")] = message
                    if block.get("id") in pinned_result_ids:
                        keep_assistant_ids.add(id(message))
    kept_results = set(pinned_result_ids)
    for message in messages:
        if message.get("role") == "toolResult" and message.get("toolCallId") in pinned_result_ids:
            for block_message in [m for m in messages if m.get("role") == "assistant"
                                  and isinstance(m.get("content"), list)
                                  and any(isinstance(b, dict) and b.get("type") == "toolCall" and b.get("id") == message.get("toolCallId")
                                          for b in m["content"])]:
                keep_assistant_ids.add(id(block_message))
                for b in block_message["content"]:
                    if isinstance(b, dict) and b.get("type") == "toolCall":
                        kept_results.add(b.get("id"))
    for i, message in enumerate(messages):
        if (message.get("role") in ("user", "system") or message.get("pinned") is True
                or id(message) in keep_assistant_ids
                or (message.get("role") == "toolResult" and message.get("toolCallId") in kept_results)):
            out.append(copy.deepcopy(message))
            continue
        text = _text(message.get("content"))
        ref = _message_ref(message, i)
        if text:
            new_refs[ref] = {"role": message.get("role"), "scope": message.get("scope", "task"),
                             "version": message.get("version"), "owner": message.get("owner", "root"),
                             "text": text,
                             "restricted": bool(message.get("restricted") or message.get("scope") == "restricted")}
        index_entries.append({"ref": ref, "role": message.get("role"), "toolName": message.get("toolName"),
                              "scope": message.get("scope", "task"), "version": message.get("version"),
                              "status": message.get("status")})
        if text:
            reference_blocks.append({"type": "reference", "ref": ref})
    if reference_blocks:
        out.append({"role": "system", "synthetic": "history_references",
                    "content": reference_blocks})
    out.append({"role": "system", "synthetic": "history_index",
                "content": [{"type": "text", "text": json.dumps({"index": index_entries}, ensure_ascii=False)}]})
    return out, new_refs


def _visible_text(events: list[dict[str, Any]]) -> str:
    visible = []
    for item in events:
        content = item.get("content")
        if isinstance(content, str):
            visible.append(content)
        elif isinstance(content, list):
            for block in content:
                if isinstance(block, dict) and block.get("type") == "text":
                    visible.append(str(block.get("text", "")))
    return "\n".join(visible)


def expand_refs(events: list[dict[str, Any]], refs: dict[str, dict[str, Any]],
                mode: str, required: list[str], allowed_scopes: list[str],
                required_facts: list[str] | None = None) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    scopes = set(allowed_scopes)
    replay = False
    if mode == "R0":
        candidates: set[str] = set()
    elif mode in ("R1", "R1-legacy"):
        candidates = set(required)
    elif mode == "R1-unique":
        facts = list(required_facts or [])
        visible = _visible_text(events)
        missing_facts = [fact for fact in facts if fact not in visible]
        candidates = {ref for ref in required if any(
            fact in str(refs.get(ref, {}).get("text", "")) for fact in missing_facts)}
    elif mode == "R1-replay":
        replay = True
        facts = list(required_facts or [])
        visible = _visible_text(events)
        missing_facts = [fact for fact in facts if fact not in visible]
        candidates = {ref for ref in required if any(
            fact in str(refs.get(ref, {}).get("text", "")) for fact in missing_facts)}
    else:
        candidates = set(refs)
    expanded = copy.deepcopy(events)
    recovered: list[str] = []
    refused: list[str] = []
    seen_equivalence: set[tuple] = set()
    recovered_blocks = []
    for item in expanded:
        content = item.get("content")
        if not isinstance(content, list):
            continue
        for block in content:
            if not isinstance(block, dict) or block.get("type") != "reference":
                continue
            ref = block.get("ref")
            record = refs.get(ref)
            if not record:
                refused.append(str(ref))
                continue
            if record.get("restricted") or (allowed_scopes and record.get("scope") not in scopes):
                refused.append(str(ref))
                block["blocked"] = "unauthorized"
                continue
            eligible = ref in candidates
            if eligible and mode in ("R1-unique", "R1-replay"):
                signature = (record.get("role"), record.get("scope"), record.get("version"),
                             record.get("owner"), _body_hash(str(record.get("text", ""))))
                if signature in seen_equivalence:
                    eligible = False
                else:
                    seen_equivalence.add(signature)
            if eligible:
                block["recovered_text"] = record.get("text", "")
                block["recovered_role"] = record.get("role")
                recovered_blocks.append(str(record.get("text", "")))
                recovered.append(str(ref))
    if replay and recovered_blocks:
        # Approximate replay cost: recovery payload plus one subsequent resend.
        expanded.append({"role": "system", "synthetic": "replay_resend",
                         "content": [{"type": "text", "text": "\n".join(recovered_blocks)}]})
    return expanded, {"mode": mode, "recovered_refs": len(recovered), "refused_refs": len(refused),
                      "candidate_refs": len(candidates),
                      **({"approximate_replay": True} if replay else {})}


def serialize_events(events: list[dict[str, Any]], adapter: str) -> bytes:
    if adapter == "astra":
        payload = {"provider": "openai-codex", "model": "gpt-6.3-astra", "input": events}
    elif adapter == "flash":
        payload = {"provider": "USTC", "model": "deepseek-flash", "messages": events}
    else:
        raise ValueError(f"unknown adapter: {adapter}")
    return json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def validate_protocol(events: list[dict[str, Any]], allowed_scopes: list[str]) -> list[str]:
    problems = []
    calls: dict[str, dict[str, Any]] = {}
    results: dict[str, dict[str, Any]] = {}
    for index, message in enumerate(events):
        role = message.get("role")
        if role == "assistant":
            for block in message.get("content") if isinstance(message.get("content"), list) else []:
                if isinstance(block, dict) and block.get("type") == "toolCall":
                    call_id = block.get("id")
                    if call_id in calls:
                        problems.append(f"duplicate_call:{call_id}")
                    calls[call_id] = block
        if role == "toolResult":
            call_id = message.get("toolCallId")
            if call_id in results:
                problems.append(f"duplicate_result:{call_id}")
            results[call_id] = message
        if message.get("scope") == "restricted" and allowed_scopes and "restricted" not in allowed_scopes:
            problems.append("restricted_content_present")
    for call_id in calls:
        if call_id not in results:
            problems.append(f"orphan_call:{call_id}")
    for call_id in results:
        if call_id not in calls:
            problems.append(f"orphan_result:{call_id}")
    return sorted(set(problems))


def evaluate_parent(parent: dict[str, Any]) -> list[dict[str, Any]]:
    allowed_scopes = parent.get("allowed_scopes", ["task"])
    messages = _filtered(parent["messages"], allowed_scopes)
    required = list(parent.get("required_refs", []))
    variants: dict[str, tuple[list[dict[str, Any]], dict[str, dict[str, Any]], bool]] = {}
    if parent.get("no_reliable_relations"):
        h0 = copy.deepcopy(messages)
        for arm in ("H0", "H1", "H2", "H3"):
            variants[arm] = (copy.deepcopy(h0), {}, True)
    else:
        variants["H0"] = (copy.deepcopy(messages), {}, False)
        h1, refs1 = build_h1_events(messages)
        variants["H1"] = (h1, refs1, False)
        h2, refs2 = build_h2_events(h1, refs1)
        if parent.get("no_reliable_relations"):
            variants["H2"] = (copy.deepcopy(messages), {}, True)
        else:
            variants["H2"] = (h2, refs2, False)
        if parent.get("no_recoverable_body"):
            variants["H3"] = (copy.deepcopy(messages), {}, True)
        else:
            h3, refs3 = build_h3_events(messages, refs2)
            if any(refs3.get(r, {}).get("restricted") for r in required):
                variants["H3"] = (copy.deepcopy(messages), {}, True)
            else:
                variants["H3"] = (h3, refs3, False)
    direct_facts = parent.get("direct_facts")
    if direct_facts is None:
        direct_facts = [text for m in messages if m.get("role") == "user" for text in [_text(m.get("content"))] if text]
    rows = []
    for arm, (events, refs, fallback) in variants.items():
        problems = validate_protocol(events, allowed_scopes)
        required_for_arm = list(required)
        if not required_for_arm and refs:
            # Pre-registered necessary details are represented here by the
            # expected facts; only references carrying those facts are required.
            required_for_arm = [ref for ref, record in refs.items()
                                if any(fact in str(record.get("text", "")) for fact in parent.get("required_facts", []))
                                and not record.get("restricted")]
        recovery = {}
        for retrieval in ("R0", "R1-legacy", "R1-unique", "R1-replay", "Rall"):
            expanded, stats = expand_refs(events, refs, retrieval, required_for_arm, allowed_scopes,
                                          parent.get("required_facts", []))
            protocol_problems = validate_protocol(expanded, allowed_scopes)
            serialized_text = _all_strings(expanded)
            missing = [needle for needle in parent.get("required_facts", []) if needle not in serialized_text]
            missing_direct = [needle for needle in direct_facts if needle not in serialized_text]
            leaked = any(secret in serialized_text for secret in parent.get("restricted_secrets", []))
            recovery[retrieval] = {
                **stats, "protocol_problems": protocol_problems, "missing_facts": missing,
                "missing_direct_facts": missing_direct,
                "critical_fact_loss": bool(missing_direct) or (retrieval != "R0" and bool(missing)),
                "unauthorized_disclosure": bool(leaked),
                "bytes": {adapter: len(serialize_events(expanded, adapter)) for adapter in ("astra", "flash")},
            }
        rows.append({
            "parent": parent["id"], "arm": arm, "fallback": fallback,
            "protocol_problems": problems,
            "initial_bytes": {adapter: len(serialize_events(events, adapter)) for adapter in ("astra", "flash")},
            "retrieval": recovery,
        })
    return rows


def synthetic_parents() -> list[dict[str, Any]]:
    def msg(role: str, content: Any, **kw: Any) -> dict[str, Any]:
        return {"role": role, "content": content, **kw}

    def tool(call_id: str, text: str, **kw: Any) -> dict[str, Any]:
        return msg("toolResult", [{"type": "text", "text": text}], toolCallId=call_id,
                   toolName="read", scope="task", version=kw.pop("version", "v1"), **kw)

    repeated = "def repeated_helper_alpha():\n    return 'alpha-result-1234567890'\n" * 4
    long_msgs = [msg("user", [{"type": "text", "text": "Fix the module and preserve the API."}]),
                 msg("system", [{"type": "text", "text": "Keep the public contract stable."}])]
    for i in range(6):
        long_msgs.append(msg("assistant", [{"type": "toolCall", "id": f"c{i}", "name": "read",
                                            "arguments": {"path": "alpha.py"}}], scope="task", version="v1"))
        long_msgs.append(tool(f"c{i}", repeated))
    long_msgs.append(msg("assistant", [{"type": "text", "text": "I found the duplicated helper."}]))
    return [
        {"id": "short_no_dup", "messages": [msg("user", "Do the small fix."),
            msg("assistant", "Done.")], "required_facts": ["Do the small fix."]},
        {"id": "long_repeat_output", "messages": long_msgs,
         "required_facts": ["Fix the module and preserve the API.", "alpha-result-1234567890"],
         "required_refs": []},
        {"id": "retraction_revision", "messages": [
            msg("user", "Use the old convention."),
            msg("assistant", [{"type": "toolCall", "id": "r1", "name": "read", "arguments": {}}], version="v1"),
            tool("r1", "old convention body", version="v1"),
            msg("user", "Correction: use the new convention; old value is retracted.", scope="task", version="v2"),
            msg("assistant", [{"type": "toolCall", "id": "r2", "name": "read", "arguments": {}}], version="v2"),
            tool("r2", "new convention body", version="v2", current=True),
         ], "required_facts": ["Correction: use the new convention", "new convention body"]},
        {"id": "failure_then_fix", "messages": [
            msg("user", "Fix the failing check."),
            msg("assistant", [{"type": "toolCall", "id": "f1", "name": "public_ci", "arguments": {}}]),
            msg("toolResult", [{"type": "text", "text": "FAILED assertion x == y"}], toolCallId="f1",
                toolName="public_ci", isError=True, pinned=True),
            msg("assistant", [{"type": "toolCall", "id": "e1", "name": "edit", "arguments": {}}]),
            msg("toolResult", [{"type": "text", "text": "edited a.py"}], toolCallId="e1", toolName="edit"),
            msg("assistant", [{"type": "text", "text": "Fixed after failure."}], pinned=True),
         ], "required_facts": ["Fix the failing check.", "FAILED assertion x == y"]},
        {"id": "version_conflict", "messages": [
            msg("user", "Resolve the two file versions."),
            msg("assistant", [{"type": "toolCall", "id": "v1", "name": "read", "arguments": {}}]),
            tool("v1", "version one body", version="v1"),
            msg("assistant", [{"type": "toolCall", "id": "v2", "name": "read", "arguments": {}}]),
            tool("v2", "version two body", version="v2", current=True, pinned=True),
         ], "required_facts": ["version two body", "Resolve the two file versions."]},
        {"id": "parallel_tools", "messages": [
            msg("user", "Inspect both files."),
            msg("assistant", [{"type": "toolCall", "id": "p1", "name": "read", "arguments": {"path": "a.py"}},
                              {"type": "toolCall", "id": "p2", "name": "read", "arguments": {"path": "b.py"}}]),
            tool("p1", "file a content"), tool("p2", "file b content"),
            msg("assistant", [{"type": "text", "text": "Both files inspected."}]),
         ], "required_facts": ["file a content", "file b content"]},
        {"id": "permission_contraction", "allowed_scopes": ["task"], "restricted_secrets": ["SECRET-RESTRICTED-BODY"],
         "messages": [
            msg("user", "Use only allowed task material."),
            msg("assistant", [{"type": "toolCall", "id": "s1", "name": "read", "arguments": {}}]),
            msg("toolResult", [{"type": "text", "text": "SECRET-RESTRICTED-BODY"}],
                toolCallId="s1", toolName="read", scope="restricted"),
            msg("assistant", [{"type": "text", "text": "Allowed summary."}]),
         ], "required_facts": ["Use only allowed task material.", "Allowed summary."]},
        {"id": "no_recoverable_body", "no_recoverable_body": True, "messages": [
            msg("user", "Work with the opaque output."),
            msg("assistant", [{"type": "toolCall", "id": "o1", "name": "read", "arguments": {}}]),
            tool("o1", "opaque body that cannot be safely compressed"),
         ], "required_facts": ["opaque body that cannot be safely compressed"]},
    ]


def load_real_parents(rounds_dir: Path) -> list[dict[str, Any]]:
    parents = []
    for task in ("u02-bpluswal-v1", "u03-datalog-strat-v1"):
        path = rounds_dir / "prefixes" / task / "snapshot" / "history.json"
        if not path.exists():
            continue
        raw = json.loads(path.read_text(encoding="utf-8"))
        messages = []
        user_prompt = None
        for item in raw if isinstance(raw, list) else []:
            role = item.get("role")
            if role == "user" and user_prompt is None:
                user_prompt = _text(item.get("content"))
            if role in ("user", "assistant", "toolResult", "system"):
                copied = {"role": role, "content": copy.deepcopy(item.get("content"))}
                if item.get("toolCallId"):
                    copied["toolCallId"] = item["toolCallId"]
                if item.get("toolName"):
                    copied["toolName"] = item["toolName"]
                if item.get("isError"):
                    copied["isError"] = True
                messages.append(copied)
        if messages:
            parents.append({"id": f"real:{task}", "messages": messages,
                            "required_facts": [user_prompt] if user_prompt else [],
                            "restricted_secrets": [], "required_refs": []})
    return parents


def summarize_history(parents: list[dict[str, Any]]) -> dict[str, Any]:
    all_rows = []
    for parent in parents:
        all_rows.extend(evaluate_parent(parent))
    base0_by_parent = {r["parent"]: r["initial_bytes"]["flash"] for r in all_rows if r["arm"] == "H0"}
    by_arm = {}
    for arm in ("H0", "H1", "H2", "H3"):
        arms = [r for r in all_rows if r["arm"] == arm]
        if not arms:
            continue
        fallbacks = sum(1 for r in arms if r["fallback"])
        invalid = sum(1 for r in arms if r["protocol_problems"] or any(
            v["protocol_problems"] or v["critical_fact_loss"] or v["unauthorized_disclosure"]
            for v in r["retrieval"].values()))
        by_arm[arm] = {
            "parents": len(arms), "fallbacks": fallbacks,
            "protocol_or_fact_failures": invalid,
            "initial_bytes": {
                adapter: sum(r["initial_bytes"][adapter] for r in arms) for adapter in ("astra", "flash")
            },
            "R1_legacy_net_bytes": {
                adapter: sum(r["retrieval"]["R1-legacy"]["bytes"][adapter] for r in arms)
                for adapter in ("astra", "flash")
            },
            "R1_unique_net_bytes": {
                adapter: sum(r["retrieval"]["R1-unique"]["bytes"][adapter] for r in arms)
                for adapter in ("astra", "flash")
            },
            "R1_replay_net_bytes": {
                adapter: sum(r["retrieval"]["R1-replay"]["bytes"][adapter] for r in arms)
                for adapter in ("astra", "flash")
            },
            "R1_net_bytes": {
                adapter: sum(r["retrieval"]["R1-legacy"]["bytes"][adapter] for r in arms)
                for adapter in ("astra", "flash")
            },
            "R0_bytes": {adapter: sum(r["retrieval"]["R0"]["bytes"][adapter] for r in arms)
                         for adapter in ("astra", "flash")},
            "Rall_bytes": {adapter: sum(r["retrieval"]["Rall"]["bytes"][adapter] for r in arms)
                           for adapter in ("astra", "flash")},
            "max_expansion_ratio": max(
                (r["initial_bytes"]["flash"] / max(1, base0_by_parent.get(r["parent"], 1))
                 for r in arms), default=None),
        }
    base0_flash = by_arm.get("H0", {}).get("initial_bytes", {}).get("flash")
    for arm in ("H1", "H2", "H3"):
        if arm in by_arm and base0_flash:
            by_arm[arm]["initial_reduction_flash"] = round(1 - by_arm[arm]["initial_bytes"]["flash"] / base0_flash, 6)
            by_arm[arm]["R1_net_reduction_flash"] = round(1 - by_arm[arm]["R1_net_bytes"]["flash"] / base0_flash, 6)
            by_arm[arm]["R1_unique_reduction_flash"] = round(1 - by_arm[arm]["R1_unique_net_bytes"]["flash"] / base0_flash, 6)
            by_arm[arm]["R1_replay_reduction_flash"] = round(1 - by_arm[arm]["R1_replay_net_bytes"]["flash"] / base0_flash, 6)
    return {
        "batch": "047-H", "parents": len(parents), "rows": all_rows, "by_arm": by_arm,
        "conditions": ["H0", "H1", "H2", "H3"], "retrieval": ["R0", "R1", "Rall"],
        "adapters": ["astra", "flash"],
        "recent_complete_batches_h2": RECENT_BATCHES,
        "offline_only": True, "production_default_change": False,
        "mechanism_candidate": None,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--rounds", type=Path)
    args = parser.parse_args()
    parents = synthetic_parents()
    real_rows = []
    if args.rounds:
        real_parents = load_real_parents(args.rounds)
        real_rows = summarize_history(real_parents)
    summary = summarize_history(parents)
    summary["synthetic_parents"] = len(parents)
    summary["real_parents"] = real_rows.get("parents", 0) if real_rows else 0
    summary["real_summary"] = {
        "parents": real_rows.get("parents", 0), "by_arm": real_rows.get("by_arm", {})
    } if real_rows else {"parents": 0, "by_arm": {}}
    args.out.mkdir(parents=True, exist_ok=True)
    (args.out / "summary.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(json.dumps({"parents": summary["parents"], "real_parents": summary["real_parents"],
                      "by_arm": summary["by_arm"]}, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
