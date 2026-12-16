"""Use the same JSON resources in a checkout, sdist, and installed wheel."""

from pathlib import Path

from hatchling.builders.hooks.plugin.interface import BuildHookInterface


class SharedDataHook(BuildHookInterface):
    def initialize(self, version, build_data):
        root = Path(self.root)
        shared = root / "shared"
        if not shared.is_dir():
            shared = root.parent / "shared"
        target = "shared" if self.target_name == "sdist" else "pansub/shared"
        for name in ("models.json", "prompts.json", "common-english.json"):
            build_data["force_include"][str(shared / name)] = f"{target}/{name}"
