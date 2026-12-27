"""Keep provider implementations independent of the engine that selects them."""

import ast
import graphlib
import json
from pathlib import Path
import unittest


class ImportGraphTest(unittest.TestCase):
    def test_packaged_controller_includes_nested_sources(self):
        root = Path(__file__).resolve().parents[1]
        inventory = json.loads(
            (root.parent / "runner/engine-inventory.json").read_text()
        )
        registered = json.loads((root / "flow-providers.json").read_text())[
            "registeredSources"
        ]
        self.assertEqual(inventory, sorted(set(inventory)))
        self.assertTrue(set(registered) <= set(inventory))
        self.assertIn("verification/simulation_protocol.py", registered)
        self.assertFalse(any(name.startswith("optimization/") for name in registered))
        for path in root.rglob("*.py"):
            relative = path.relative_to(root)
            # Offline deck generation and qualification run from a source checkout.
            if relative.parts[0] not in {"tests", "platforms", "lvs"}:
                self.assertIn(relative.as_posix(), inventory)

    def test_engine_modules_are_acyclic_including_local_imports(self):
        root = Path(__file__).resolve().parents[1]
        files = {}
        for file in root.rglob("*.py"):
            parts = file.relative_to(root).with_suffix("").parts
            if parts[0] == "tests":
                continue
            name = ".".join(parts[:-1] if parts[-1] == "__init__" else parts)
            files[name] = file
        graph = graphlib.TopologicalSorter()
        for name, file in files.items():
            imports = set()
            for node in ast.walk(ast.parse(file.read_text(encoding="utf-8"))):
                if isinstance(node, ast.Import):
                    imports.update(alias.name for alias in node.names)
                elif isinstance(node, ast.ImportFrom):
                    module = node.module or ""
                    if node.level:
                        package = (
                            name
                            if file.name == "__init__.py"
                            else name.rpartition(".")[0]
                        )
                        prefix = package.split(".")[
                            : len(package.split(".")) - node.level + 1
                        ]
                        module = ".".join([*prefix, module]).strip(".")
                    imports.add(module)
                    imports.update(f"{module}.{alias.name}" for alias in node.names)
            # Importing a submodule also executes every package initializer.
            imports.update(
                key
                for key in files
                if key != name and any(dep.startswith(key + ".") for dep in imports)
            )
            graph.add(name, *sorted(imports & files.keys()))
        try:
            graph.prepare()
        except graphlib.CycleError as error:
            self.fail("Engine import cycle: " + " -> ".join(error.args[1]))
