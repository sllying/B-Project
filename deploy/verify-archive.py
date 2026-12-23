"""Verify a B-Project source archive against a single Git commit without extracting it."""

import gzip
import hashlib
import re
import subprocess
import sys
import tarfile
from pathlib import Path

def tree(ref):
    root = Path(__file__).resolve().parents[1]
    listing = subprocess.check_output(["git", "ls-tree", "-rtz", ref + "^{tree}"], cwd=root)
    entries = {}
    for entry in listing.decode("utf-8", "surrogateescape").split("\0")[:-1]:
        metadata, path = entry.split("\t", 1)
        mode, _, oid = metadata.split()
        entries[path] = mode, oid
    return entries


if len(sys.argv) != 3 or not re.fullmatch(r"HEAD|[0-9a-fA-F]{7,40}", sys.argv[1]):
    sys.exit("Usage: python deploy/verify-archive.py HEAD|commit archive.tar.gz")

ref, archive = sys.argv[1:]
expected = tree(ref)
files = 0
with gzip.open(archive, "rb") as stream, tarfile.open(fileobj=stream, mode="r:") as tar:
    for item in tar:
        if item.name not in expected:
            sys.exit(f"Unexpected or duplicate archive path: {item.name}")
        mode, oid = expected.pop(item.name)
        if item.isdir() and mode == "040000":
            continue
        if item.issym() and mode == "120000":
            data = item.linkname.encode("utf-8", "surrogateescape")
        elif item.isfile() and mode == ("100755" if item.mode & 0o100 else "100644"):
            data = tar.extractfile(item).read()
        else:
            sys.exit(f"Wrong type or executable mode: {item.name} (expected {mode})")
        # Git hashes raw blob bytes, including the target text for symlinks.
        if hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest() != oid:
            sys.exit(f"Git blob mismatch: {item.name}")
        files += 1
    if any(stream.read()):
        sys.exit("Unexpected data after tar end")

if expected:
    sys.exit(f"Missing archive path: {next(iter(expected))}")
print(f"Verified {files} files and symlinks against B-Project {ref}")
