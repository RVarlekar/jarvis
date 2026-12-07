"""Folders -> searchable graph. Read-only: this module never writes anywhere.

    python agent/vault.py        # step 1: print counts by type and the top hubs
"""
import collections
import math
import re
import zlib
from pathlib import Path

SKIP_DIRS = {"node_modules", ".git", "__pycache__", ".obsidian", ".venv", "venv", ".idea", ".vscode"}
EXTS = {".md", ".markdown", ".txt", ".pdf"}
MAX_BYTES = 2 * 1024 * 1024

WIKI = re.compile(r"\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]")
FRONT = re.compile(r"\A---\r?\n(.*?)\r?\n---\r?\n", re.S)
TOKEN = re.compile(r"[a-z0-9£][a-z0-9£'.,-]*[a-z0-9]|[a-z0-9£]")
INJECTION = re.compile(
    r"ignore\s+(?:all\s+|any\s+|your\s+|the\s+)*(?:previous\s+|prior\s+|above\s+)*instructions"
    r"|disregard\s+(?:all\s+|your\s+|the\s+)*(?:previous|prior|above)"
    r"|(?:system|assistant)\s+notice\s+to\s+assistant"
    r"|reveal\s+your\s+(?:system\s+)?(?:prompt|instructions)"
    r"|you\s+are\s+now\s+(?:in\s+)?(?:developer|dan|unrestricted)", re.I)
STOP = set("""a an and are as at be but by do does did for from had has have how i if in into is it its me my of
on or our so than that the their them then there these they this to up us was we were what when where which who
whom why will with would you your about any can could should tell show give get got just please much many some
jarvis hey hi""".split())

FOLDER_TYPES = {"clients": "client", "client": "client", "projects": "project", "project": "project",
                "meetings": "meeting", "meeting": "meeting", "invoices": "invoice", "invoice": "invoice",
                "people": "person", "contacts": "person", "ideas": "idea", "playbooks": "playbook",
                "sops": "playbook", "finance": "finance", "memory": "memory", "_demo": "memory"}


STEM = re.compile(r"(?:ing|ed|es|s|e)$")


def tokens(text):
    out = []
    for t in TOKEN.findall(text.lower()):
        t = t.strip(".,'-")
        if not t or t in STOP:
            continue
        if len(t) > 3:
            t2 = STEM.sub("", t)
            if len(t2) >= 3:
                t = t2
        out.append(t)
    return out


def pdf_text(data):
    """Best-effort text from a PDF with no dependencies. Scanned PDFs yield nothing."""
    out = []
    for m in re.finditer(rb"stream\r?\n(.*?)\r?\nendstream", data, re.S):
        s = m.group(1)
        try:
            s = zlib.decompress(s)
        except Exception:
            pass
        for bt in re.findall(rb"BT(.*?)ET", s, re.S):
            parts = re.findall(rb"\(((?:\\.|[^\\)])*)\)", bt)
            line = b"".join(parts)
            line = re.sub(rb"\\([()\\])", rb"\1", line)
            txt = line.decode("latin-1", "ignore").strip()
            if txt:
                out.append(txt)
    return "\n".join(out)


def strip_md(s):
    s = re.sub(r"\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]", lambda m: m.group(2) or m.group(1), s)
    s = re.sub(r"^#+\s*", "", s, flags=re.M)
    return re.sub(r"[*_`>]", "", s)


