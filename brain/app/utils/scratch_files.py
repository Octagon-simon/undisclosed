# ========= Copyright 2026 Simon Ugorji. All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 Simon Ugorji. All Rights Reserved. =========

"""Editor/agent scratch files.

The file toolkit writes a timestamped ``name.<ts>.bak`` copy before every
in-place edit, and editors leave ``.orig``/``.rej``/``.swp`` siblings behind.
These are never part of the project. Every listing, search and generated-file
scan skips them, and the repo's ``.gitignore`` keeps them out of git, so by
default a backup can exist without the agent having to clean it up. The
``clear_backups`` opt-in sweeps them at turn end; see :func:`reap_backups`.
"""

import os
import re

SCRATCH_FILE_SUFFIXES: tuple[str, ...] = (
    ".bak",
    ".orig",
    ".rej",
    ".backup",
    ".old",
    "~",
)


def is_scratch_file(name: str) -> bool:
    """True when ``name`` is an editor/agent scratch artifact."""
    return name.lower().endswith(SCRATCH_FILE_SUFFIXES)


# names the file toolkit writes: ``<name>.<YYYYmmdd_HHMMSS>[_N].bak``
_AGENT_BACKUP_RE = re.compile(
    r"\.[0-9]{8}_[0-9]{6}(?:_[0-9]+)?\.bak$", re.IGNORECASE
)

# vendored trees never hold agent backups and dominate the walk cost
_SKIP_DIRS: frozenset[str] = frozenset(
    {
        ".git",
        ".hg",
        ".svn",
        ".next",
        ".mypy_cache",
        ".pytest_cache",
        ".venv",
        "__pycache__",
        "build",
        "dist",
        "node_modules",
        "venv",
    }
)


def is_agent_backup(name: str) -> bool:
    """True when ``name`` is a timestamped backup the file toolkit wrote."""
    return bool(_AGENT_BACKUP_RE.search(name))


def reap_backups(root: str | os.PathLike[str]) -> int:
    """Delete every timestamped backup under ``root``, return how many went.

    Only names this app produced match, so a hand-named ``notes.bak`` in the
    user's project is never touched. Unreadable entries are skipped rather
    than failing the turn.
    """
    removed = 0
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in _SKIP_DIRS]
        for name in filenames:
            if not is_agent_backup(name):
                continue
            try:
                os.unlink(os.path.join(dirpath, name))
            except OSError:
                continue
            removed += 1
    return removed
