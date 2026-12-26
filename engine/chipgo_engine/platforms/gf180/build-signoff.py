"""Build the locked GF180 signoff bundle from the documented upstream checkouts."""
import argparse
import gzip
import io
import re
import tarfile
from pathlib import Path


def standard_cell_cdl(source):
    models = {'nfet_05v0': 'nmos_5p0', 'pfet_05v0': 'pmos_5p0',
              'diode_nd2ps_06v0': 'np_6p0', 'diode_pd2nw_06v0': 'pn_6p0'}
    decks = sorted((source/'cells').glob('*/*.cdl'), key=lambda file: file.name)
    if len(decks) != 229 or len({file.name for file in decks}) != len(decks):
        raise ValueError('Unexpected GF180MCU 9-track CDL library')
    cells = []
    for deck in decks:
        lines = []
        for line in deck.read_text(encoding='utf-8').splitlines():
            if not line.lstrip().startswith('*') and not line.upper().startswith('.SUBCKT '):
                line = re.sub(r'\b(?:' + '|'.join(models) + r')\b', lambda match: models[match[0]], line)
                if re.match(r'^d[01] \S+ \S+ (?:np|pn)_', line, re.I):
                    diode = line.split()
                    if len(diode) != 7 or diode[6] != '$m=1':
                        raise ValueError('Unexpected antenna diode parameters')
                    line = ' '.join(diode[:4] + [f'A={diode[4]}', f'P={diode[5]}'])
            lines.append(line)
        cells.append('\n'.join(lines))
    return ('\n\n'.join(cells) + '\n').encode()


def bundle(rules, cells, output):
    klayout = rules/'rules/klayout'
    lvs = (klayout/'lvs/gf180mcu.lvs').read_text(encoding='utf-8')
    electrode = 'connect_global(sub  ,         substrate_name)'
    if lvs.count(electrode) != 1:
        raise ValueError('Unexpected GF180MCU substrate extraction rule')
    # The abstract substrate layer has no polygons. Real p+ taps connect it
    # through the contact and metal layers already extracted by the deck.
    lvs = lvs.replace(electrode, electrode + '\nconnect_global(ptap ,         substrate_name)')
    files = {
        'LICENSE': (rules/'LICENSE').read_bytes(),
        'drc/gf180mcu.drc': (klayout/'drc/gf180mcu.drc').read_bytes(),
        # Match the line endings of the original adapted, pinned deck.
        'lvs/gf180mcu.lvs': lvs.replace('\n', '\r\n').encode(),
        'cdl/gf180mcu_fd_sc_mcu9t5v0.cdl': standard_cell_cdl(cells),
    }
    with output.open('wb') as stream, gzip.GzipFile(filename='', fileobj=stream, mode='wb', mtime=0) as zipped:
        with tarfile.open(fileobj=zipped, mode='w') as tar:
            for name, content in sorted(files.items()):
                member = tarfile.TarInfo(name)
                member.size = len(content)
                tar.addfile(member, io.BytesIO(content))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('rules', type=Path)
    parser.add_argument('cells', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    bundle(args.rules, args.cells, args.output)
