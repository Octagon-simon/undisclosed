# Copyright (c) 2026 Simon Ugorji
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0

import pytest

from app.agent.toolkit import desktop_toolkit as mod
from app.agent.toolkit.desktop_toolkit import DesktopToolkit

pytestmark = pytest.mark.unit


def _raw(fn):
    """Strip the listen_toolkit wrappers, which require a live task lock."""
    while hasattr(fn, "__wrapped__"):
        fn = fn.__wrapped__
    return fn


@pytest.fixture
def toolkit(tmp_path):
    return DesktopToolkit(api_task_id="test-task", working_directory=str(tmp_path))


@pytest.fixture
def trusted(monkeypatch):
    """Pretend we are on a trusted Mac so the guard lets calls through."""
    monkeypatch.setattr(mod.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(mod, "_quartz", lambda: (object(), object()))
    monkeypatch.setattr(mod, "accessibility_trusted", lambda: True)


def test_available_is_false_off_macos(monkeypatch):
    monkeypatch.setattr(mod.platform, "system", lambda: "Linux")
    assert DesktopToolkit.available() is False


def test_available_is_false_without_coregraphics(monkeypatch):
    monkeypatch.setattr(mod.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(mod, "_quartz", lambda: False)
    assert DesktopToolkit.available() is False


@pytest.mark.asyncio
async def test_status_explains_missing_platform(monkeypatch, toolkit):
    monkeypatch.setattr(mod.platform, "system", lambda: "Linux")
    result = await _raw(toolkit.desktop_status)(toolkit)
    assert "not available on Linux" in result


@pytest.mark.asyncio
async def test_click_refuses_without_accessibility(monkeypatch, toolkit):
    monkeypatch.setattr(mod.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(mod, "_quartz", lambda: (object(), object()))
    monkeypatch.setattr(mod, "accessibility_trusted", lambda: False)

    posted = []
    monkeypatch.setattr(mod, "_post_mouse", lambda *a, **k: posted.append(a))

    result = await _raw(toolkit.mouse_click)(toolkit, 10, 20)
    assert "Accessibility" in result
    assert posted == []


@pytest.mark.asyncio
async def test_click_moves_then_clicks_at_the_given_point(
    monkeypatch, trusted, toolkit
):
    moved, clicked = [], []
    monkeypatch.setattr(
        mod, "_post_mouse", lambda event, x, y, button="left": moved.append((event, x, y))
    )
    monkeypatch.setattr(
        mod, "_click", lambda x, y, button, clicks: clicked.append((x, y, button, clicks))
    )

    result = await _raw(toolkit.mouse_click)(toolkit, 120, 240, "right", 2)
    assert moved == [(mod._MOUSE_MOVED, 120, 240)]
    assert clicked == [(120, 240, "right", 2)]
    assert "double-click" in result


@pytest.mark.asyncio
async def test_click_requires_both_coordinates(trusted, toolkit):
    result = await _raw(toolkit.mouse_click)(toolkit, 10, None)
    assert "both x and y" in result


@pytest.mark.asyncio
async def test_click_rejects_unknown_button(trusted, toolkit):
    result = await _raw(toolkit.mouse_click)(toolkit, 1, 2, "thumb")
    assert "left" in result and "right" in result


def test_parse_keys_splits_modifiers():
    assert mod.parse_keys("cmd+shift+4") == (["cmd", "shift"], "4")
    assert mod.parse_keys(["ctrl", "S"]) == (["ctrl"], "s")
    with pytest.raises(ValueError):
        mod.parse_keys("")


def test_keycode_lookup():
    assert mod.keycode_for("a") == 0
    assert mod.keycode_for("4") == 21
    assert mod.keycode_for("enter") == 76
    assert mod.keycode_for("not-a-key") is None


def test_current_channel_defaults_to_desktop_without_a_run():
    assert mod.current_channel() == "desktop"


def test_current_channel_reads_the_run_context():
    from types import SimpleNamespace

    from app.run_context import current_run_context

    token = current_run_context.set(SimpleNamespace(channel="Slack"))
    try:
        assert mod.current_channel() == "slack"
    finally:
        current_run_context.reset(token)


@pytest.mark.asyncio
async def test_input_refuses_a_turn_from_another_channel(monkeypatch, trusted, toolkit):
    monkeypatch.setattr(mod, "current_channel", lambda: "slack")
    posted = []
    monkeypatch.setattr(mod, "_post_mouse", lambda *a, **k: posted.append(a))

    result = await _raw(toolkit.mouse_click)(toolkit, 10, 20)
    assert "only runs for turns started on this machine" in result
    assert "slack" in result
    assert posted == []


def test_input_allows_the_embedded_editor_panel(monkeypatch, trusted, toolkit):
    """The panel sends channel 'web'; that is the local editor, not a remote one."""
    monkeypatch.setattr(mod, "current_channel", lambda: "web")
    assert toolkit._blocked() is None


@pytest.mark.asyncio
async def test_press_keys_sends_keycode_with_modifier_flags(
    monkeypatch, trusted, toolkit
):
    events = []
    monkeypatch.setattr(
        mod, "_post_key", lambda code, flags, down: events.append((code, flags, down))
    )

    result = await _raw(toolkit.press_keys)(toolkit, "cmd+shift+4")
    expected_flags = mod._MODIFIERS["cmd"] | mod._MODIFIERS["shift"]
    assert events == [(21, expected_flags, True), (21, expected_flags, False)]
    assert "cmd+shift+4" in result


@pytest.mark.asyncio
async def test_press_keys_rejects_unknown_modifier(monkeypatch, trusted, toolkit):
    monkeypatch.setattr(mod, "_post_key", lambda *a: pytest.fail("posted"))
    result = await _raw(toolkit.press_keys)(toolkit, "hyper+a")
    assert "Unknown modifier" in result


@pytest.mark.asyncio
async def test_type_text_sends_every_character_in_chunks(
    monkeypatch, trusted, toolkit
):
    chunks = []
    monkeypatch.setattr(mod, "_post_text", lambda chunk: chunks.append(chunk) or True)

    text = "abcdefghijklmnopqrstuvwxyz"
    result = await _raw(toolkit.type_text)(toolkit, text)
    assert "".join(chunks) == text
    assert f"{len(text)} characters" in result


@pytest.mark.asyncio
async def test_type_text_sends_return_for_newlines(monkeypatch, trusted, toolkit):
    keys = []
    monkeypatch.setattr(mod, "_post_text", lambda chunk: True)
    monkeypatch.setattr(
        mod, "_post_key", lambda code, flags, down: keys.append((code, down))
    )

    await _raw(toolkit.type_text)(toolkit, "one\ntwo")
    assert (36, True) in keys and (36, False) in keys


@pytest.mark.asyncio
async def test_screenshot_rejects_bad_region(trusted, toolkit):
    result = await _raw(toolkit.desktop_screenshot)(toolkit, region="10,20")
    assert "x,y,width,height" in result


@pytest.mark.asyncio
async def test_screenshot_reports_capture_failure(monkeypatch, trusted, toolkit):
    async def fake_run(args, timeout=30):
        return 1, b"", b"no permission"

    monkeypatch.setattr(mod, "displays", lambda: [])
    monkeypatch.setattr(toolkit, "_run", fake_run)
    result = await _raw(toolkit.desktop_screenshot)(toolkit)
    assert "screencapture failed" in result
    assert "no permission" in result


# --------------------------------------------------------------- new work


def _node(**overrides):
    row = {
        "ref": 4321,
        "depth": 0,
        "role": "AXButton",
        "subrole": "",
        "title": "Save",
        "value": "",
        "description": "",
        "identifier": "",
        "frame": (10, 20, 60, 30),
        "actions": ["AXPress"],
        "children": 0,
    }
    row.update(overrides)
    return row


@pytest.fixture
def ax_ready(trusted, monkeypatch):
    monkeypatch.setattr(mod.ax_tree, "available", lambda: True)
    monkeypatch.setattr(mod.ax_tree, "release_nodes", lambda rows: None)
    monkeypatch.setattr(
        mod,
        "list_windows",
        lambda: [
            {
                "owner": "Notes",
                "pid": 501,
                "number": 1,
                "title": "Notes",
                "bounds": None,
            }
        ],
    )


@pytest.mark.asyncio
async def test_status_reports_the_two_grants_separately(
    monkeypatch, trusted, toolkit
):
    monkeypatch.setattr(mod, "screen_capture_allowed", lambda: False)
    monkeypatch.setattr(mod, "displays", lambda: [])
    monkeypatch.setattr(mod, "cursor_position", lambda: None)
    monkeypatch.setattr(toolkit, "_frontmost_app", lambda: "Notes")

    result = await _raw(toolkit.desktop_status)(toolkit)
    assert "Accessibility: granted" in result
    assert "Screen Recording: NOT granted" in result
    assert "separate grants" in result


@pytest.mark.asyncio
async def test_status_keeps_screenshots_usable_without_accessibility(
    monkeypatch, trusted, toolkit
):
    monkeypatch.setattr(mod, "accessibility_trusted", lambda: False)
    monkeypatch.setattr(mod, "screen_capture_allowed", lambda: True)
    monkeypatch.setattr(mod, "displays", lambda: [])
    monkeypatch.setattr(mod, "cursor_position", lambda: None)
    monkeypatch.setattr(toolkit, "_frontmost_app", lambda: "Notes")

    result = await _raw(toolkit.desktop_status)(toolkit)
    assert "Accessibility: NOT granted" in result
    assert "Screen Recording: granted" in result


@pytest.mark.asyncio
async def test_permission_request_for_screen_recording_opens_that_pane_only(
    monkeypatch, trusted, toolkit
):
    calls = []

    async def fake_run(args, timeout=30):
        calls.append(args)
        return 0, b"", b""

    monkeypatch.setattr(toolkit, "_run", fake_run)
    monkeypatch.setattr(mod, "screen_capture_allowed", lambda: False)

    result = await _raw(toolkit.request_desktop_permission)(
        toolkit, "screen_recording"
    )
    assert len(calls) == 1
    assert "Privacy_ScreenCapture" in calls[0][1]
    assert "Screen Recording: not granted" in result
    assert "Accessibility:" not in result


@pytest.mark.asyncio
async def test_permission_request_rejects_an_unknown_service(trusted, toolkit):
    result = await _raw(toolkit.request_desktop_permission)(toolkit, "camera")
    assert "service must be" in result


@pytest.mark.asyncio
async def test_ui_tree_explains_the_simulator_has_no_element_tree(
    monkeypatch, ax_ready, toolkit
):
    monkeypatch.setattr(
        mod,
        "list_windows",
        lambda: [
            {
                "owner": "Simulator",
                "pid": 700,
                "number": 3,
                "title": "iPhone 17 – iOS 26.5",
                "bounds": (700, 250, 400, 700),
            }
        ],
    )
    monkeypatch.setattr(
        mod.ax_tree, "snapshot", lambda *a, **k: pytest.fail("walked the tree")
    )

    result = await _raw(toolkit.ui_tree)(toolkit, "Simulator")
    assert "platform limit" in result
    assert "AXGroup" in result
    assert "700,250" in result
    assert "desktop_screenshot" in result


@pytest.mark.asyncio
async def test_simulator_note_does_not_need_accessibility(monkeypatch, toolkit):
    monkeypatch.setattr(mod.platform, "system", lambda: "Darwin")
    monkeypatch.setattr(mod, "_quartz", lambda: (object(), object()))
    monkeypatch.setattr(mod, "accessibility_trusted", lambda: False)
    monkeypatch.setattr(
        mod,
        "list_windows",
        lambda: [
            {
                "owner": "Simulator",
                "pid": 700,
                "number": 3,
                "title": "iPhone 17 – iOS 26.5",
                "bounds": (700, 250, 400, 700),
            }
        ],
    )
    monkeypatch.setattr(
        mod.ax_tree, "snapshot", lambda *a, **k: pytest.fail("walked the tree")
    )

    result = await _raw(toolkit.ui_tree)(toolkit, "Simulator")
    assert "platform limit" in result
    assert "Accessibility" not in result


@pytest.mark.asyncio
async def test_wait_for_returns_the_first_match(monkeypatch, ax_ready, toolkit):
    monkeypatch.setattr(mod.ax_tree, "snapshot", lambda *a, **k: ([_node()], ""))

    result = await _raw(toolkit.wait_for)(toolkit, "Save")
    assert "Found after" in result
    assert "AXButton" in result


@pytest.mark.asyncio
async def test_wait_for_times_out_with_the_last_read(monkeypatch, ax_ready, toolkit):
    monkeypatch.setattr(
        mod.ax_tree, "snapshot", lambda *a, **k: ([], "nothing yet")
    )

    result = await _raw(toolkit.wait_for)(toolkit, "Save", "", 1)
    assert "Timed out after" in result
    assert "nothing yet" in result


@pytest.mark.asyncio
async def test_find_elements_count_only_hands_out_no_ids(
    monkeypatch, ax_ready, toolkit
):
    monkeypatch.setattr(mod.ax_tree, "snapshot", lambda *a, **k: ([_node()], ""))

    result = await _raw(toolkit.find_elements)(toolkit, "Save", count_only=True)
    assert "1 element(s)" in result
    assert "s1e1" not in result


@pytest.mark.asyncio
async def test_scroll_element_prefers_ax_scroll_to_visible(
    monkeypatch, ax_ready, toolkit
):
    toolkit._remember_tree([_node()])
    performed = []
    monkeypatch.setattr(
        mod.ax_tree,
        "perform",
        lambda ref, action: performed.append(action) or 0,
    )

    result = await _raw(toolkit.scroll_element)(toolkit, "s1e1")
    assert performed == ["AXScrollToVisible"]
    assert "into view" in result


@pytest.mark.asyncio
async def test_scroll_element_falls_back_to_the_wheel(
    monkeypatch, ax_ready, toolkit
):
    toolkit._remember_tree([_node()])
    scrolled = []
    monkeypatch.setattr(
        mod.ax_tree, "perform", lambda ref, action: mod.ax_tree.ERR_UNSUPPORTED_ACTION
    )
    monkeypatch.setattr(
        mod, "_scroll", lambda x, y, vertical, horizontal: scrolled.append(vertical)
    )

    result = await _raw(toolkit.scroll_element)(toolkit, "s1e1")
    assert scrolled and scrolled[0] < 0
    assert "wheel was turned" in result


@pytest.mark.asyncio
async def test_window_action_lists_and_releases_window_refs(
    monkeypatch, ax_ready, toolkit
):
    entries = [
        {
            "ref": 99,
            "title": "Notes",
            "frame": (10, 20, 300, 200),
            "minimized": False,
        }
    ]
    released = []
    monkeypatch.setattr(mod.ax_tree, "windows", lambda pid: list(entries))
    monkeypatch.setattr(
        mod.ax_tree, "release_nodes", lambda rows: released.append(rows)
    )

    result = await _raw(toolkit.window_action)(toolkit, "list")
    assert "Notes" in result
    assert "300x200" in result
    assert released and released[0] == entries


@pytest.mark.asyncio
async def test_window_action_move_passes_only_the_axis_given(
    monkeypatch, ax_ready, toolkit
):
    entries = [
        {
            "ref": 99,
            "title": "Notes",
            "frame": (10, 20, 300, 200),
            "minimized": False,
        }
    ]
    captured = {}

    def fake_set_frame(ref, **kwargs):
        captured.update(kwargs)
        return 0

    monkeypatch.setattr(mod.ax_tree, "windows", lambda pid: list(entries))
    monkeypatch.setattr(mod.ax_tree, "set_frame", fake_set_frame)

    await _raw(toolkit.window_action)(toolkit, "move", "", 500)
    assert captured == {"x": 500, "y": None, "width": None, "height": None}


@pytest.mark.asyncio
async def test_window_action_minimizes(monkeypatch, ax_ready, toolkit):
    entries = [
        {
            "ref": 99,
            "title": "Notes",
            "frame": (10, 20, 300, 200),
            "minimized": False,
        }
    ]
    states = []
    monkeypatch.setattr(mod.ax_tree, "windows", lambda pid: list(entries))
    monkeypatch.setattr(
        mod.ax_tree,
        "set_minimized",
        lambda ref, minimized: states.append(minimized) or 0,
    )

    result = await _raw(toolkit.window_action)(toolkit, "minimize")
    assert states == [True]
    assert "Minimize done" in result


@pytest.mark.asyncio
async def test_window_action_rejects_an_unknown_action(trusted, toolkit):
    result = await _raw(toolkit.window_action)(toolkit, "rotate")
    assert "action must be one of" in result


@pytest.mark.asyncio
async def test_window_action_reports_an_app_with_no_windows(
    monkeypatch, ax_ready, toolkit
):
    monkeypatch.setattr(mod.ax_tree, "windows", lambda pid: [])

    result = await _raw(toolkit.window_action)(toolkit, "list")
    assert "no accessible windows" in result


@pytest.mark.asyncio
async def test_wait_for_reports_a_window_without_a_matching_element(
    monkeypatch, ax_ready, toolkit
):
    monkeypatch.setattr(mod.ax_tree, "snapshot", lambda *a, **k: ([], "nothing"))
    monkeypatch.setattr(
        mod,
        "list_windows",
        lambda: [
            {
                "owner": "Notes",
                "pid": 501,
                "number": 1,
                "title": "Notes - Saved",
                "bounds": None,
            }
        ],
    )

    result = await _raw(toolkit.wait_for)(toolkit, "Saved")
    assert "Found window" in result
    assert "no element matched" in result
