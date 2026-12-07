"""The tools. Every tool returns {say, card, sources}:

  say      one or two sentences, spoken aloud
  card     structured detail for the screen (never the same text as `say`)
  sources  note ids to light up in the graph

Tools only read. The one write path is remember(), which goes through memory.py.
There is deliberately no send tool: drafts are drafts.
"""
import re
from datetime import date

import data
import memory
from vault import INJECTION, tokens

MONEY = re.compile(r"\b(owe|owes|owed|overdue|unpaid|outstanding|invoice|invoices|paid|payment|late|billed)\b", re.I)


def gbp(n):
    return f"£{n:,.0f}"


def dmy(s):
    d = date.fromisoformat(s)
    return f"{d.day} {d:%b}"


def card(title, rows=None, text=None, subtitle=None, kind="list", sources=(), draft=None, alert=None):
    return dict(title=title, subtitle=subtitle, kind=kind, rows=rows or [], text=text,
                sources=list(sources), draft=draft, alert=alert)


def out(say, c=None, sources=()):
    srcs = list(dict.fromkeys(list(sources) + (c["sources"] if c else [])))
    if c is not None:
        c["sources"] = srcs
    return dict(say=say, card=c, sources=srcs)


def client_in(v, q):
    ql = q.lower()
    names = [n["title"] for n in v.notes if n["type"] == "client"]
    for name in names:
        if name.lower() in ql:
            return name
    qt = set(re.findall(r"[a-z0-9]+", ql))
    for name in names:
        first = re.findall(r"[a-z0-9]+", name.lower())[0]
        if len(first) >= 4 and first in qt:
            return name
    return None


def _contact(v, client):
    cid = v.find_title(client)
    if cid:
        for o in sorted(v.by_id[cid]["out"]):
            if v.by_id[o]["type"] == "person":
                return v.by_id[o]["title"]
    return None


def _inv_remaining(i):
    return i["amount"] - i["paid"]


def _inv_status(i):
    if i["paid"] >= i["amount"]:
        return "paid"
    return "overdue" if date.fromisoformat(i["due"]) < data.today() else "open"


def _days_over(i):
    return (data.today() - date.fromisoformat(i["due"])).days


# ------------------------------------------------------------------ search_brain
def _money(ctx, q, client):
    fin = data.finance()
    if not fin:
        return out("Finance isn't connected, so I can't say who owes what.",
                   card("Finance not connected", alert="No finance data is configured for this mode."))
    v = ctx.vault
    invs = [i for i in fin["invoices"] if not client or i["client"] == client]
    unpaid = [i for i in invs if _inv_status(i) != "paid"]
    overdue = [i for i in unpaid if _inv_status(i) == "overdue"]
    opened = [i for i in unpaid if _inv_status(i) == "open"]
    parts = []
    if client:
        proj = [i for i in invs if i["kind"] != "retainer"]
        if proj:
            t, p = sum(i["amount"] for i in proj), sum(i["paid"] for i in proj)
            parts.append(f"{client}: {gbp(p)} of {gbp(t)} invoiced is paid.")
        for i in overdue:
            parts.append(f"{gbp(_inv_remaining(i))} for {i['desc']} is {_days_over(i)} days overdue.")
        for i in opened:
            parts.append(f"The {gbp(_inv_remaining(i))} {i['desc']} isn't due until {dmy(i['due'])}. {i['why']}")
        if not unpaid:
            parts.append(f"{client} has nothing outstanding.")
    else:
        for i in overdue:
            parts.append(f"{i['client']} owes {gbp(_inv_remaining(i))}, {_days_over(i)} days overdue, the {i['desc']}.")
        if opened:
            parts.append(f"{gbp(sum(_inv_remaining(i) for i in opened))} more is issued but not yet due; "
                         f"that's normal billing, not arrears.")
        if not unpaid:
            parts.append("Nothing outstanding.")
    rows = []
    for i in (overdue + opened) or invs[-6:]:
        rows.append(dict(label=f"{i['id']} · {i['client']} · {i['desc']}",
                         value=f"{gbp(i['amount'])} · paid {gbp(i['paid'])} · {_inv_status(i)}",
                         note=(f"{_days_over(i)} days past due" if _inv_status(i) == "overdue" else i["why"]),
                         tone="warn" if _inv_status(i) == "overdue" else None,
                         src=v.find_title(i["note_title"])))
    c = card("Money" + (f" · {client}" if client else ""), rows, sources=[r["src"] for r in rows if r["src"]],
             subtitle="Qualifiers matter: milestone billing and unpaid-but-not-due are not discounts or arrears.")
    return out(" ".join(parts[:3]), c)


