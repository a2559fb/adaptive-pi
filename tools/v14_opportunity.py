"""Shared v1.4.1 opportunity-value semantics: absent, observed, bounded, unknown."""
from __future__ import annotations

from fractions import Fraction
from typing import Any

KINDS = ("absent", "observed", "bounded", "unknown")


def opportunity(kind: str, *, value: Any = None, lower: Any = None, upper: Any = None,
                reason: str = "", evidence_ref: str | None = None) -> dict[str, Any]:
    if kind not in KINDS:
        raise ValueError(f"unknown opportunity kind: {kind}")
    if kind == "absent":
        return {"kind": "absent", "observed": 0, "eligible": 0, "reason": reason or "verified_no_event",
                "evidence_ref": evidence_ref}
    if kind == "observed":
        if not isinstance(value, (int, float)) or isinstance(value, bool) or value < 0:
            raise ValueError("observed opportunity requires a non-negative value")
        return {"kind": "observed", "observed": value, "eligible": [value, value], "reason": reason,
                "evidence_ref": evidence_ref}
    if kind == "bounded":
        if (not isinstance(lower, (int, float)) or not isinstance(upper, (int, float))
                or isinstance(lower, bool) or isinstance(upper, bool) or lower < 0 or upper < lower):
            raise ValueError("bounded opportunity requires 0 <= lower <= upper")
        return {"kind": "bounded", "observed": [lower, upper], "eligible": [lower, upper],
                "reason": reason or "bounded_uncertainty", "evidence_ref": evidence_ref}
    return {"kind": "unknown", "observed": None, "eligible": None, "reason": reason or "unknown",
            "evidence_ref": evidence_ref}


def project(value: dict[str, Any], column: str = "eligible") -> tuple[float, float] | None:
    if not isinstance(value, dict) or value.get("kind") not in KINDS:
        return None
    item = value.get(column)
    if item is None:
        return None
    if isinstance(item, (list, tuple)) and len(item) == 2:
        lo, hi = item
        if 0 <= lo <= hi:
            return float(lo), float(hi)
        return None
    if isinstance(item, (int, float)) and not isinstance(item, bool) and item >= 0:
        return float(item), float(item)
    return None


def is_observed_or_bounded(value: dict[str, Any]) -> bool:
    return isinstance(value, dict) and value.get("kind") in ("observed", "bounded")


def ratio_interval(numerator: tuple[float, float] | None,
                   denominator: tuple[float, float] | None) -> tuple[float, float] | None:
    if numerator is None or denominator is None or denominator[1] <= 0:
        return None
    lo = numerator[0] / denominator[1]
    hi = 1.0 if denominator[0] <= 0 else min(1.0, numerator[1] / denominator[0])
    return lo, hi


def below_threshold_upper(numerator: tuple[float, float] | None,
                          denominator: tuple[float, float] | None, threshold: float = 0.30) -> bool:
    """Strict upper-bound test used for the handoff-alone exclusion flag."""
    if numerator is None or denominator is None or denominator[0] <= 0:
        return False
    return Fraction(str(float(numerator[1]))) < Fraction(str(threshold)) * Fraction(str(float(denominator[0])))
