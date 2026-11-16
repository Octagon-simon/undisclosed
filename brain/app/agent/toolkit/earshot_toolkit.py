# Copyright (c) 2026 Simon Ugorji
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0

"""Ears: judge, time and generate sound with earshot.

earshot (github.com/Leonxlnx/earshot, MIT) runs CLAP + AST on the CPU and turns
audio into something an agent can reason about: what a file sounds like, whether
it fits a description, where the best moments are, how a film's whole soundtrack
is shaped, and whether a sound is recorded or code-made. Its `sfx` and `kit`
commands render sound effects in pure DSP, with no models at all.

This toolkit shells out to an installed `earshot` CLI instead of importing it,
so torch and the model weights live in that tool environment and a machine
without earshot simply never sees the capability.
"""

import asyncio
import logging
import os
import re
import shutil
import subprocess
from pathlib import Path

from camel.toolkits import BaseToolkit, FunctionTool, RegisteredAgentToolkit
from camel.utils.tool_result import ToolResult

from app.agent.toolkit.abstract_toolkit import AbstractToolkit
from app.agent.toolkit.shot_vision import (
    agent_sees_images,
    describe_images,
    image_size,
    load_images,
)
from app.component.environment import env
from app.utils.listen.toolkit_listen import listen_toolkit

logger = logging.getLogger("earshot_toolkit")

_MAX_OUTPUT = 16000
#first use downloads ~1.1 GB of CLAP + AST weights, so analysis gets a long leash
_ANALYSIS_TIMEOUT = 900
_DSP_TIMEOUT = 300

_INSTALL_HINT = (
    'uv tool install --python 3.12 '
    '"earshot @ git+https://github.com/Leonxlnx/earshot"'
)

_SHEET_PROMPT = (
    "Describe this sound sheet for a model that cannot see images. The picture "
    "is an annotated soundtrack: a loudness and spectrogram strip over time "
    "with detected events, picture cuts and film frames. Report, with "
    "timestamps where they are visible: the overall arc, where events cluster "
    "or are missing, whether hits land on the cuts, any silent or overloaded "
    "stretch, and any visible rendering defect. Be specific and factual."
)

#the PyPI package named earshot is an unrelated voice-activity tool, so a
#binary found on PATH is only trusted after it answers the sfx subcommand
_PROBE_CACHE: dict[str, bool] = {}


def _safe_name(text: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "-", text).strip("-") or "audio"


