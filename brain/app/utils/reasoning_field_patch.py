# Copyright (c) 2026 Simon Ugorji

"""Startup patch: expose the provider-specific `reasoning` field as
`reasoning_content`.

Chutes and vLLM gateways stream thinking in `delta.reasoning`, which CAMEL
ignores (it reads only `reasoning_content`). The OpenAI SDK keeps unknown
fields in the model extra, so a fallback property bridges the gap for both the
streaming and non-streaming paths. Idempotent and best-effort.
"""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger("reasoning_field_patch")


def _reasoning_content(self: Any) -> Any:
    extra = getattr(self, "__pydantic_extra__", None) or {}
    value = extra.get("reasoning_content")
    if value:
        return value
    return extra.get("reasoning")


def _set_reasoning_content(self: Any, value: Any) -> None:
    extra = getattr(self, "__pydantic_extra__", None)
    if extra is None:
        extra = {}
        object.__setattr__(self, "__pydantic_extra__", extra)
    extra["reasoning_content"] = value


def _patch(cls: type) -> bool:
    if getattr(cls, "_undisclosed_reasoning_patched", False):
        return False
    if "reasoning_content" in getattr(cls, "model_fields", {}):
        return False
    target: Any = cls
    target.reasoning_content = property(
        _reasoning_content, _set_reasoning_content
    )
    target._undisclosed_reasoning_patched = True
    return True


def apply() -> None:
    try:
        from openai.types.chat.chat_completion_chunk import ChoiceDelta
    except Exception:
        logger.debug("openai ChoiceDelta not importable; reasoning patch skipped")
        return

    targets: list[type] = [ChoiceDelta]
    try:
        from openai.types.chat.chat_completion_message import (
            ChatCompletionMessage,
        )

        targets.append(ChatCompletionMessage)
    except Exception:
        pass

    patched = [cls.__name__ for cls in targets if _patch(cls)]
    if patched:
        logger.info(
            "Patched OpenAI SDK %s so `reasoning` fills reasoning_content",
            ", ".join(patched),
        )