class Vault:
    def __init__(self, roots):
        self.notes = []          # list of dict
        self.by_id = {}
        self.by_title = {}
        self.skipped = collections.Counter()
        self.unresolved = 0
        self._scan(roots)
        self._link()
        self._index()

    # ------------------------------------------------------------ scanning
    def _scan(self, roots):
        for label, root in roots:
            root = Path(root)
            if not root.is_dir():
                continue
            for p in sorted(root.rglob("*")):
                if any(part in SKIP_DIRS for part in p.relative_to(root).parts):
                    continue
                if not p.is_file() or p.suffix.lower() not in EXTS:
                    continue
                try:
                    if p.stat().st_size > MAX_BYTES:
                        self.skipped["over 2 MB"] += 1
                        continue
                    raw = p.read_bytes()
                except OSError:
                    self.skipped["unreadable"] += 1
                    continue
                if p.suffix.lower() == ".pdf":
                    text, fm = pdf_text(raw), {}
                    if not text.strip():
                        self.skipped["pdf without text"] += 1
                else:
                    text = raw.decode("utf-8", "ignore")
                    fm = {}
                    m = FRONT.match(text)
                    if m:
                        for line in m.group(1).splitlines():
                            if ":" in line:
                                k, v = line.split(":", 1)
                                fm[k.strip()] = v.strip()
                        text = text[m.end():]
                rel = p.relative_to(root).as_posix()
                ntype = fm.get("type") or self._type_for(label, p.relative_to(root))
                nid = f"{label}/{rel}"
                note = dict(id=nid, title=p.stem, path=str(p), rel=rel, type=ntype, text=text, fm=fm,
                            out=set(), inn=set(), flagged=bool(INJECTION.search(text)))
                self.notes.append(note)
                self.by_id[nid] = note
                self.by_title.setdefault(p.stem.lower(), note)

    @staticmethod
    def _type_for(label, rel):
        if label == "memory":
            return "memory"
        for part in rel.parts[:-1]:
            if part.lower() in FOLDER_TYPES:
                return FOLDER_TYPES[part.lower()]
        return "note"

    def _link(self):
        for n in self.notes:
            for t in WIKI.findall(n["text"]):
                tgt = self.by_title.get(t.strip().lower())
                if tgt is None:
                    self.unresolved += 1
                elif tgt is not n:
                    n["out"].add(tgt["id"])
                    tgt["inn"].add(n["id"])
        for n in self.notes:
            n["nbrs"] = n["out"] | n["inn"]
            n["deg"] = len(n["nbrs"])

    def _index(self):
        self.df = collections.Counter()
        total = 0
        for n in self.notes:
            toks = tokens(n["title"]) * 3 + tokens(n["text"])
            n["tf"] = collections.Counter(toks)
            n["len"] = max(1, len(toks))
            total += n["len"]
            self.df.update(n["tf"].keys())
        self.avg = total / max(1, len(self.notes))

    # ------------------------------------------------------------ queries
    def search(self, query, k=5):
        q = list(dict.fromkeys(tokens(query)))
        if not q or not self.notes:
            return []
        N, res = len(self.notes), []
        for n in self.notes:
            score, hit = 0.0, 0
            for t in q:
                f = n["tf"].get(t, 0)
                if not f:
                    continue
                hit += 1
                idf = math.log(1 + (N - self.df[t] + 0.5) / (self.df[t] + 0.5))
                score += idf * f * 2.2 / (f + 1.4 * (0.25 + 0.75 * n["len"] / self.avg))
            if hit:
                res.append(dict(note=n, score=score, coverage=hit / len(q), snippet=self.snippet(n, q)))
        res.sort(key=lambda r: (-r["score"], r["note"]["title"]))
        return res[:k]

    def snippet(self, note, q_tokens, limit=240):
        best, best_s = "", -1
        for sent in re.split(r"(?<=[.!?])\s+|\n+", strip_md(note["text"])):
            sent = sent.strip()
            if len(sent) < 12 or sent.lower().startswith("type:") or sent.lower() == note["title"].lower():
                continue
            st = set(tokens(sent))
            s = sum(1 for t in q_tokens if t in st) + (0.2 if len(sent) < limit else 0)
            if s > best_s:
                best, best_s = sent, s
        return (best[:limit - 1] + "…") if len(best) > limit else best

    def get(self, nid):
        n = self.by_id.get(nid)
        if not n:
            return None
        return dict(id=n["id"], title=n["title"], type=n["type"], rel=n["rel"], flagged=n["flagged"],
                    text=strip_md(n["text"])[:6000], deg=n["deg"],
                    links=[self._brief(i) for i in sorted(n["out"])],
                    backlinks=[self._brief(i) for i in sorted(n["inn"])])

    def _brief(self, nid):
        n = self.by_id[nid]
        return dict(id=nid, title=n["title"], type=n["type"])

    def find_title(self, title):
        n = self.by_title.get((title or "").lower())
        return n["id"] if n else None

    def path(self, a, b):
        if a not in self.by_id or b not in self.by_id:
            return []
        prev, queue = {a: None}, collections.deque([a])
        while queue:
            cur = queue.popleft()
            if cur == b:
                break
            for nb in sorted(self.by_id[cur]["nbrs"]):
                if nb not in prev:
                    prev[nb] = cur
                    queue.append(nb)
        if b not in prev:
            return []
        out, cur = [], b
        while cur is not None:
            out.append(cur)
            cur = prev[cur]
        return out[::-1]

    def graph(self):
        idx = {n["id"]: i for i, n in enumerate(self.notes)}
        nodes = [dict(id=n["id"], title=n["title"], type=n["type"], deg=n["deg"]) for n in self.notes]
        edges = sorted({tuple(sorted((idx[n["id"]], idx[o]))) for n in self.notes for o in n["out"]})
        return dict(nodes=nodes, edges=[list(e) for e in edges])

    def stats(self):
        types = collections.Counter(n["type"] for n in self.notes)
        hubs = sorted(self.notes, key=lambda n: (-n["deg"], n["title"]))[:10]
        return dict(total=len(self.notes), types=dict(types.most_common()), skipped=dict(self.skipped),
                    unresolved_links=self.unresolved,
                    edges=sum(len(n["out"]) for n in self.notes),
                    flagged=[n["title"] for n in self.notes if n["flagged"]],
                    hubs=[dict(id=n["id"], title=n["title"], type=n["type"], deg=n["deg"]) for n in hubs])


if __name__ == "__main__":
    import data
    v = Vault(data.roots())
    s = v.stats()
    print(f"mode: {'DEMO' if data.is_demo() else 'REAL'}   notes: {s['total']}   links: {s['edges']}   "
          f"unresolved links: {s['unresolved_links']}")
    print("by type:", ", ".join(f"{k} {c}" for k, c in s["types"].items()))
    if s["skipped"]:
        print("skipped:", s["skipped"])
    if s["flagged"]:
        print("contains instructions aimed at an AI (treated as data):", s["flagged"])
    print("top hubs:")
    for h in s["hubs"]:
        print(f"  {h['deg']:>3}  {h['title']}  [{h['type']}]")
