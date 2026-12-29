# Copyright (c) 2026 Simon Ugorji
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0

from openai.types.chat.chat_completion_chunk import ChoiceDelta
from openai.types.chat.chat_completion_message import ChatCompletionMessage

from app.utils.reasoning_field_patch import apply


def test_reasoning_field_is_exposed_as_reasoning_content():
    apply()
    delta = ChoiceDelta.model_validate({"reasoning": "we need"})
    assert delta.reasoning_content == "we need"


def test_reasoning_content_wins_when_both_present():
    apply()
    delta = ChoiceDelta.model_validate(
        {"reasoning_content": "standard", "reasoning": "alt"}
    )
    assert delta.reasoning_content == "standard"


def test_no_reasoning_returns_none():
    apply()
    delta = ChoiceDelta.model_validate({"content": "hello"})
    assert delta.reasoning_content is None


def test_message_reasoning_field_is_exposed():
    apply()
    message = ChatCompletionMessage.model_validate(
        {"role": "assistant", "content": None, "reasoning": "think"}
    )
    assert message.reasoning_content == "think"


def test_assigning_reasoning_content_works():
    apply()
    message = ChatCompletionMessage.model_validate(
        {"role": "assistant", "content": None}
    )
    message.reasoning_content = "from content"
    assert message.reasoning_content == "from content"


def test_assigning_reasoning_content_on_delta_works():
    apply()
    delta = ChoiceDelta.model_validate({"content": "hi"})
    delta.reasoning_content = "from content"
    assert delta.reasoning_content == "from content"
