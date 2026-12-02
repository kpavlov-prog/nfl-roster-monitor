"""
Timing and audit metadata for postgame reports (shared by scripts/nba_postgame.py and scripts/nfl_postgame.py).

Only facts this system observed are stored; nothing is estimated or back-filled:
    finalDetectedAt     the run that first saw the game Final, ONLY when an earlier run had seen it before Final
                        (status not_applicable): then the moment is known to within one run interval. A game first seen
                        already Final gets no value (unknown).
    firstLookupAt       the first Game Book lookup (set once)
    lastCheckedAt       the latest lookup
    resolvedAt          when the Game Book was verified (set once)
    gameBookLastModified  the Last-Modified header the official PDF server sent at verification (its own timestamp)
    history             a short list of meaningful transitions [{"at", "event"}], newest last, at most MAX_HISTORY.
                        An event is appended only when it differs from the last one, so repeated runs never grow it.
Records that existed before these fields have none of them: they stay unknown.
"""

from email.utils import parsedate_to_datetime
from datetime import timezone

MAX_HISTORY = 12
EVENTS = ("final_detected", "identity_confirmed", "waiting", "pending", "available", "error", "not_matched")


def note(entry, event, at_iso):
    """Append a transition unless it repeats the last one (idempotent)."""
    if event not in EVENTS or not at_iso:
        return
    hist = [h for h in (entry.get("history") or []) if isinstance(h, dict) and h.get("event") in EVENTS]
    if hist and hist[-1]["event"] == event:
        return
    if event == "identity_confirmed" and any(h["event"] == event for h in hist):
        return
    if event == "final_detected" and any(h["event"] == event for h in hist):
        return
    hist.append({"at": at_iso, "event": event})
    entry["history"] = hist[-MAX_HISTORY:]


def lookup_started(entry, at_iso):
    if not entry.get("firstLookupAt"):
        entry["firstLookupAt"] = at_iso


def final_observed(entry, previous_status, at_iso):
    """The game was tracked before Final and is Final now: the detection moment is a real observation."""
    if previous_status == "not_applicable" and not entry.get("finalDetectedAt"):
        entry["finalDetectedAt"] = at_iso
        note(entry, "final_detected", at_iso)


def last_modified_iso(headers):
    """The server's Last-Modified header as ISO UTC, or None."""
    v = (headers or {}).get("last-modified")
    if not v:
        return None
    try:
        return parsedate_to_datetime(v).astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    except (TypeError, ValueError, IndexError):
        return None
