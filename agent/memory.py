"""Writes to memory/ and nowhere else. One fact, one dated markdown file."""
import re

import data


def write(fact):
    """Write one fact. Returns (filename, text). Raises ValueError on empty input."""
    fact = " ".join(fact.split()).strip()
    if not fact:
        raise ValueError("nothing to remember")
    d = data.memory_dir().resolve()
    slug = re.sub(r"[^a-z0-9]+", "-", fact.lower()).strip("-")[:48].strip("-") or "note"
    day = data.today().isoformat()
    name, n = f"{day}-{slug}.md", 1
    while (d / name).exists():
        n += 1
        name = f"{day}-{slug}-{n}.md"
    target = (d / name).resolve()
    if target.parent != d:  # belt and braces: never write outside memory/
        raise ValueError("refusing to write outside memory/")
    target.write_text(f"---\ntype: memory\ndate: {day}\n---\n# {fact[:60]}\n\n{fact}\n", encoding="utf-8")
    return name, fact


def list_files():
    d = data.memory_dir()
    return sorted(p.name for p in d.glob("*.md"))