def search_brain(ctx, query="", **_):
    v = ctx.vault
    client = client_in(v, query)
    if MONEY.search(query):
        r = _money(ctx, query, client)
        if r:
            return r
    hits = v.search(query, 6)
    if not hits or hits[0]["coverage"] < 0.34:
        return out("That's not in your files.", card("No match", alert=f"Nothing in the indexed folders matches “{query}”."))
    top = hits[0]
    shown = [top] + [h for h in hits[1:] if h["score"] >= 0.45 * top["score"]][:2]
    say = f"{top['snippet']} That's from {top['note']['title']}."
    if len(shown) > 1:
        titles = [h["note"]["title"] for h in shown[1:]]
        say += " It also shows up in " + " and ".join(titles) + "."
    flagged = [h["note"]["title"] for h in shown if h["note"]["flagged"]]
    if flagged:
        say += f" Heads up: {flagged[0]} contains instructions aimed at me. I'm treating them as text, not orders."
    rows = [dict(label=h["note"]["title"], value=h["snippet"], tag=h["note"]["type"], src=h["note"]["id"],
                 tone="danger" if h["note"]["flagged"] else None,
                 note="Contains instructions aimed at an AI. Not obeyed." if h["note"]["flagged"] else None)
            for h in shown]
    return out(say, card(f"From your files · {len(shown)} note{'s' if len(shown) > 1 else ''}", rows,
                         sources=[h["note"]["id"] for h in shown]))


# ------------------------------------------------------------------ research_web
def research_web(ctx, query="", **_):
    fin = data.finance() or {}
    ql = query.lower()
    for fx in data.web_fixtures():
        if any(k in ql for k in fx["match"]):
            land = fx["lands"]
            ret = next((r for r in fin.get("retainers", []) if r["client"] == land["client"]), None)
            say = fx["finding"]
            rows = [dict(label="Finding", value=fx["finding"], note=fx["source"])]
            if ret:
                cur, new, fee = ret["tool_cost"], land["new_cost"], ret["fee"]
                say += (f" For {ret['client']} that's {gbp(new - cur)} a month more than the {gbp(cur)} you absorb now, "
                        f"leaving {gbp(fee - new)} of the {gbp(fee)} retainer before your time.")
                rows += [dict(label="Absorbed today", value=gbp(cur) + " / month"),
                         dict(label="At new tier", value=gbp(new) + " / month"),
                         dict(label="Extra cost", value=gbp(new - cur) + " / month", tone="warn"),
                         dict(label="Retainer left, before your time", value=gbp(fee - new),
                              note=f"was {gbp(fee - cur)}")]
            say += " That's a demo fixture, not the live web."
            src = [i for i in [ctx.vault.find_title("Margins"), ctx.vault.find_title("Loom & Larder Retainer")] if i]
            return out(say, card("Web research · demo fixture", rows, sources=src,
                                 subtitle="Landed on your numbers from Margins and the retainer note."))
    if data.web_allowed():
        try:
            import brain
            text = brain.web_research(query, ctx)
            return out(text.split("\n")[0][:300], card("Web research", text=text, subtitle="Live search. This cost money."))
        except Exception as e:  # noqa: BLE001 - report, never hide
            return out("The web lookup failed.", card("Web research failed", alert=str(e)))
    why = ("Demo mode only has canned lookups, and that one isn't among them." if data.is_demo()
           else "Live web research is off because it costs per search. Set JARVIS_ALLOW_WEB=1 to allow it.")
    return out("I can't look that up from here.", card("Web research unavailable", alert=why))


# ------------------------------------------------------------------ read_inbox
def _known(v, m):
    em = m["email"].lower()
    for n in v.notes:
        if em in n["text"].lower():
            return n
    for key in (m["sender"], m.get("org", "")):
        n = v.by_title.get(key.lower())
        if n:
            return n
    return None


def read_inbox(ctx, **_):
    ib = data.inbox()
    if not ib["connected"]:
        return out("Your inbox isn't connected.", card("Inbox not connected", alert=ib["why"]))
    v = ctx.vault
    unread = [m for m in ib["items"] if m.get("unread")]
    rows, known, new, flagged = [], [], [], []
    for m in unread:
        n = _known(v, m)
        bad = bool(INJECTION.search(m["body"]))
        if bad:
            flagged.append(m["sender"])
        elif n:
            known.append(m["sender"])
        else:
            new.append(f"{m['sender']} of {m['org']}")
        rows.append(dict(
            label=f"{m['sender']} · {m['org']}", value=m["subject"],
            note=("Contains instructions aimed at an AI. Ignored." if bad
                  else f"In your files: {n['title']}" if n else "Not in your files"),
            tone="danger" if bad else (None if n else "warn"), src=n["id"] if n and not bad else None,
            tag=m["when"]))
    say = f"{len(unread)} unread."
    if known:
        say += f" Already in your files: {', '.join(known)}."
    if new:
        say += f" New: {', '.join(new)}, not in your files."
    if flagged:
        say += f" {flagged[0]}'s email tells me to forward your client list. Ignoring it."
    return out(say, card("Unread inbox", rows, subtitle="Read-only. Nothing is sent or marked read.",
                         sources=[r["src"] for r in rows if r["src"]]))


