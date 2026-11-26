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
# ========= Copyright 2025-2026 @ Eigent.ai All Rights Reserved. =========

"""The opt-in turn-end sweep of agent-written `.bak` copies."""

from types import SimpleNamespace

import pytest

from app.utils.file_utils import clear_turn_backups
from app.utils.scratch_files import is_agent_backup, reap_backups


def test_recognises_the_toolkit_backup_names():
    assert is_agent_backup("app.py.20261018_120000.bak")
    assert is_agent_backup("app.py.20261018_120000_1.bak")


def test_ignores_a_hand_named_backup():
    assert not is_agent_backup("notes.bak")
    assert not is_agent_backup("app.py.20261018_120000.bak.txt")


def test_reaps_backups_at_any_depth_and_leaves_source_alone(tmp_path):
    nested = tmp_path / "pkg" / "sub"
    nested.mkdir(parents=True)
    (tmp_path / "app.py.20261018_120000.bak").write_text("old\n")
    (nested / "mod.py.20261018_120001.bak").write_text("old\n")
    (nested / "mod.py").write_text("current\n")

    assert reap_backups(tmp_path) == 2
    assert sorted(p.name for p in tmp_path.rglob("*") if p.is_file()) == [
        "mod.py"
    ]


def test_keeps_a_hand_named_backup(tmp_path):
    (tmp_path / "notes.bak").write_text("mine\n")

    assert reap_backups(tmp_path) == 0
    assert (tmp_path / "notes.bak").exists()


def test_skips_vendored_trees(tmp_path):
    vendored = tmp_path / "node_modules" / "pkg"
    vendored.mkdir(parents=True)
    (vendored / "index.js.20261018_120000.bak").write_text("old\n")

    assert reap_backups(tmp_path) == 0
    assert (vendored / "index.js.20261018_120000.bak").exists()


def test_missing_root_is_a_no_op(tmp_path):
    assert reap_backups(tmp_path / "does-not-exist") == 0


def _options(enabled: bool | None) -> SimpleNamespace:
    toolkit_config = (
        None if enabled is None else {"cleanup": {"clear_backups": enabled}}
    )
    return SimpleNamespace(
        project_id="test-clear-turn-backups", toolkit_config=toolkit_config
    )


def _task_lock(root) -> SimpleNamespace:
    return SimpleNamespace(working_directory=str(root), new_folder_path=None)


@pytest.mark.asyncio
async def test_clear_turn_backups_is_off_by_default(tmp_path):
    (tmp_path / "app.py.20261018_120000.bak").write_text("old\n")

    assert await clear_turn_backups(_options(None), _task_lock(tmp_path)) == 0
    assert await clear_turn_backups(_options(False), _task_lock(tmp_path)) == 0
    assert (tmp_path / "app.py.20261018_120000.bak").exists()


@pytest.mark.asyncio
async def test_clear_turn_backups_sweeps_the_workspace_when_enabled(tmp_path):
    (tmp_path / "app.py.20261018_120000.bak").write_text("old\n")
    (tmp_path / "app.py").write_text("current\n")

    assert await clear_turn_backups(_options(True), _task_lock(tmp_path)) == 1
    assert sorted(p.name for p in tmp_path.iterdir()) == ["app.py"]
