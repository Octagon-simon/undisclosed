# Copyright (c) 2026 Simon Ugorji
# SPDX-License-Identifier: Apache-2.0

from app.agent.prompt import append_senior_engineer_notice


def test_notice_is_appended_once():
    once = append_senior_engineer_notice("base prompt")
    twice = append_senior_engineer_notice(once)

    assert once.startswith("base prompt")
    assert once.count("<senior_engineer>") == 1
    assert twice == once


def test_notice_tells_the_agent_to_load_before_and_review_after():
    message = append_senior_engineer_notice("base prompt")

    assert "`load_skill`" in message
    assert "senior-engineer" in message
    assert "After the change" in message