def _looks_like_earshot(binary: str) -> bool:
    if binary in _PROBE_CACHE:
        return _PROBE_CACHE[binary]
    ok = False
    try:
        proc = subprocess.run(
            [binary, "sfx", "list"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=45,
        )
        ok = proc.returncode == 0
    except (OSError, subprocess.SubprocessError) as exc:
        logger.warning("earshot probe failed for %s: %s", binary, exc)
    _PROBE_CACHE[binary] = ok
    return ok


class EarshotToolkit(BaseToolkit, RegisteredAgentToolkit, AbstractToolkit):
    agent_name: str

    @classmethod
    def toolkit_name(cls) -> str:
        return "Audio Ears"

    @classmethod
    def resolve_binary(cls) -> str | None:
        override = os.environ.get("EARSHOT_BIN") or env("EARSHOT_BIN", "")
        if override:
            path = Path(override).expanduser()
            if path.is_file() and _looks_like_earshot(str(path)):
                return str(path)
            logger.warning("EARSHOT_BIN is not a usable earshot CLI: %s", path)

        home = Path.home()
        candidates = [
            home / ".undisclosed" / "bin" / "earshot",
            home / ".local" / "bin" / "earshot",
            home / ".local" / "share" / "uv" / "tools" / "earshot" / "bin" / "earshot",
            Path("/opt/homebrew/bin/earshot"),
            Path("/usr/local/bin/earshot"),
        ]
        for path in candidates:
            if path.is_file() and _looks_like_earshot(str(path)):
                return str(path)

        found = shutil.which("earshot")
        if found and _looks_like_earshot(found):
            return found
        return None

    @classmethod
    def available(cls) -> bool:
        return cls.resolve_binary() is not None

    @classmethod
    def install_hint(cls) -> str:
        return _INSTALL_HINT

    def __init__(
        self,
        api_task_id: str,
        agent_name: str = "Single Agent",
        working_directory: str | None = None,
        timeout: float | None = _ANALYSIS_TIMEOUT,
        out_dir: str | None = None,
        threads: int = 0,
        model_type: str | None = None,
        model_platform: str | None = None,
    ):
        BaseToolkit.__init__(self, timeout)
        RegisteredAgentToolkit.__init__(self)
        self.api_task_id = api_task_id
        self.agent_name = agent_name
        self.working_directory = working_directory or os.getcwd()
        self.model_type = model_type
        self.model_platform = model_platform
        self.threads = int(threads or env("EARSHOT_THREADS", "0") or 0)
        raw_out = out_dir or env("EARSHOT_OUT_DIR", "")
        self.out_dir = Path(
            raw_out or (Path.home() / ".undisclosed" / "tmp" / "earshot")
        ).expanduser()
        self._binary = self.resolve_binary()
        #one model-bearing process at a time: two would fight for the same cores
        self._sem = asyncio.Semaphore(1)

    # ------------------------------------------------------------------ tools

    def get_tools(self) -> list[FunctionTool]:
        return [
            FunctionTool(self.describe_audio),
            FunctionTool(self.match_audio),
            FunctionTool(self.find_moments),
            FunctionTool(self.audio_timeline),
            FunctionTool(self.critique_audio),
            FunctionTool(self.check_realness),
            FunctionTool(self.list_sfx),
            FunctionTool(self.render_sfx),
            FunctionTool(self.check_sfx),
            FunctionTool(self.init_kit),
            FunctionTool(self.render_kit),
            FunctionTool(self.sound_sheet),
        ]

    @listen_toolkit()
    async def describe_audio(
        self,
        path: str,
        start: float = 0,
        end: float = 0,
        top: int = 8,
        as_json: bool = False,
    ) -> str:
        r"""Describe what an audio or video file actually sounds like.

        Use this when you need words for a sound you cannot hear: "what is in
        this clip", "what does my trailer audio sound like", "which category is
        this hit". It returns calibrated tags per category plus measurements.
        For "does it fit this description" use `match_audio`; for a whole film
        over time use `audio_timeline`.

        Args:
            path (str): Audio file or video. Relative paths resolve against the
                workspace.
            start (float): Describe only from this time in seconds. 0 = start.
            end (float): Describe only up to this time in seconds. 0 = end.
            top (int): Tags per category. Default 8.
            as_json (bool): Return the full JSON result instead of the text
                report. Default False.
        """
        resolved = self._require(path)
        if isinstance(resolved, str):
            return resolved
        args = ["describe", str(resolved)]
        if start:
            args += ["--start", str(start)]
        if end:
            args += ["--end", str(end)]
        if top and top != 8:
            args += ["--top", str(top)]
        out = self._json_path(f"describe-{resolved.stem}")
        args += ["--out", str(out)]
        if as_json:
            args.append("--json")
        code, stdout, stderr = await self._run(args)
        return self._finish(code, stdout, stderr, out if as_json else None)

    @listen_toolkit()
    async def match_audio(
        self,
        path: str,
        description: str,
        alternatives: list[str] | None = None,
        start: float = 0,
        end: float = 0,
        as_json: bool = False,
    ) -> str:
        r"""Judge how well a sound matches a text description.

        The score is calibrated against a reference vocabulary, so it comes
        with a verdict rather than a bare cosine. Use it to check that a hit
        really reads as "a deep cinematic impact", or to choose between two
        candidate sounds with `alternatives`.

        Args:
            path (str): Audio file or video.
            description (str): The description to test, in plain words.
            alternatives (list[str] | None): Other descriptions for a forced
                choice against `description`.
            start (float): Judge only from this time in seconds. 0 = start.
            end (float): Judge only up to this time in seconds. 0 = end.
            as_json (bool): Return the full JSON result instead of the text
                report. Default False.
        """
        resolved = self._require(path)
        if isinstance(resolved, str):
            return resolved
        query = (description or "").strip()
        if not query:
            return "Error: description is empty; pass what the sound should be."
        args = ["match", str(resolved), query]
        picks = [alt.strip() for alt in (alternatives or []) if alt and alt.strip()]
        if picks:
            args += ["--alts", *picks]
        if start:
            args += ["--start", str(start)]
        if end:
            args += ["--end", str(end)]
        out = self._json_path(f"match-{resolved.stem}")
        args += ["--out", str(out)]
        if as_json:
            args.append("--json")
        code, stdout, stderr = await self._run(args)
        return self._finish(code, stdout, stderr, out if as_json else None)

    @listen_toolkit()
    async def find_moments(
        self,
        path: str,
        description: str,
        top: int = 5,
        start: float = 0,
        end: float = 0,
        as_json: bool = False,
    ) -> str:
        r"""Find the best moments for a description inside a long recording.

        Use this to pick a trim out of a long take: "the cleanest whoosh", "the
        loudest crowd moment", "where the glass breaks". Returns non-empty
        time ranges you can pass back as start/end to other tools.

        Args:
            path (str): Long audio file or video.
            description (str): What to look for, in plain words.
            top (int): Number of non-overlapping segments. Default 5.
            start (float): Search from this time in seconds. 0 = start.
            end (float): Search up to this time in seconds. 0 = end.
            as_json (bool): Return the full JSON result instead of the text
                report. Default False.
        """
        resolved = self._require(path)
        if isinstance(resolved, str):
            return resolved
        query = (description or "").strip()
        if not query:
            return "Error: description is empty; pass what to listen for."
        args = ["find", str(resolved), query, "--top", str(max(1, int(top or 5)))]
        if start:
            args += ["--start", str(start)]
        if end:
            args += ["--end", str(end)]
        out = self._json_path(f"find-{resolved.stem}")
        args += ["--out", str(out)]
        if as_json:
            args.append("--json")
        code, stdout, stderr = await self._run(args)
        return self._finish(code, stdout, stderr, out if as_json else None)

    @listen_toolkit()
    async def audio_timeline(
        self,
        file: str,
        video: str = "",
        cues: str = "",
        start: float = 0,
        end: float = 0,
        detail: str = "normal",
        as_json: bool = False,
    ) -> str:
        r"""Listen through a whole soundtrack or film and return its timeline.

        Gives events, sections, loudness, beats and sync against picture cuts.
        This is the review tool for a rendered video: it answers "is the sound
        on the cuts", "where is it dead", "does the ending land". Pass `cues`
        with your own edit points to check sync against them.

        Args:
            file (str): Soundtrack, or the video whose audio to analyse.
            video (str): Picture for cuts when `file` is a separate soundtrack.
            cues (str): Cue events: a JSON file, a JSON list, or comma-separated
                seconds such as "1.5,3.2,4.8".
            start (float): Zoom start in seconds. 0 = start.
            end (float): Zoom end in seconds. 0 = end.
            detail (str): "low" (fastest, 12 events, no AST), "normal"
                (default), or "high" (up to 96 events).
            as_json (bool): Return the full JSON result instead of the text
                report. Default False.
        """
        resolved = self._require(file)
        if isinstance(resolved, str):
            return resolved
        level = (detail or "normal").strip().lower()
        if level not in {"low", "normal", "high"}:
            level = "normal"
        args = ["timeline", str(resolved), "--detail", level]
        if video:
            other = self._require(video)
            if isinstance(other, str):
                return other
            args += ["--video", str(other)]
        if cues:
            args += ["--cues", str(cues)]
        if start:
            args += ["--from", str(start)]
        if end:
            args += ["--to", str(end)]
        out = self._json_path(f"timeline-{resolved.stem}")
        args += ["--out", str(out)]
        if as_json:
            args.append("--json")
        code, stdout, stderr = await self._run(args)
        return self._finish(code, stdout, stderr, out if as_json else None)

    @listen_toolkit()
    async def critique_audio(
        self,
        file: str,
        video: str = "",
        profile: str = "",
        fast: bool = False,
        as_json: bool = False,
    ) -> str:
        r"""Score a soundtrack against professional launch-film references.

        Returns status per metric with concrete fixes: loudness, true peak,
        arc, ending, music presence, onset density, sound on cuts, spectrum,
        stereo and realness. Use it before shipping a video or a sound design.

        Args:
            file (str): Soundtrack or video.
            video (str): The picture the soundtrack is for.
            profile (str): Profile JSON from `earshot profile`. Empty uses the
                bundled seven launch films.
            fast (bool): Skip the AudioSet (music / speech) and realness
                passes. Faster, less evidence.
            as_json (bool): Return the full JSON result instead of the text
                report. Default False.
        """
        resolved = self._require(file)
        if isinstance(resolved, str):
            return resolved
        args = ["critique", str(resolved)]
        if video:
            other = self._require(video)
            if isinstance(other, str):
                return other
            args += ["--video", str(other)]
        if profile:
            prof = self._require(profile)
            if isinstance(prof, str):
                return prof
            args += ["--profile", str(prof)]
        if fast:
            args.append("--fast")
        out = self._json_path(f"critique-{resolved.stem}")
        args += ["--out", str(out)]
        if as_json:
            args.append("--json")
        code, stdout, stderr = await self._run(args)
        return self._finish(code, stdout, stderr, out if as_json else None)

    @listen_toolkit()
    async def check_realness(
        self,
        paths: list[str],
        ast: bool = False,
        as_json: bool = False,
    ) -> str:
        r"""Judge whether sounds are real recordings or code-synthesized.

        Use it to catch a generative SFX bed that sounds cheap next to recorded
        foley, or to confirm a synthesized riser is convincing.

        Args:
            paths (list[str]): Files or folders (audio or video).
            ast (bool): Also run the AudioSet tagger for evidence. Slower.
            as_json (bool): Return the full JSON result instead of the text
                report. Default False.
        """
        targets = [str(item) for item in (paths or []) if str(item).strip()]
        if not targets:
            return "Error: pass at least one file or folder."
        resolved: list[str] = []
        for item in targets:
            found = self._require(item)
            if isinstance(found, str):
                return found
            resolved.append(str(found))
        args = ["realness", *resolved]
        if ast:
            args.append("--ast")
        out = self._json_path(f"realness-{Path(resolved[0]).stem}")
        args += ["--out", str(out)]
        if as_json:
            args.append("--json")
        code, stdout, stderr = await self._run(args)
        return self._finish(code, stdout, stderr, out if as_json else None)

    @listen_toolkit()
    async def list_sfx(self, category: str = "", kind: str = "") -> str:
        r"""List the shipped sound bank: ids, lengths, peak times and knobs.

        Call this before `render_sfx` when you do not know an exact sound id.
        Filter by category or cue kind to keep the list short.

        Args:
            category (str): One category, e.g. "whoosh_fast", "pro_impact",
                "typing_key", "pluck".
            kind (str): A cue kind or kit role, e.g. "whoosh", "hit", "key",
                "bell".
        """
        args = ["sfx", "list"]
        if category.strip():
            args += ["--category", category.strip()]
        if kind.strip():
            args += ["--kind", kind.strip()]
        code, stdout, stderr = await self._run(args, timeout=_DSP_TIMEOUT)
        return self._finish(code, stdout, stderr)

    @listen_toolkit()
    async def render_sfx(
        self,
        sound: str,
        output: str,
        seed: int = 0,
        duration: float = 0,
        apex: float = 0,
        pitch: str = "",
        weight: float = 0,
        peak: float = -1,
    ) -> str:
        r"""Render one sound of the shipped bank to a 24-bit WAV.

        Pure DSP: no models, no network, deterministic. Use it to put real
        sound under a video instead of shipping it silent, and vary takes with
        `seed`. `check_sfx` audits the result without models.

        Args:
            sound (str): Sound id from `list_sfx`, e.g. "whoosh_fast/crisp".
            output (str): WAV path to write. Relative paths resolve against the
                workspace.
            seed (int): Noise seed for a new take. 0 keeps the sound's own.
            duration (float): Exact length in seconds. 0 = the sound's own.
            apex (float): Seconds from the start to the loudest moment
                (whoosh family). 0 = the sound's own.
            pitch (str): Note name ("E5", "Eb6") or Hz.
            weight (float): Level relative to peak, 6 dB per doubling.
            peak (float): Sample peak in dBFS, 0 or less. Default -1.
        """
        wanted = (sound or "").strip()
        if not wanted:
            return "Error: pass a sound id from list_sfx."
        target = self._output_path(output, None)
        if target is None:
            return "Error: pass an output WAV path."
        target.parent.mkdir(parents=True, exist_ok=True)
        args = ["sfx", "render", wanted, "-o", str(target)]
        if seed:
            args += ["--seed", str(seed)]
        if duration:
            args += ["--dur", str(duration)]
        if apex:
            args += ["--apex", str(apex)]
        if pitch.strip():
            args += ["--pitch", pitch.strip()]
        if weight:
            args += ["--weight", str(weight)]
        if peak != -1:
            args += ["--peak", str(peak)]
        code, stdout, stderr = await self._run(args, timeout=_DSP_TIMEOUT)
        text = self._finish(code, stdout, stderr)
        if code == 0 and target.is_file():
            text = f"{text}\nWrote {target}".strip()
        return text

    @listen_toolkit()
    async def check_sfx(
        self,
        files: list[str],
        category: str = "",
        role: str = "",
    ) -> str:
        r"""Audit sound effects without models: clicks, clipping, tails, ring.

        Model-free and fast, so run it after rendering takes. It flags
        truncation, DC offset, a ringing tail, and a riser that stops on its
        peak. Pass `role` for kit context ("hit" and "land" expect stacked
        layers).

        Args:
            files (list[str]): WAV files to audit.
            category (str): Bank category, for context.
            role (str): Kit role, for context.
        """
        targets = [str(item) for item in (files or []) if str(item).strip()]
        if not targets:
            return "Error: pass at least one WAV file."
        resolved: list[str] = []
        for item in targets:
            found = self._require(item)
            if isinstance(found, str):
                return found
            resolved.append(str(found))
        args = ["sfx", "check", *resolved]
        if category.strip():
            args += ["--category", category.strip()]
        if role.strip():
            args += ["--role", role.strip()]
        code, stdout, stderr = await self._run(args, timeout=_DSP_TIMEOUT)
        return self._finish(code, stdout, stderr)

    @listen_toolkit()
    async def init_kit(
        self,
        preset: str = "calm",
        output: str = "",
        force: bool = False,
    ) -> str:
        r"""Write a preset sound-kit file for a film.

        The kit maps one bank sound per role (whoosh, hit, key, bell, riser)
        and drives `render_kit`. Presets: calm (text-led films), crisp,
        minimal, launch.

        Args:
            preset (str): "calm" (default), "crisp", "minimal" or "launch".
            output (str): Kit JSON path. Empty writes audio/kit.json in the
                workspace.
            force (bool): Overwrite an existing file.
        """
        target = self._output_path(
            output, Path(self.working_directory) / "audio" / "kit.json"
        )
        if target is None:
            return "Error: pass an output path."
        target.parent.mkdir(parents=True, exist_ok=True)
        args = ["kit", "init", "--preset", (preset or "calm").strip(), "-o", str(target)]
        if force:
            args.append("--force")
        code, stdout, stderr = await self._run(args, timeout=_DSP_TIMEOUT)
        return self._finish(code, stdout, stderr)

    @listen_toolkit()
    async def render_kit(
        self,
        kit: str,
        out: str,
        force: bool = False,
    ) -> str:
        r"""Render every take in a kit and write kit.lock.json.

        Pure DSP by default; cached per take. This is how a whole film gets its
        sound bed in seconds without loading a model.

        Args:
            kit (str): Kit JSON, usually from `init_kit`.
            out (str): Folder for the takes and kit.lock.json.
            force (bool): Render every take again instead of using the cache.
        """
        resolved = self._require(kit)
        if isinstance(resolved, str):
            return resolved
        folder = self._output_path(out, None)
        if folder is None:
            return "Error: pass an output folder."
        folder.mkdir(parents=True, exist_ok=True)
        args = ["kit", "render", str(resolved), "--out", str(folder)]
        if force:
            args.append("--force")
        code, stdout, stderr = await self._run(args, timeout=_ANALYSIS_TIMEOUT)
        return self._finish(code, stdout, stderr)

    @listen_toolkit()
    async def sound_sheet(
        self,
        file: str,
        out: str = "",
        video: str = "",
        width: int = 2000,
        read_image: bool = True,
    ) -> str | ToolResult:
        r"""Draw an annotated PNG of a soundtrack: events, cuts and frames.

        Use this when a picture is easier to read than a transcript: the sheet
        shows the loudness arc, where events sit, and whether they land on the
        edit. The image is attached to your context when your model can see
        images; a text-only model gets it described instead.

        Args:
            file (str): Soundtrack or video.
            out (str): PNG path. Empty writes to the app's earshot cache.
            video (str): Picture for frames and cuts when `file` is a separate
                soundtrack.
            width (int): Image width in px, 1000-2400. Default 2000.
            read_image (bool): Attach the image when your model accepts image
                input. Default True.
        """
        resolved = self._require(file)
        if isinstance(resolved, str):
            return resolved
        target = self._output_path(
            out, self.out_dir / f"{_safe_name(resolved.stem)}_sheet.png"
        )
        if target is None:
            return "Error: pass an output path."
        target.parent.mkdir(parents=True, exist_ok=True)
        args = ["sheet", str(resolved), "-o", str(target)]
        if video:
            other = self._require(video)
            if isinstance(other, str):
                return other
            args += ["--video", str(other)]
        if width and width != 2000:
            args += ["--width", str(max(1000, min(2400, int(width))))]
        code, stdout, stderr = await self._run(args)
        if code != 0:
            return self._finish(code, stdout, stderr)
        if not target.is_file() or target.stat().st_size == 0:
            return f"Error: earshot wrote no sheet for {resolved.name}."

        size = image_size(target)
        dims = f"{size[0]}x{size[1]}" if size else "unknown size"
        shot = {"path": str(target), "label": f"sound sheet for {resolved.name}"}
        lines = [f"Sound sheet: {target} ({dims})"]

        images: list[str] = []
        note: tuple[str, str] | None = None
        if read_image:
            if agent_sees_images(self._agent, self.model_type, self.model_platform):
                images = load_images([shot])
            else:
                note = await describe_images(
                    self._agent, [shot], prompt=_SHEET_PROMPT
                )

        if images:
            lines.append("Image attached to context: 1.")
        elif not read_image:
            lines.append(
                "No image attached (read_image=False). Open the path with "
                "read_image to view it."
            )
        elif note and note[1]:
            vision_model, description = note
            lines.append(
                f"No image attached: {self.model_type or 'the active model'} is "
                f"not known to accept image input, so {vision_model} read it:"
            )
            lines.append(description)
        else:
            lines.append(
                "No image attached and no image model described it. Open the "
                "path with read_image to view it."
            )

        text = "\n".join(lines)
        return ToolResult(text=text, images=images) if images else text

    # ----------------------------------------------------------------- helpers

    def _input_path(self, raw: str) -> Path:
        path = Path(str(raw)).expanduser()
        if not path.is_absolute():
            path = Path(self.working_directory) / path
        return path

    def _require(self, raw: str) -> Path | str:
        if not str(raw or "").strip():
            return "Error: pass a file path."
        path = self._input_path(raw)
        if not path.exists():
            return f"Error: no such file: {path}"
        return path

    def _output_path(self, raw: str, default: Path | None) -> Path | None:
        if not str(raw or "").strip():
            return default
        path = Path(str(raw)).expanduser()
        if not path.is_absolute():
            path = Path(self.working_directory) / path
        return path

    def _json_path(self, name: str) -> Path:
        self.out_dir.mkdir(parents=True, exist_ok=True)
        return self.out_dir / f"{_safe_name(name)}.json"

    async def _run(
        self, args: list[str], timeout: float = _ANALYSIS_TIMEOUT
    ) -> tuple[int, str, str]:
        binary = self._binary or self.resolve_binary()
        if not binary:
            return 127, "", (
                "earshot is not installed on this machine.\n"
                f"Install it once with:\n  {_INSTALL_HINT}\n"
                "then start a new chat so the capability is advertised."
            )
        cmd = [binary, *args]
        if self.threads:
            cmd[1:1] = ["--threads", str(self.threads)]
        async with self._sem:
            try:
                proc = await asyncio.create_subprocess_exec(
                    *cmd,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    cwd=str(self.working_directory),
                )
            except OSError as exc:
                return 127, "", f"cannot start {binary}: {exc}"
            try:
                out, err = await asyncio.wait_for(
                    proc.communicate(), timeout=timeout
                )
            except TimeoutError:
                proc.kill()
                await proc.wait()
                return 124, "", (
                    f"earshot {args[0]} timed out after {int(timeout)}s. "
                    "A long film can exceed this; run it on a shorter range "
                    "with start/end."
                )
        return (
            proc.returncode or 0,
            (out or b"").decode("utf-8", "replace"),
            (err or b"").decode("utf-8", "replace"),
        )

    def _finish(
        self, code: int, stdout: str, stderr: str, out_path: Path | None = None
    ) -> str:
        text = (stdout or "").strip()
        if code != 0:
            detail = (stderr or "").strip() or text or f"exit code {code}"
            return f"Error: earshot failed ({code}): {detail}"
        body = text or "(earshot returned no text)"
        if len(body) > _MAX_OUTPUT:
            body = body[:_MAX_OUTPUT] + (
                f"\n... (truncated, {len(text)} chars total)"
            )
        if out_path is not None and out_path.is_file():
            body += f"\nFull JSON: {out_path}"
        return body
