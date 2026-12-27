"""Conservative log facts; intermediate synthesis chatter is not final cell area."""
import re


def summarize(text):
    failure_lines=[]
    for line in text.splitlines():
        if line.startswith(('EDA_CGROUP_EVIDENCE=','EDA_CONTAINER_STATE=','EDA_RESOURCES=')):continue
        if re.search(r'(?i)(?:\bERROR:|\[ERROR\b|Assert.*failed|Assertion.*failed|out of memory|oom|SIGKILL|timed? ?out|\brc\s*[=:]\s*(?:-?[1-9]\d*|timeout)\b|returncode.*(?:124|137))',line):
            failure_lines.append(line[:600])
        elif re.search(r'\bERROR\s+\[|\[(?:ERROR )?(?:PPL|GPL|DRT)-\d+\]|pin_geometry_invalid|routing_stagnation',line):failure_lines.append(line[:600])
    # Yosys prints many partial module statistics. Return only the final block,
    # labelled as generic counts unless an actual mapped area is reported.
    blocks=list(re.finditer(r'(?m)^=== (.+) ===\s*$',text))
    final=text[blocks[-1].start():] if blocks else ''
    cells={}
    for count,name in re.findall(r'(?m)^\s*(\d+)\s+(\$\S+|[A-Z][A-Z0-9]*_X[1-9][0-9]*)\s*$',final):cells[name]=int(count)
    for name,count in re.findall(r'(?m)^\s*(\$\S+|[A-Z][A-Z0-9]*_X[1-9][0-9]*)\s+(\d+)\s*$',final):cells[name]=int(count)
    area=re.findall(r'Chip area for (?:top )?module[^:]*:\s*([0-9.]+)',final or text)
    unknown_area=sorted(set(x.lstrip('\\') for x in re.findall(r'Area for cell type\s+(\S+)\s+is unknown',final or text)))
    reported_area=float(area[-1]) if area else None
    categories=[]
    if 'PPL-0024' in text: categories.append('io_pin_capacity')
    if re.search(r'(?:Assert|Assertion).*failed',text,re.I): categories.append('tool_internal_assertion')
    if 'pin_geometry_invalid' in text:categories.append('pin_geometry_invalid')
    if 'io_pin_capacity:' in text and 'io_pin_capacity' not in categories:categories.append('io_pin_capacity')
    if 'GPL-0302' in text:categories.append('placement_density_infeasible')
    hints=[]
    if 'io_pin_capacity' in categories:
        hints.append('Pin capacity exceeded. Check pin count, tracks and die limits. Preserve every port.')
    if 'tool_internal_assertion' in categories:
        hints.append('An internal tool assertion cannot establish invalid RTL. Check pinned frontend compatibility and require a mapped gate regression.')
    return dict(errors=failure_lines[-8:],failure_categories=categories,repair_hints=hints,finalStatisticsModule=blocks[-1][1] if blocks else None,
                finalCellCounts=cells,cellCountMeaning='cell instances, not bit count or physical area',
                mappedArea=reported_area if not unknown_area else None,
                partialMappedArea=reported_area if unknown_area else None,
                unknownAreaCellTypes=unknown_area,
                caution='Timeout/OOM is a resource result, not proof of infeasibility. Intermediate created/removed cells are not retained cells. Missing metrics are unknown, not zero. Partial mapped area excludes cells with unknown area and is not total chip area.')
