"""Build ChipGO variants from chipgo-mark.svg and chipgo-wordmark.svg.

Run python docs/brand/chipgo/build.py for SVGs. Add --preview for the PNG
specimen (requires resvg-py). Nothing is written to the desktop client.
"""

from copy import deepcopy
from pathlib import Path
import sys
import xml.etree.ElementTree as ET


ROOT = Path(__file__).resolve().parent
SVG = "http://www.w3.org/2000/svg"
ET.register_namespace("", SVG)
INK = "#101624"
ON_DARK = {
    INK: "#FFFFFF",
    "#09BCDF": "#35D4EF",
    "#098CFA": "#36D7FF",
    "#365BFA": "#668DFF",
    "#853DF2": "#B181FF",
}


def canvas(width, height):
    svg = ET.Element(f"{{{SVG}}}svg", width=str(width), height=str(height),
                     viewBox=f"0 0 {width} {height}", role="img")
    ET.SubElement(svg, "title").text = "ChipGO"
    return svg


def place(parent, artwork, transform):
    group = ET.SubElement(parent, "g", transform=transform)
    group.extend(deepcopy(child) for child in artwork if child.tag != f"{{{SVG}}}title")


def recolor(artwork, palette):
    copy = deepcopy(artwork)
    for node in copy.iter():
        for key in ("fill", "stop-color"):
            if node.get(key) in palette:
                node.set(key, palette[node.get(key)])
    return copy


def single_color_mark(mark):
    mono = canvas(960, 960)
    mono.set("viewBox", mark.get("viewBox"))
    for part in ("c", "crossbar"):
        ET.SubElement(mono, "path", d=mark.find(f".//*[@id='{part}']").get("d"), fill=INK)
    return mono


def lockup(mark, word):
    result = canvas(700, 148)
    place(result, mark, "translate(74 72) scale(.15) translate(-603 -640)")
    place(result, word, "translate(170 10)")
    return result


def app_icon(mark):
    result = canvas(1280, 1280)
    ET.SubElement(result, "rect", x="40", y="40", width="1200", height="1200",
                  rx="264", fill="white")
    # Keep the original desktop tile and its optical alignment.
    place(result, mark, "translate(109.470140780 76.8) scale(.88)")
    return result


def write(name, svg):
    ET.indent(svg)
    (ROOT / f"chipgo-{name}.svg").write_text(
        ET.tostring(svg, encoding="unicode") + "\n", encoding="utf-8", newline="\n"
    )


def preview(light, dark, reverse, app):
    from resvg_py import svg_to_bytes

    sheet = canvas(1440, 780)
    ET.SubElement(sheet, "rect", width="1440", height="780", fill="white")
    ET.SubElement(sheet, "rect", x="0", y="456", width="790", height="324", fill=INK)
    ET.SubElement(sheet, "rect", x="790", y="456", width="325", height="324", fill="#4352ED")
    ET.SubElement(sheet, "rect", x="1115", y="456", width="325", height="324", fill="#EDF1FA")
    for prefix, asset, transform in [
        ("primary", light, "translate(195 119) scale(1.5)"),
        ("dark", dark, "translate(94 555) scale(.86)"),
        ("reverse", reverse, "translate(952.5 618) scale(.174) translate(-603 -640)"),
        ("app", app, "translate(1165.5 506) scale(.175)"),
    ]:
        # Keep paint servers local to each copy on the same sheet.
        copy = deepcopy(asset)
        for node in copy.iter():
            for key, value in node.items():
                if key == "id":
                    node.set(key, f"{prefix}-{value}")
                elif key == "href" or value.startswith("url(#"):
                    node.set(key, value.replace("#", f"#{prefix}-"))
        place(sheet, copy, transform)
    (ROOT / "chipgo-preview.png").write_bytes(
        svg_to_bytes(svg_string=ET.tostring(sheet, encoding="unicode"))
    )


if __name__ == "__main__":
    mark = ET.parse(ROOT / "chipgo-mark.svg").getroot()
    word = ET.parse(ROOT / "chipgo-wordmark.svg").getroot()
    dark_word = recolor(word, ON_DARK)
    mono_mark = single_color_mark(mark)
    reverse = recolor(mono_mark, {INK: "#FFFFFF"})
    mono_word = recolor(word, {"#09BCDF": INK, "url(#go)": INK})
    mono_word.remove(mono_word.find(f"{{{SVG}}}defs"))
    app = app_icon(mark)
    light = lockup(mark, word)
    dark = lockup(mark, dark_word)
    write("app", app)
    write("mark-mono", mono_mark)
    write("mark-white", reverse)
    write("wordmark-dark", dark_word)
    write("wordmark-mono", mono_word)
    write("lockup", light)
    write("lockup-dark", dark)
    write("lockup-mono", lockup(mono_mark, mono_word))
    if "--preview" in sys.argv:
        preview(light, dark, reverse, app)
