"""Validate a generated LVS reference before launching the layout checker."""

import re
from pathlib import Path


def validate_reference(reference, libraries=(), *, allow_includes=True):
    definitions, references, visited = set(), {}, set()
    instances = 0

    def inspect(filename):
        file = Path(filename).resolve(strict=True)
        if file in visited:
            return
        visited.add(file)
        pending = ''
        number = 0

        def statement(line, line_number):
            nonlocal instances
            tokens = line.split()
            if not tokens or tokens[0].startswith('*'):
                return
            head = tokens[0].upper()
            if head == '.SUBCKT' and len(tokens) > 1:
                definitions.add(tokens[1].upper())
            elif head in ('.INCLUDE', '.INC'):
                if not allow_includes:
                    raise ValueError('Unexpected include in self-contained LVS reference')
                inspect(file.parent / line.split(None, 1)[1].strip().strip('"\''))
            elif head.startswith('X'):
                fields = re.split(r'\s+(?:PARAMS:|\S+\s*=|\$|;)', line, maxsplit=1, flags=re.IGNORECASE)[
                    0
                ].split()
                if len(fields) > 1:
                    instances += 1
                    cell = fields[-1].upper()
                    references.setdefault(cell, (file, line_number))

        with file.open(errors='replace') as stream:
            for index, raw in enumerate(stream, 1):
                line = raw.strip()
                if line.startswith('+'):
                    pending += ' ' + line[1:]
                else:
                    statement(pending, number)
                    pending, number = line, index
            statement(pending, number)

    for path in (reference, *libraries):
        inspect(path)
    missing = [(name, *location) for name, location in references.items() if name not in definitions]
    if missing:
        name, file, line = missing[0]
        raise ValueError(
            f'Undefined LVS subcircuit {name} at {file.name}:{line} ({len(missing)} unresolved references)'
        )
    return {'definitions': len(definitions), 'instances': instances}
