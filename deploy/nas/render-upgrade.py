"""Render the two UGOS Compose documents from the verified 044 installation."""
import base64
import gzip
import hashlib
from pathlib import Path
import sqlite3
import textwrap

HERE = Path(__file__).resolve().parent
TARGET = HERE.parents[1] / "target"
SYNC = TARGET / "nas-sync"
original = (SYNC / "live44.yaml").read_bytes()
if hashlib.sha256(original).hexdigest() != "59b1d6ef6eb7d59818816c16110260a15c4874c8ef77e55c8643d2c478aba343":
    raise SystemExit("Expected the verified 044 rollback manifest")
fixture = next((TARGET / "nas-service").glob("ugos-stage-*/fixture.sqlite3"))
with sqlite3.connect(fixture.as_uri() + "?mode=ro", uri=True) as db:
    if db.execute("pragma integrity_check").fetchall() != [("ok",)] or not db.execute("select count(*) from sample").fetchone()[0]:
        raise SystemExit("Invalid synthetic SQLite fixture")
prefix, services = original.decode().split("  snapshot:\n", 1)
_, main = services.split("  teammanager-nas:\n", 1)
main, volumes = main.split("\nvolumes:\n", 1)
dependency = "    depends_on:\n      snapshot:\n        condition: service_completed_successfully\n"
if not main.startswith(dependency):
    raise SystemExit("Unknown service dependencies")
volumes = "\nvolumes:\n" + volumes.rstrip() + "\n  upgrade-history: {}\n"
mounts = """      - before-device-044:/safety:ro
      - before-sync-043:/rollback:ro
      - upgrade-history:/history
"""
volume_list = main.split("    volumes:\n", 1)[1].split("    command:", 1)[0]
initial = main.split("      - |\n", 1)[1].split("        exec /bin/sh", 1)[0]


def embed(name, data):
    payload = base64.b64encode(gzip.compress(data, mtime=0)).decode()
    digest = hashlib.sha256(data).hexdigest()
    return (f"echo '{payload}' | base64 -d | gzip -dc > /run/teammanager/{name}\n"
            f"echo '{digest}  /run/teammanager/{name}' | sha256sum -c -\n")


def startup(prepare):
    body = embed("restore.yaml", original)
    body += embed("snapshot-upgrade.sh", (HERE / "upgrade-snapshot.sh").read_bytes())
    body += "/bin/sh /run/teammanager/snapshot-upgrade.sh\n"
    if not prepare:
        body += embed("fixture.sqlite3", fixture.read_bytes())
        body += embed("upgrade-probe.sh", (HERE / "upgrade-probe.sh").read_bytes())
        body += "/bin/sh /run/teammanager/upgrade-probe.sh\n"
    return textwrap.indent(body, "        ")


preflight = prefix + """  snapshot:
    <<: *runtime
    network_mode: none
    environment:
      TM_UPGRADE_ID: prepare-044
    volumes:
""" + volume_list.replace("backups:/backups\n", "backups:/backups:ro\n") + mounts
preflight += "    command:\n      - |\n" + initial + startup(True)
preflight += "  teammanager-nas:\n" + main + volumes
single = main.removeprefix(dependency).replace("    command:\n", mounts + "    command:\n", 1)
single = single.replace("        exec /bin/sh", startup(False) + "        exec /bin/sh", 1)
release = hashlib.sha256((prefix + single + volumes).encode()).hexdigest()[:20]
single = single.replace("    environment:\n", f"    environment:\n      TM_UPGRADE_ID: release-{release}\n", 1)
for name, data in [("prepare", preflight), ("single", prefix + "  teammanager-nas:\n" + single + volumes)]:
    path = SYNC / f"ugos-{name}.yaml"
    path.write_bytes(data.encode())
    print(path.name, len(data), hashlib.sha256(data.encode()).hexdigest())
