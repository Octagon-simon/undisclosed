# Copyright (c) 2026 Simon Ugorji
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0

import io
from pathlib import Path

import pytest
from PIL import Image

import app.agent.toolkit.earshot_toolkit as earshot_module
from app.agent.toolkit.earshot_toolkit import EarshotToolkit

_buf = io.BytesIO()
Image.new("RGB", (4, 4), (255, 255, 255)).save(_buf, "PNG")
PNG = _buf.getvalue()


class _Lock:
    async def put_queue(self, data):
        return None


@pytest.fixture(autouse=True)
def stub_task_lock(monkeypatch):
    import app.utils.listen.toolkit_listen as toolkit_listen

    monkeypatch.setattr(toolkit_listen, "get_task_lock", lambda _tid: _Lock())


@pytest.fixture
def toolkit(tmp_path):
    tk = EarshotToolkit(
        "task-1",
        working_directory=str(tmp_path),
        out_dir=str(tmp_path / "ears"),
        model_type="gpt-4o",
    )
    tk._binary = str(tmp_path / "earshot")
    return tk


def _fake_run(calls, stdout="earshot says ok", code=0, stderr=""):
    async def run(_self, args, timeout=None):
        calls.append(args)
        if "--out" in args:
            target = Path(args[args.index("--out") + 1])
            if target.suffix == ".json":
                target.write_text("{}")
        if "-o" in args:
            Path(args[args.index("-o") + 1]).write_bytes(PNG)
        return code, stdout, stderr

    return run


@pytest.mark.unit
def test_toolkit_name_and_tool_surface(toolkit):
    assert EarshotToolkit.toolkit_name() == "Audio Ears"
    assert [t.get_function_name() for t in toolkit.get_tools()] == [
        "describe_audio",
        "match_audio",
        "find_moments",
        "audio_timeline",
        "critique_audio",
        "check_realness",
        "list_sfx",
        "render_sfx",
        "check_sfx",
        "init_kit",
        "render_kit",
        "sound_sheet",
    ]


@pytest.mark.unit
def test_resolve_binary_honors_env_override(monkeypatch, tmp_path):
    binary = tmp_path / "custom-earshot"
    binary.write_text("#!/bin/sh\n")
    monkeypatch.setenv("EARSHOT_BIN", str(binary))
    monkeypatch.setattr(earshot_module, "_looks_like_earshot", lambda _p: True)
    assert EarshotToolkit.resolve_binary() == str(binary)


@pytest.mark.unit
def test_resolve_binary_rejects_a_different_earshot(monkeypatch):
    monkeypatch.delenv("EARSHOT_BIN", raising=False)
    monkeypatch.setattr(earshot_module, "_looks_like_earshot", lambda _p: False)
    assert EarshotToolkit.resolve_binary() is None
    assert EarshotToolkit.available() is False


@pytest.mark.unit
@pytest.mark.asyncio
async def test_missing_binary_returns_install_hint(
    monkeypatch, toolkit, tmp_path
):
    monkeypatch.setattr(earshot_module, "_looks_like_earshot", lambda _p: False)
    (tmp_path / "x.wav").write_bytes(b"RIFF")
    toolkit._binary = None
    result = await toolkit.describe_audio("x.wav")
    assert "uv tool install" in result
    assert "not installed" in result


@pytest.mark.unit
@pytest.mark.asyncio
async def test_describe_builds_cli_args(monkeypatch, toolkit, tmp_path):
    calls = []
    monkeypatch.setattr(EarshotToolkit, "_run", _fake_run(calls))
    audio = tmp_path / "hit.wav"
    audio.write_bytes(b"RIFF")

    result = await toolkit.describe_audio("hit.wav", start=1.5, end=3.0)

    assert calls == [
        [
            "describe",
            str(audio),
            "--start",
            "1.5",
            "--end",
            "3.0",
            "--out",
            str(toolkit.out_dir / "describe-hit.json"),
        ]
    ]
    assert "earshot says ok" in result


@pytest.mark.unit
@pytest.mark.asyncio
async def test_missing_file_never_runs(monkeypatch, toolkit):
    calls = []
    monkeypatch.setattr(EarshotToolkit, "_run", _fake_run(calls))
    result = await toolkit.describe_audio("nope.wav")
    assert result.startswith("Error: no such file")
    assert calls == []


@pytest.mark.unit
@pytest.mark.asyncio
async def test_match_passes_alternatives(monkeypatch, toolkit, tmp_path):
    calls = []
    monkeypatch.setattr(EarshotToolkit, "_run", _fake_run(calls))
    audio = tmp_path / "hit.wav"
    audio.write_bytes(b"RIFF")

    await toolkit.match_audio(
        "hit.wav", "a deep cinematic impact", ["a soft tap", "a glass break"]
    )

    assert calls[0][:3] == ["match", str(audio), "a deep cinematic impact"]
    assert calls[0][3:6] == ["--alts", "a soft tap", "a glass break"]


@pytest.mark.unit
@pytest.mark.asyncio
async def test_render_sfx_reports_the_written_file(
    monkeypatch, toolkit, tmp_path
):
    calls = []
    monkeypatch.setattr(EarshotToolkit, "_run", _fake_run(calls))

    result = await toolkit.render_sfx(
        "whoosh_fast/crisp", "audio/whoosh.wav", apex=0.25
    )

    target = tmp_path / "audio" / "whoosh.wav"
    assert calls[0] == [
        "sfx",
        "render",
        "whoosh_fast/crisp",
        "-o",
        str(target),
        "--apex",
        "0.25",
    ]
    assert str(target) in result