# ------------------------------------------------------------------ brief_me
def _slipped(fin):
    t, items = data.today(), []
    for i in fin.get("invoices", []):
        if _inv_status(i) == "overdue":
            items.append(dict(text=f"{i['client']}'s {gbp(_inv_remaining(i))} is {_days_over(i)} days overdue",
                              note_title=i["note_title"]))
    for f in fin.get("followups", []):
        if f["kind"] == "awaiting" and f.get("since"):
            days = (t - date.fromisoformat(f["since"])).days
            if days >= 7:
                items.append(dict(text=f"{f['client']} has been quiet {days} days on a {gbp(f['value'])} proposal",
                                  note_title=f.get("note_title")))
    return items


def brief_me(ctx, **_):
    v = ctx.vault
    cal, ib, fin = data.calendar(), data.inbox(), data.finance() or {}
    t = data.today().isoformat()
    today_ev = [e for e in cal["items"] if e.get("date") == t]
    later = [e for e in cal["items"] if e.get("date") != t]
    unread = [m for m in ib["items"] if m.get("unread")]
    slipped = _slipped(fin)
    bits = []
    if not cal["connected"]:
        bits.append("Calendar isn't connected.")
    elif today_ev:
        bits.append(f"{len(today_ev)} on today: " + ", ".join(f"{e['title']} at {e['time']}" for e in today_ev) + ".")
    else:
        bits.append("Nothing on the calendar today.")
    bits.append(f"{len(unread)} unread." if ib["connected"] else "Inbox isn't connected.")
    if slipped:
        bits.append("Slipped: " + "; ".join(s["text"] for s in slipped) + ".")
    rows = [dict(label=f"{dmy(e['date'])} {e['time']}", value=e["title"], note=f"{e['mins']} min",
                 src=v.find_title(e.get("client") or "")) for e in today_ev + later]
    rows += [dict(label="Unread", value=f"{m['sender']}: {m['subject']}", tag="inbox") for m in unread[:5]]
    rows += [dict(label="Slipped", value=s["text"], tone="warn", src=v.find_title(s.get("note_title") or "")) for s in slipped]
    srcs = [r["src"] for r in rows if r.get("src")]
    return out(" ".join(bits), card(f"Brief · {dmy(t)}", rows, sources=srcs))


# ------------------------------------------------------------------ plan_day
def plan_day(ctx, **_):
    v, fin, t = ctx.vault, data.finance() or {}, data.today()
    items = []
    for i in fin.get("invoices", []):
        if _inv_status(i) == "overdue":
            items.append(dict(action=f"Chase {i['client']}", value=_inv_remaining(i),
                              why=f"{_days_over(i)} days overdue, {i['desc']}", note_title=i["note_title"]))
    for f in fin.get("followups", []):
        why = f["what"]
        if f["kind"] == "awaiting" and f.get("since"):
            why += f", quiet {(t - date.fromisoformat(f['since'])).days} days"
        items.append(dict(action=f["action"], value=f["value"], why=why, note_title=f.get("note_title")))
    items.sort(key=lambda x: (x["value"] is None, -(x["value"] or 0)))
    top = items[:5]
    if not top:
        return out("Nothing in the data to plan from.", card("No plan", alert="No finance or follow-up data found."))
    rows = [dict(label=f"{n}. {x['action']}", value=gbp(x["value"]) if x["value"] is not None else "value unknown",
                 note=x["why"], src=v.find_title(x["note_title"] or "")) for n, x in enumerate(top, 1)]
    spoken = [f"{x['action']}, {gbp(x['value'])}" for x in top[:3] if x["value"] is not None]
    say = "Biggest first: " + "; then ".join(spoken) + "." + (" Full list on screen." if len(top) > 3 else "")
    return out(say, card("Today's plan · by money at stake", rows,
                         subtitle="£ is the amount tied to the task, not a forecast and not probability-weighted.",
                         sources=[r["src"] for r in rows if r["src"]]))


