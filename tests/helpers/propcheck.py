"""Zero-dependency seeded property-based testing helper with shrinking."""

from __future__ import annotations

import random
from typing import Any, Callable


def _shrink_value(value: Any):
    if isinstance(value, bool):
        if value:
            yield False
    elif isinstance(value, int):
        if value != 0:
            yield 0
            half = int(value / 2)
            if half != 0 and half != value:
                yield half
            step = value - 1 if value > 0 else value + 1
            if step != value:
                yield step
    elif isinstance(value, float):
        if value != 0.0:
            yield 0.0
            rounded = round(value, 2)
            if rounded != value:
                yield rounded
    elif isinstance(value, list):
        if len(value) > 1:
            yield value[: len(value) // 2]
            yield value[len(value) // 2 :]
        for i in range(len(value)):
            yield value[:i] + value[i + 1 :]
            for shrunk in _shrink_value(value[i]):
                yield value[:i] + [shrunk] + value[i + 1 :]
    elif isinstance(value, dict):
        keys = list(value.keys())
        for k in keys:
            if len(keys) > 1:
                copy = dict(value)
                copy.pop(k)
                yield copy
            for shrunk in _shrink_value(value[k]):
                copy = dict(value)
                copy[k] = shrunk
                yield copy


def forall(
    generator: Callable[[random.Random], Any],
    prop: Callable[[Any], None],
    *,
    trials: int = 50,
    seed: int = 20261208,
    max_shrinks: int = 80,
) -> None:
    """Run `prop(sample)` for `trials` seeded random inputs; shrink any failure."""
    rng = random.Random(seed)
    for idx in range(trials):
        sample = generator(rng)
        try:
            prop(sample)
        except Exception as exc:
            minimal, last_exc = sample, exc
            for _ in range(max_shrinks):
                improved = False
                for cand in _shrink_value(minimal):
                    try:
                        prop(cand)
                    except Exception as cand_exc:
                        minimal, last_exc, improved = cand, cand_exc, True
                        break
                if not improved:
                    break
            raise AssertionError(
                f"Property failed on trial {idx} (seed={seed}) with minimal counterexample: {minimal!r}"
            ) from last_exc
