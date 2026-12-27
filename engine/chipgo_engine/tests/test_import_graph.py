"""Keep provider implementations independent of the engine that selects them."""

import ast
import graphlib
from pathlib import Path
import unittest


class ImportGraphTest(unittest.TestCase):
    def test_engine_modules_are_acyclic_including_local_imports(self):
        files = {file.stem: file for file in Path(__file__).resolve().parents[1].glob('*.py')}
        graph = graphlib.TopologicalSorter()
        for name, file in files.items():
            imports = set()
            for node in ast.walk(ast.parse(file.read_text(encoding='utf-8'))):
                if isinstance(node, ast.Import):
                    imports.update(alias.name for alias in node.names)
                elif isinstance(node, ast.ImportFrom):
                    imports.add(node.module)
            graph.add(name, *sorted(imports & files.keys()))
        try:
            graph.prepare()
        except graphlib.CycleError as error:
            self.fail('Engine import cycle: ' + ' -> '.join(error.args[1]))