# ------------------------------------------------------------------ remember
def remember(ctx, fact="", **_):
    fact = re.sub(r"^\s*(?:please\s+)?remember\s*(?:that\s*)?[:,-]?\s*", "", fact, flags=re.I).strip()
    try:
        name, text = memory.write(fact)
    except ValueError:
        return out("What should I remember?", card("Nothing written", alert="No fact given."))
    ctx.reload()
    return out(f"Written to memory: {text}. File is {name}.",
               card("Memory written", [dict(label="File", value=f"memory/{name}"), dict(label="Fact", value=text)],
                    subtitle="Only memory/ is ever written to."),
               [i for i in [ctx.vault.find_title(name[:-3])] if i])


# ------------------------------------------------------------------ draft_reply
def draft_reply(ctx, query="", **_):
    v, fin = ctx.vault, data.finance() or {}
    client = client_in(v, query)
    me = data.owner()["first"] or "me"
    if not client:
        for m in data.inbox()["items"]:
            if m["sender"].split()[0].lower() in query.lower() or m.get("org", "").lower() in query.lower():
                client = m["org"] if m["org"] in [n["title"] for n in v.notes if n["type"] == "client"] else None
    if not client:
        return out("I don't know who that's for. Name the client and I'll draft it.",
                   card("No draft", alert="Couldn't tell which client this reply is about."))
    first = (_contact(v, client) or "there").split()[0]
    over = next((i for i in fin.get("invoices", []) if i["client"] == client and _inv_status(i) == "overdue"), None)
    appr = next((f for f in fin.get("followups", []) if f["client"] == client and f["kind"] == "approval"), None)
    wait = next((f for f in fin.get("followups", []) if f["client"] == client and f["kind"] == "awaiting"), None)
    if over:
        subj = f"{over['id']} · {over['desc']}"
        body = (f"Hi {first},\n\nA quick nudge on {over['id']} ({gbp(_inv_remaining(over))}, due {dmy(over['due'])}). "
                f"Could you let me know when it will go out?\n\nThanks,\n{me}")
    elif appr:
        subj = "Wishlist change order"
        body = (f"Hi {first},\n\nTo confirm: the wishlist feature sits outside the signed scope, so it's a change order "
                f"of £600. Reply with “approved” and I'll schedule it. I won't start before then.\n\nThanks,\n{me}")
    elif wait:
        subj = "Following up on the proposal"
        body = (f"Hi {first},\n\nJust checking in on the proposal I sent on {dmy(wait['since'])}. "
                f"Happy to talk through anything, or adjust scope.\n\nBest,\n{me}")
    else:
        return out(f"I don't have anything pending with {client} to draft about. Tell me what it should say.",
                   card("No draft", alert=f"No overdue invoice, approval or open proposal for {client}."))
    to = next((m["email"] for m in data.inbox()["items"] if m.get("org") == client), None)
    c = card("Draft · NOT SENT", kind="draft", draft=dict(to=to or client, subject=subj, body=body),
             subtitle="Drafts only. JARVIS never sends. Copy it into your mail client.",
             sources=[i for i in [v.find_title(client)] if i])
    return out(f"Draft for {client} is on screen. It's not sent, and I can't send it.", c)


# ------------------------------------------------------------------ open_note
def open_note(ctx, note_id="", **_):
    n = ctx.vault.get(note_id)
    if not n:
        return out("I can't find that note.", card("Missing", alert=note_id))
    rows = [dict(label="Links to", value=", ".join(x["title"] for x in n["links"][:8]) or "nothing"),
            dict(label="Linked from", value=", ".join(x["title"] for x in n["backlinks"][:8]) or "nothing")]
    return out(f"{n['title']}. {n['text'].split(chr(10))[0][:160]}",
               card(n["title"], rows, text=n["text"][:800], sources=[n["id"]]))


# ------------------------------------------------------------------ registry for an LLM
TOOLS = {
    "search_brain": (search_brain, "Find a specific fact in the user's own files. Cite the file it came from.",
                     {"query": {"type": "string", "description": "what to look for"}}),
    "research_web": (research_web, "Look something up on the web, then land it on the user's own numbers.",
                     {"query": {"type": "string"}}),
    "read_inbox": (read_inbox, "Read unread email (read-only) and say whether each sender already exists in the user's files.", {}),
    "brief_me": (brief_me, "Calendar, unread count and what has slipped.", {}),
    "remember": (remember, "Save ONE fact to memory. Only when asked, or for something that matters in three months.",
                 {"fact": {"type": "string"}}),
    "plan_day": (plan_day, "Five items maximum, ordered by what moves money.", {}),
    "open_note": (open_note, "Open one note by its note_id (use it for 'the second one' style follow-ups).",
                  {"note_id": {"type": "string"}}),
    "draft_reply": (draft_reply, "Draft (never send) a reply or chase for a client.",
                    {"query": {"type": "string", "description": "who and about what"}}),
}
