#!/usr/bin/env python3
"""Atomic file writes and JSON reads, in one place.

Two scripts had already worked this out independently (build_site_data's
`atomic_write`, sleeper_crawl's `jdump`); eight others were still doing
`path.write_text(...)`, which TRUNCATES FIRST. A crash, a job timeout or a
canceled workflow run mid-flush therefore leaves a half-written JSON file
sitting exactly where a committed one belongs — and the commit step, which
checks that files exist rather than that they parse, publishes it.

Writing to a temp file and calling os.replace makes the swap atomic. The temp
file has to live in the SAME directory as the target: os.replace is atomic
within a filesystem and not across one, and a same-directory temp guarantees the
former on Windows as well as POSIX.

Callers keep their own serialization — compact separators, trailing newline,
indentation — because those are per-file decisions the site depends on. This
module only guarantees that whatever they produce lands whole or not at all.

READS (2026-12-08). Fourteen scripts each carried their own `load()`, under
three different contracts: raise on anything, None when missing, None when
missing OR corrupt. The third is the dangerous one — a file that fails to parse
read as "no file", and a script that then rewrote it from that empty start
replaced the history it could not read (values_history.json, proj_history.json
and the league registry were all exposed to it). There are now two readers and
one rule: A FILE THAT EXISTS AND DOES NOT PARSE IS ALWAYS AN ERROR.

  * read_json(path)                    — the file must exist.
  * read_json_optional(path, default)  — a MISSING file is `default`; nothing
                                         else is.

Every writer above is atomic, so a half-written file is not a state this
pipeline produces; one that turns up is damage, and stopping is the only
response that cannot make it worse.
"""
import json
import os
import tempfile
from contextlib import contextmanager
from pathlib import Path


@contextmanager
def _atomic(path, newline=""):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline=newline) as f:
            yield f
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def atomic_write(path, text, newline=""):
    """Write `text` to `path` atomically."""
    with _atomic(path, newline) as f:
        f.write(text)


def write_json(path, obj, **dump_kw):
    """Serialize `obj` straight into the temp file, atomically.

    json.dump rather than write(json.dumps(...)): the crawl corpora run to tens
    of megabytes and there is no reason to hold a second copy of one as a string.
    """
    with _atomic(path) as f:
        json.dump(obj, f, **dump_kw)


def read_json(path):
    """Parsed JSON from a file that must exist. Raises FileNotFoundError when
    it does not and ValueError (naming the file) when it does not parse."""
    path = Path(path)
    text = path.read_text(encoding="utf-8")
    try:
        return json.loads(text)
    except ValueError as e:
        raise ValueError(f"{path} is not valid JSON: {e}") from e


def read_json_optional(path, default=None):
    """Parsed JSON, or `default` when the file is ABSENT — and only then.

    A file that is there and does not parse raises, exactly as read_json does:
    "missing" and "corrupt" are different facts, and treating the second as the
    first is how a rewrite-from-empty destroys the file it failed to read."""
    try:
        return read_json(path)
    except FileNotFoundError:
        return default
