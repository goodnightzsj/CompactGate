#!/usr/bin/env python3
"""Drop the redundant `text` field from already-written capture bodies.

Captures now store bodies as base64 only; the text copy was the same bytes
UTF-8-decoded, which for a compressed body is both larger and unrecoverable.
This rewrites existing files in place, atomically, keeping base64 untouched.

Usage:
  strip-capture-text.py <capture-dir> [--apply] [--limit N]

Without --apply it reports what would change and writes nothing.
--limit accepts a non-negative count; 0 scans no files.
"""
import argparse
import base64
import binascii
import json
import os
import sys
import tempfile

BODY_SECTIONS = ("incoming_request", "upstream_request", "upstream_response", "client_response")


def strip_record(record):
    """Remove verified duplicates only; return dropped count and retained section names."""
    dropped = 0
    retained = []
    for name in BODY_SECTIONS:
        section = record.get(name)
        if not isinstance(section, dict):
            continue
        body = section.get("body")
        if isinstance(body, dict) and "text" in body:
            encoded = body.get("base64")
            try:
                raw = base64.b64decode(encoded, validate=True) if isinstance(encoded, str) else None
            except (ValueError, binascii.Error):
                raw = None
            if (raw is None or base64.b64encode(raw).decode("ascii") != encoded
                    or raw.decode("utf8", errors="replace") != body["text"]):
                retained.append(name)
                continue
            del body["text"]
            dropped += 1
    return dropped, retained


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("capture_dir")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--limit", type=int)
    args = parser.parse_args()
    if args.limit is not None and args.limit < 0:
        parser.error("--limit must be non-negative")
    apply_changes = args.apply
    capture_dir = args.capture_dir
    names = sorted(
        n for n in os.listdir(capture_dir)
        if n.startswith("compactgate-capture-") and n.endswith(".json")
    )
    if args.limit is not None:
        names = names[:args.limit]

    seen = changed = skipped = failed = unverified = 0
    bytes_before = bytes_after = 0
    for index, name in enumerate(names, 1):
        path = os.path.join(capture_dir, name)
        seen += 1
        try:
            stat = os.stat(path)
            with open(path, encoding="utf8") as handle:
                record = json.load(handle)
        except Exception as error:  # unreadable or not JSON: leave it
            failed += 1
            print(f"  skip (unreadable): {name}: {error}", flush=True)
            continue

        dropped, retained = strip_record(record) if isinstance(record, dict) else (0, [])
        if retained:
            unverified += len(retained)
            print(f"  retained unverified text: {name}: {', '.join(retained)}", flush=True)
        if not dropped:
            if not retained:
                skipped += 1
            continue

        payload = json.dumps(record, separators=(",", ":"), ensure_ascii=False).encode("utf8", errors="backslashreplace")
        bytes_before += stat.st_size
        bytes_after += len(payload)
        changed += 1

        if apply_changes:
            tmp = None
            try:
                # Create privately; the replacement must retain the source permissions.
                with tempfile.NamedTemporaryFile(mode="wb", dir=capture_dir,
                                                 prefix=".compactgate-strip-", delete=False) as handle:
                    tmp = handle.name
                    handle.write(payload)
                    handle.flush()
                    os.fchmod(handle.fileno(), stat.st_mode & 0o7777)
                # Retention prunes by file age, so keep the original timestamps.
                os.utime(tmp, ns=(stat.st_atime_ns, stat.st_mtime_ns))
                os.replace(tmp, path)
            finally:
                if tmp is not None:
                    try:
                        os.unlink(tmp)
                    except FileNotFoundError:
                        pass

        if index % 500 == 0:
            print(f"  {index}/{len(names)} scanned, {changed} rewritten", flush=True)

    saved = bytes_before - bytes_after
    print(f"\nscanned {seen} | rewritten {changed} | already clean {skipped} | unreadable {failed} | unverified fields retained {unverified}")
    print(f"bytes before {bytes_before:,} -> after {bytes_after:,} | reclaimed {saved:,}"
          f" ({saved / 1e9:.2f} GB)")
    if not apply_changes:
        print("dry run: nothing written. re-run with --apply")
    return 0


if __name__ == "__main__":
    sys.exit(main())
