"""Container entry point for pinned XML decks with a literal worker count."""
from collections import Counter
import hashlib
import json
import time
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

# All groups together must emit the same 129 categories as the pinned
# unmodified FreePDK45 deck, including categories with no violations.
FREEPDK45_CATEGORIES_SHA256 = '9992b9c4b5e0df97f8b7d4f63bdedcacbf8b806e86c4884f9a7619b07fcae47f'
GROUP_GENERATOR = 'ChipGO KLayout FreePDK45 rule groups'


def group_plan(grouped_deck, cpus, memory_mib, gds_bytes):
    if not grouped_deck or cpus < 4 or gds_bytes <= 512*1024:
        return 1,1
    # Reserve additional headroom for the whole-chip connectivity graph.
    per_group = 2048 + 24*((gds_bytes+1024**2-1)//1024**2)
    memory_slots = (memory_mib-2048)//per_group - 1
    count = 17 if gds_bytes >= 16*1024**2 else 2
    slots = min(count,cpus//2,memory_slots)
    return (count,slots) if slots >= 2 else (1,1)

def configure(deck, expected, threads):
    if hashlib.sha256(deck).hexdigest() != expected:
        raise ValueError('KLayout DRC deck differs from its pinned SHA-256')
    if not threads.isdecimal() or int(threads) < 1:
        raise ValueError('Invalid DRC thread count')
    updated, count = re.subn(rb'^threads\(4\)(?=\r?$)', b'threads('+threads.encode('ascii')+b')', deck, flags=re.M)
    if count != 1:
        raise ValueError('Expected one pinned KLayout thread setting')
    return updated


def file_hash(path):
    digest = hashlib.sha256()
    with open(path,'rb') as stream:
        for block in iter(lambda:stream.read(1024**2),b''):
            digest.update(block)
    return digest.hexdigest()


def outputs(body):
    return re.findall(r'^\s*[^#\s].*?\.output\("([^"]+)",\s*"([^"]+)"',body,re.M)


def split_rules(deck):
    """Only called on the locked FreePDK45 deck. Keep helpers and layer expressions intact."""
    original = ET.fromstring(deck).findtext('text')
    header, body = original.split('# FEOL checks',1)
    feol, body = body.split('end # FEOL',1)
    well,poly,active,implant,contact = re.split(r'^# (?:Poly|Active|Implant|Contact)$',
                                              feol.split('info("FEOL checks")',1)[1],flags=re.M)
    beol, rest = body.split('end # BEOL',1)
    grid, antenna = rest[rest.index('if OFFGRID'):].split('if ANTENNA',1)
    sections = re.split(r'^# ((?:metal|via)\d+)\s*$',beol,flags=re.M|re.I)
    layers = {key.lower():value for key,value in zip(sections[1::2],sections[2::2])}
    expression = 'cont.not(active.or(poly.or(metal1)))'
    line, = [row for row in contact.splitlines() if expression in row and '.output("CONTACT.3"' in row]
    gate = 'gate = poly & active\n'
    groups = {
        'antenna':gate+'if ANTENNA'+antenna,
        'metal1':layers.pop('metal1'),
        'active':'well = nwell.or(pwell)\n'+active,
        'contact3':line.replace(expression,'cont.not(metal1).not(poly).not(active)'),
        'contact':contact.replace(line,''),
        'poly':poly,
        'well-implant-grid':well+gate+implant+grid,
        'vias':'\n'.join(layers.pop(f'via{i}') for i in range(1,10)),
        **{f'metal{i}':layers[f'metal{i}'] for i in range(2,11)},
    }
    if Counter(outputs(original)) != Counter(rule for body in groups.values() for rule in outputs(body)):
        raise ValueError('DRC partition lost or duplicated a source rule')
    return header,groups


def make_jobs(deck, count):
    header,groups = split_rules(deck)
    if count == 2:
        metals = [key for key in groups if key.startswith('metal') or key == 'vias']
        groups = {'devices':'\n'.join(groups[k] for k in groups if k not in metals and k!='antenna')+'\n'+groups['antenna'],
                  'metals':'\n'.join(groups[k] for k in metals)}
    if len(groups) != count:
        raise ValueError('Unexpected number of DRC groups')
    jobs = {}
    for name,body in groups.items():
        used = set(re.findall(r'\b\w+\b',body))
        lines = []
        for line in header.splitlines():
            layer = re.match(r'^(\w+)\s*=\s*polygons\(',line)
            if not layer or layer[1] in used:
                lines.append(line)
        jobs[name] = ('\n'.join(lines)+'\n'+body,{category for category,_ in outputs(body)})
    return jobs


def marker_digest(items):
    # Include multiplicity, cell, geometry and all marker attributes; preserve repeats.
    digest = hashlib.sha256()
    for item in items:
        if not item.findtext('cell') or not item.findall('values/value'):
            raise ValueError('DRC marker lacks cell or geometry')
        digest.update(ET.canonicalize(ET.tostring(item),strip_text=True).encode()+b'\0')
    return digest.hexdigest()


def merge_reports(paths, destination, expected=None, top=None):
    def canonical(node):
        return ET.canonicalize(ET.tostring(node),strip_text=True)
    categories, cells, evidence = set(), {}, []
    tag_defs = {}
    merged = None
    for index,path in enumerate(paths):
        root = ET.parse(path).getroot()
        if top and (root.tag!='report-database' or root.findtext('description')!='FreePDK45 DRC runset'
                    or root.findtext('top-cell')!=top):
            raise ValueError('DRC group report identity differs')
        names = {c.findtext('name') for c in root.findall('categories/category')}
        if categories & names:
            raise ValueError('DRC rule category appeared in both groups')
        if expected is not None and names != expected[index]:
            raise ValueError('DRC group categories differ: '+str(path))
        categories.update(names)
        items = root.find('items')
        if any(item.findtext('category','').strip("'") not in names for item in items):
            raise ValueError('Unexpected DRC marker category')
        evidence.append((len(items),marker_digest(items)))
        if merged is None:
            merged = root
        else:
            for tag in ('description','top-cell'):
                if canonical(merged.find(tag)) != canonical(root.find(tag)):
                    raise ValueError('Incompatible DRC group metadata')
            merged.find('categories').extend(root.find('categories'))
            merged.find('items').extend(items)
        # KLayout defines named tags per report. Antenna marker values use
        # these names (e.g. [#ratio]); another group can legitimately use none.
        for tag in root.findall('tags/tag'):
            name = tag.findtext('name')
            if not name:
                raise ValueError('DRC tag definition has no name')
            definition = canonical(tag)
            if name in tag_defs and tag_defs[name][0] != definition:
                raise ValueError(f'Conflicting DRC tag definition: {name}')
            tag_defs.setdefault(name,(definition,tag))
        for cell in root.findall('cells/cell'):
            key = (cell.findtext('name'),cell.findtext('variant'))
            old = cells.get(key)
            if old is None:
                cells[key] = cell
                if root is not merged:
                    merged.find('cells').append(cell)
            else:
                if old.findtext('layout-name') != cell.findtext('layout-name'):
                    raise ValueError('DRC cell identity differs')
                refs = old.find('references')
                known = {canonical(ref) for ref in refs}
                refs.extend(ref for ref in cell.find('references') if canonical(ref) not in known)
    if hashlib.sha256('\n'.join(sorted(categories)).encode()).hexdigest() != FREEPDK45_CATEGORIES_SHA256:
        raise ValueError('Incomplete FreePDK45 rule category coverage')
    merged.find('tags')[:] = [node for _,node in tag_defs.values()]
    merged.find('generator').text = GROUP_GENERATOR
    target = Path(destination)
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        staged = Path(tmp)/target.name
        ET.ElementTree(merged).write(staged,encoding='utf-8',xml_declaration=True)
        del merged,root,items
        result = ET.parse(staged).find('items')
        offset = 0
        for size,digest in evidence:
            if marker_digest(result[offset:offset+size]) != digest:
                raise ValueError('Merged DRC marker geometry differs')
            offset += size
        if offset != len(result):
            raise ValueError('Unexpected merged marker count')
        staged.replace(target)
    return evidence


def grouped_run(folder, original, threads, args, count, slots):
    jobs = make_jobs(original,count)
    params = dict(arg.split('=',1) for arg in args if '=' in arg)
    target = Path(params['report_file'])
    gds = Path(params['in_gds'])
    digest = os.environ['CHIPGO_DRC_GDS_SHA256']
    if file_hash(gds) != digest:
        raise ValueError('Frozen GDS differs before DRC')
    if not 1 <= slots <= min(count,threads):
        raise ValueError('Invalid DRC concurrency')
    workers = threads//slots
    pending = iter(jobs)
    active, receipts = {}, {}
    try:
        while len(receipts) < count:
            while len(active) < slots:
                name = next(pending,None)
                if name is None:
                    break
                body,_ = jobs[name]
                script = folder/(name+'.drc')
                script.write_text(body.replace('threads(4)',f'threads({workers})'),encoding='utf8')
                report = folder/(name+'.lyrdb')
                options = ['report_file='+str(report) if a.startswith('report_file=') else a for a in args]
                print(f'ChipGO DRC starting {name}, threads={workers}',flush=True)
                proc = subprocess.Popen(['klayout','-b','-r',str(script),*options],
                                        env={**os.environ,'OMP_NUM_THREADS':str(workers)})
                active[name] = (proc,time.monotonic())
            for name,(proc,start) in list(active.items()):
                status = proc.poll()
                if status is None:
                    continue
                if status != 0:
                    raise RuntimeError(f'KLayout DRC group {name} failed (exit {status})')
                receipts[name] = dict(seconds=round(time.monotonic()-start,3),
                                      script_sha256=file_hash(folder/(name+'.drc')),
                                      report_sha256=file_hash(folder/(name+'.lyrdb')))
                print('ChipGO DRC completed '+name,flush=True)
                del active[name]
            if active:
                time.sleep(.1)
    finally:
        for proc,_ in active.values():
            if proc.poll() is None:
                proc.kill()
            proc.wait()
    if file_hash(gds) != digest:
        raise ValueError('Frozen GDS changed during DRC')
    provenance = dict(gds_sha256=digest,source_deck_sha256=hashlib.sha256(original).hexdigest(),
                      top=os.environ['CHIPGO_DRC_TOP'],threads_per_group=workers,
                      max_concurrent_groups=slots,groups=receipts)
    (folder/'group-inputs.json').write_text(json.dumps(provenance),encoding='utf8')
    markers = merge_reports([folder/(n+'.lyrdb') for n in jobs],target,
                            [row[1] for row in jobs.values()],os.environ['CHIPGO_DRC_TOP'])
    for name,(n,signature) in zip(jobs,markers):
        receipts[name].update(items=n,markers_sha256=signature,categories=sorted(jobs[name][1]))
    target.with_name('drc-groups.json').write_text(json.dumps(dict(provenance,report_sha256=file_hash(target))),encoding='utf8')


def well_script(original):
    body, _ = make_jobs(original, 17)['well-implant-grid']
    rule, = [line for line in body.splitlines() if line.startswith('well.separation(well, 200.nm, euclidian).output("WELL.4",')]
    prefix = body.split('nwell.and(pwell).output', 1)[0]
    if prefix.count('\ndeep\n') != 1 or 'well = nwell.or(pwell)' not in prefix or outputs(prefix):
        raise ValueError('Unexpected FreePDK45 WELL.4 definition')
    # No other rule runs under the modified polygon decomposition settings.
    return prefix.replace('\ndeep\n', '\ndeep\nself.max_vertex_count = 0\nself.max_area_ratio = 0\n') + rule + '\n'


def review_wells(deck, expected, gds, digest, top, folder):
    original = Path(deck).read_bytes()
    if hashlib.sha256(original).hexdigest() != expected or file_hash(gds) != digest:
        raise ValueError('Unexpected rule deck or GDS before WELL.4 review')
    script = folder/'well-unsplit.drc'
    script.write_text(well_script(original))
    for name, args in [
        (script, ['-rd', 'report_file='+str(folder/'well-unsplit.lyrdb')]),
        (Path(__file__).with_name('well_geometry.py'),
         ['-rd', 'geometry_file='+str(folder/'well-geometry.json'), '-rd', 'expected_top='+top]),
    ]:
        subprocess.run(['klayout', '-b', '-r', str(name), '-rd', 'in_gds='+gds, *args], check=True)
        if file_hash(gds) != digest:
            raise ValueError('GDS changed during WELL.4 review')
    (folder/'well-review.json').write_text(json.dumps(dict(
        top=top, gds_sha256=digest, source_deck_sha256=expected, script_sha256=file_hash(script),
        report_sha256=file_hash(folder/'well-unsplit.lyrdb'), geometry_sha256=file_hash(folder/'well-geometry.json'))))


def well_review_result(folder, top, digest, deck_hash):
    """Retain all unrelated native results. Never waive a rule on a missing or partial check."""
    native = ET.parse(folder/'drc.lyrdb')
    names = [node.findtext('name') for node in native.findall('categories/category')]
    if (native.getroot().tag != 'report-database' or native.find('generator') is None
            or len(native.findall('items')) != 1 or native.findtext('top-cell') != top or native.findtext('description') != 'FreePDK45 DRC runset'
            or hashlib.sha256('\n'.join(sorted(names)).encode()).hexdigest() != FREEPDK45_CATEGORIES_SHA256):
        raise ValueError('Incomplete native DRC coverage')
    markers = native.findall('items/item')
    marker_digest(markers)
    if len(markers) != len(native.find('items')):
        raise ValueError('Unexpected native DRC marker structure')
    counts = Counter(item.findtext('category','') for item in markers)
    keys = [key for key in counts if key.strip("'") == 'WELL.4']
    if not keys or any(key.strip("'") not in names for key in counts):
        raise ValueError('Unexpected native marker category')
    report = folder/'well-unsplit.lyrdb'
    geometry = folder/'well-geometry.json'
    receipt = json.loads((folder/'well-review.json').read_text())
    if receipt != dict(top=top, gds_sha256=digest, source_deck_sha256=deck_hash,
                       script_sha256=file_hash(folder/'well-unsplit.drc'),
                       report_sha256=file_hash(report), geometry_sha256=file_hash(geometry)):
        raise ValueError('WELL.4 evidence identity mismatch')
    review = ET.parse(report).getroot()
    if (review.tag != 'report-database' or review.findtext('top-cell') != top
            or review.findtext('description') != 'FreePDK45 DRC runset' or len(review.findall('items')) != 1
            or [c.findtext('name') for c in review.findall('categories/category')] != ['WELL.4']):
        raise ValueError('Invalid isolated WELL.4 report')
    flat = json.loads(geometry.read_text())
    if (flat['top'] != top or flat['limit_nm'] != 200 or not (0 < flat['dbu_um'] <= 0.2)
            or any(type(flat[key]) is not int or flat[key] < 0 for key in ('separation','width'))
            or flat['merged_polygons'] <= 0
            or any(flat['layer_counts'][key] <= 0 for key in ('2', '3'))):
        raise ValueError('Incomplete flat well geometry')
    clean = len(review.find('items')) == 0 and flat['separation'] == flat['width'] == 0
    summary = dict(receipt, native_report_sha256=file_hash(folder/'drc.lyrdb'),
                   native_categories=len(names), native_markers=sum(counts[key] for key in keys),
                   unsplit_markers=len(review.find('items')), geometry=flat,
                   status='PASS_VERIFIED' if clean else 'FAIL')
    if clean:
        # Produce a separate effective database. Keep the complete native database intact.
        items = native.find('items')
        items[:] = [item for item in markers if item.findtext('category') not in keys]
        native.find('generator').text = 'ChipGO FreePDK45 verified WELL.4 review'
        native.write(folder/'drc-reviewed.lyrdb', encoding='utf-8', xml_declaration=True)
        for key in keys:
            del counts[key]
    return dict(counts), summary


if __name__ == '__main__':
    if sys.argv[1] == '--review-wells':
        review_wells(*sys.argv[2:-1], Path(sys.argv[-1]))
        sys.exit(0)
    source, expected, *args = sys.argv[1:]
    threads = os.environ['EDA_BUILD_JOBS']
    original = Path(source).read_bytes()
    deck = configure(original, expected, threads)
    count = int(os.environ.get('CHIPGO_DRC_GROUPS','1'))
    if count > 1:
        report, = [arg.split('=',1)[1] for arg in args if arg.startswith('report_file=')]
        folder = Path(tempfile.mkdtemp(prefix='drc-parts-',dir=Path(report).parent))
        folder.chmod(0o755)
        print('KLayout group evidence: '+str(folder),flush=True)
        grouped_run(folder,original,int(threads),args,count,int(os.environ['CHIPGO_DRC_SLOTS']))
        try:
            shutil.rmtree(folder)
        except OSError as error:
            print(f'Completed DRC; intermediate files retained: {error}',file=sys.stderr)
        sys.exit(0)
    with tempfile.NamedTemporaryFile(suffix='.lydrc', delete=False) as out:
        out.write(deck)
    print(f'ChipGO KLayout DRC threads={threads} source_sha256={expected}', flush=True)
    os.execvp('klayout',['klayout','-b','-r',out.name,*args])
