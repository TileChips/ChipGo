"""Reject known unsupported literal Tcl before admission. Never evaluate it."""

import re

from common import ORFS_PLATFORMS
from repair_policy import CONTRACT


RULES = CONTRACT['tclPreflight']
SCRIPT = re.compile(r'^\s*(?:::)?(?:proc|if|expr|foreach|for|while|catch|try|switch|eval|uplevel|namespace|time|apply|lmap|dict)\s')


def _commands(text):
    # Split literal commands, including nested scripts and [substitutions].
    # Never combine flags from distinct commands or interpret logged examples.
    text = re.sub(r'\\\r?\n[ \t]*', ' ', text.lstrip('\ufeff'))
    stack, command, quoted, literal, comment = [], '', False, 0, False
    for match in re.finditer(r'\\.|[^\\{};\n\[\]"#]+|.', text + '\n', re.S):
        token = match[0]
        if comment:
            comment = token != '\n'
        elif literal:
            literal += (token == '{') - (token == '}')
            command += token
        elif token == '#' and not command.strip():
            comment = True
        elif token == '"':
            quoted = not quoted
            command += token
        elif token == '[' or (not quoted and token == '{' and SCRIPT.match(command)):
            stack.append((command, quoted, ']' if token == '[' else '}'))
            command, quoted = '', False
        elif not quoted and (token in (';', '\n') or stack and token == stack[-1][2]):
            words = command.split()
            if words and words[0] in ('log_cmd', 'tailcall', 'eval'):
                words = words[1:]
            if words:
                yield words[0].removeprefix('::'), words[1:]
            command = ''
            if stack and token == stack[-1][2]:
                command, quoted, _ = stack.pop()
                command += '{}'
        else:
            if not quoted and token == '{':
                literal = 1
            command += token


def validate_tcl(text, platform, field):
    isolation = ORFS_PLATFORMS[platform]['capabilities']['antennaRepairMode'] == 'buffer_isolation'
    prefix = f'TCL_PREFLIGHT: {field}: '
    for command, args in _commands(text):
        if command == 'dbGet':
            raise ValueError(prefix + 'dbGet requires Innovus. Use OpenDB via ord::get_db_block.')
        if command in ('puts', 'error', 'utl::info', 'utl::warn', 'utl::error'):
            continue
        if isolation and (command in ('repair_antennas', 'ANTENNA_X1') or
                          any(re.search(r'\bANTENNA_X1\b', word) for word in args)):
            raise ValueError(prefix + 'repair_antennas / ANTENNA_X1 cannot repair this platform. '
                             'Use ANTENNA_BUFFER_PORTS, ANTENNA_BUFFER_MACRO_OUTPUTS or ANTENNA_BUFFER_MACRO_TIES.')
        flags = {word.strip('"{}') for word in args}
        for code, choices in RULES['exclusive'].get(command, {}).items():
            conflict = flags.intersection(choices)
            if len(conflict) > 1:
                raise ValueError(prefix + f'{code} {command}: mutually exclusive ' + ', '.join(sorted(conflict)))
        if command == 'pdngen':
            flags.intersection_update([*RULES['alone'], *RULES['otherFlags']])
            for flag, code in RULES['alone'].items():
                if flag in flags and len(flags) > 1:
                    raise ValueError(prefix + f'{code} {command}: {flag} must be the only flag')