@pytest.mark.unit
@pytest.mark.asyncio
async def test_errors_carry_stderr(monkeypatch, toolkit, tmp_path):
    calls = []
    monkeypatch.setattr(
        EarshotToolkit,
        "_run",
        _fake_run(calls, stdout="", code=1, stderr="earshot describe: error: bad wav"),
    )
    (tmp_path / "hit.wav").write_bytes(b"RIFF")

    result = await toolkit.describe_audio("hit.wav")

    assert "earshot failed (1)" in result
    assert "bad wav" in result


@pytest.mark.unit
@pytest.mark.asyncio
async def test_sound_sheet_attaches_the_image(
    monkeypatch, toolkit, tmp_path
):
    calls = []
    monkeypatch.setattr(EarshotToolkit, "_run", _fake_run(calls))
    (tmp_path / "film.mov").write_bytes(b"0")

    result = await toolkit.sound_sheet("film.mov")

    assert calls[0][0] == "sheet"
    assert result.images
    assert str(toolkit.out_dir / "film_sheet.png") in result.text


@pytest.mark.unit
@pytest.mark.asyncio
async def test_sound_sheet_can_skip_the_image(monkeypatch, toolkit, tmp_path):
    monkeypatch.setattr(EarshotToolkit, "_run", _fake_run([]))
    (tmp_path / "film.mov").write_bytes(b"0")

    result = await toolkit.sound_sheet("film.mov", read_image=False)

    assert isinstance(result, str)
    assert "read_image=False" in result


@pytest.mark.unit
@pytest.mark.asyncio
async def test_find_timeline_critique_and_realness_build_args(
    monkeypatch, toolkit, tmp_path
):
    calls = []
    monkeypatch.setattr(EarshotToolkit, "_run", _fake_run(calls))
    for name in ("a.wav", "a.mov", "profile.json"):
        (tmp_path / name).write_bytes(b"0")

    await toolkit.find_moments("a.wav", "the glass breaks", top=3, start=1, end=9)
    await toolkit.audio_timeline(
        "a.wav", video="a.mov", cues="1.0,2.0", start=0.5, end=4, detail="high"
    )
    await toolkit.critique_audio("a.wav", profile="profile.json", fast=True)
    await toolkit.check_realness(["a.wav"], ast=True)

    find, timeline, critique, realness = calls
    assert find[:3] == ["find", str(tmp_path / "a.wav"), "the glass breaks"]
    assert find[3:] == ["--top", "3", "--start", "1", "--end", "9", "--out", find[-1]]
    assert timeline[:2] == ["timeline", str(tmp_path / "a.wav")]
    assert timeline[2:] == [
        "--detail", "high",
        "--video", str(tmp_path / "a.mov"),
        "--cues", "1.0,2.0",
        "--from", "0.5",
        "--to", "4",
        "--out", timeline[-1],
    ]
    assert critique[:2] == ["critique", str(tmp_path / "a.wav")]
    assert "--profile" in critique and "--fast" in critique
    assert realness[:2] == ["realness", str(tmp_path / "a.wav")]
    assert "--ast" in realness


@pytest.mark.unit
@pytest.mark.asyncio
async def test_list_and_check_sfx_pass_filters(monkeypatch, toolkit, tmp_path):
    calls = []
    monkeypatch.setattr(EarshotToolkit, "_run", _fake_run(calls))
    (tmp_path / "take.wav").write_bytes(b"RIFF")

    await toolkit.list_sfx(category="click", kind="key")
    await toolkit.check_sfx(["take.wav"], category="click", role="key")

    assert calls[0] == [
        "sfx", "list", "--category", "click", "--kind", "key"
    ]
    assert calls[1] == [
        "sfx", "check", str(tmp_path / "take.wav"),
        "--category", "click", "--role", "key",
    ]


@pytest.mark.unit
@pytest.mark.asyncio
async def test_kit_commands(monkeypatch, toolkit, tmp_path):
    calls = []
    monkeypatch.setattr(EarshotToolkit, "_run", _fake_run(calls))

    await toolkit.init_kit("crisp", "audio/kit.json", force=True)
    await toolkit.render_kit("audio/kit.json", "audio/takes")

    init, render = calls
    assert init == [
        "kit", "init", "--preset", "crisp",
        "-o", str(tmp_path / "audio" / "kit.json"), "--force",
    ]
    assert render == [
        "kit", "render", str(tmp_path / "audio" / "kit.json"),
        "--out", str(tmp_path / "audio" / "takes"),
    ]


@pytest.mark.unit
@pytest.mark.asyncio
async def test_as_json_returns_full_result_and_json_path(
    monkeypatch, toolkit, tmp_path
):
    calls = []
    monkeypatch.setattr(EarshotToolkit, "_run", _fake_run(calls))
    (tmp_path / "a.wav").write_bytes(b"RIFF")

    result = await toolkit.describe_audio("a.wav", as_json=True)

    assert calls[0][-1] == "--json"
    assert "Full JSON:" in result
    assert str(toolkit.out_dir / "describe-a.json") in result
