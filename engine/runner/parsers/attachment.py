"""Bounded text extraction; always runs in the project's networkless container."""
import sys, json, zipfile, pathlib, xml.etree.ElementTree as ET

source = pathlib.Path(sys.argv[1])
kind = sys.argv[2].lower()
offset = int(sys.argv[3])
limit = 16000
text = ""
result = {"format": kind, "source": str(source)}
if kind == ".pdf":
    wheel = pathlib.Path("/parsers/pypdf-6.21.4-py3-none-any.whl")
    if not wheel.is_file():
        raise FileNotFoundError("Pinned PDF parser is missing")
    sys.path.insert(0, str(wheel))
    from pypdf import PdfReader
    reader = PdfReader(source)
    if reader.is_encrypted:
        raise ValueError("Encrypted PDF. Provide a readable copy.")
    # Offset is a page number for PDFs; avoid repeatedly parsing entire books.
    if offset >= len(reader.pages):
        raise ValueError("Page index out of range (zero-based)")
    text = reader.pages[offset].extract_text() or ""
    result.update(page=offset, pages=len(reader.pages), nextOffset=offset+1 if offset+1<len(reader.pages) else None,
                  coverage="Extractable page text only. No OCR, table layout or visual analysis.")
elif kind in (".zip", ".docx", ".xlsx", ".pptx"):
    with zipfile.ZipFile(source) as archive:
        names = archive.namelist()
        result.update(entries=names[offset:offset+100], entryCount=len(names), nextOffset=offset+100 if offset+100<len(names) else None)
        relevant = [n for n in names if n == "word/document.xml" or n == "xl/sharedStrings.xml" or n.startswith("ppt/slides/slide") and n.endswith(".xml")]
        for name in relevant[offset:offset+10]:
            info = archive.getinfo(name)
            if info.file_size > 4*1024*1024:
                raise ValueError("Embedded XML exceeds 4 MB. Process it in chunks.")
            text += name + "\n" + " ".join(ET.fromstring(archive.read(name)).itertext()) + "\n"
        result.update(coverage="Archive entries and Office document XML text only. No macros, formula evaluation or visual analysis.")
        if kind != ".zip":
            result["nextOffset"] = offset+10 if offset+10<len(relevant) else None
elif kind in (".png", ".jpg", ".jpeg", ".gif", ".webp", ".gds", ".oas"):
    result.update(bytes=source.stat().st_size, coverage="Binary available in the container. Use dedicated OCR for images or KLayout via project_run for GDS/OAS.", nextOffset=None)
else:
    raw = source.read_bytes()
    if b"\x00" in raw:
        raise ValueError("Unknown binary format. Pass the containerPath from attachment_info to a dedicated parser.")
    all_text = raw.decode("utf-8")
    text = all_text[offset:offset+limit]
    result.update(nextOffset=offset+limit if offset+limit<len(all_text) else None, coverage="UTF-8 text")
result.update(text=text[:limit], truncated=len(text)>limit)
if not text and kind==".pdf":
    result["notice"] = "No extractable text on this page. Scanned content requires OCR."
print(json.dumps(result, ensure_ascii=False))
