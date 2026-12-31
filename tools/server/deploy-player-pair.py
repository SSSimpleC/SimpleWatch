"""One-release App/Worker maintenance. No account/media/schema/infrastructure edits.

Invoke on the cloud host with the prepared release directory. The original full
stack Compose and environment remain untouched. Container labels plus the
receipt record the additional image-only override needed by future maintenance.
"""

import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time

BASELINE = Path("/opt/simplewatch/releases/20260801-120900-crossmount-86930ec")
RUNTIME_ID = "sha256:ddb3037e925aee95ef3132033ba2954fe8d5fd2cde238e69793c703634b71791"
PLAYER_PAIR = Path("/opt/simplewatch/releases/20261023-player-961e5f022858/ops/compose.player.json")
VOICE_PAIR = Path("/opt/simplewatch/releases/20261029-voice-f6f70839b872/ops/compose.player.json")
PRISM_PAIR = Path("/opt/simplewatch/releases/20261227-prism-0b7d2c847622/ops/compose.player.json")
LOBBY_PAIR = Path("/opt/simplewatch/releases/20261227-prism-44f0bae6811d/ops/compose.player.json")
VOICE_RELAY_PAIR = Path("/opt/simplewatch/releases/20261227-prism-dd1333493b77/ops/compose.player.json")
OBS_PAIR = Path("/opt/simplewatch/releases/20261227-prism-be34bdf58f49/ops/compose.player.json")
SALON_PAIR = Path("/opt/simplewatch/releases/20261228-prism-d8ab4b49f6d1/ops/compose.player.json")
SALON_SCREEN_PAIR = Path("/opt/simplewatch/releases/20261228-prism-3e46890bef0b/ops/compose.player.json")
SALON_EPISODE_PAIR = Path("/opt/simplewatch/releases/20261228-prism-7fbc1ac1ce60/ops/compose.player.json")
SALON_STUDIO_PAIR = Path("/opt/simplewatch/releases/20261228-prism-6d1f9009c325/ops/compose.player.json")
SALON_SIGNALS_PAIR = Path("/opt/simplewatch/releases/20261228-prism-ed31c6822194/ops/compose.player.json")
SALON_STATUS_PAIR = Path("/opt/simplewatch/releases/20261228-prism-b8b157184281/ops/compose.player.json")
SALON_RAIL_PAIR = Path("/opt/simplewatch/releases/20261228-prism-1a648cfa36b1/ops/compose.player.json")
SALON_LOGOUT_PAIR = Path("/opt/simplewatch/releases/20261228-prism-6a465601516d/ops/compose.player.json")
SHIELD_PAIR = Path("/opt/simplewatch/releases/20261228-prism-f4341b5d4189/ops/compose.player.json")
DECK_PAIR = Path("/opt/simplewatch/releases/20261228-prism-eedca0534c63/ops/compose.player.json")
CHANNEL_BASE_PAIR = Path("/opt/simplewatch/releases/20261228-prism-40f54631fb00/ops/compose.player.json")
CHANNEL_PAIR = Path("/opt/simplewatch/releases/20261229-prism-5f3a492f0d69/ops/compose.player.json")
DUET_PAIR = Path("/opt/simplewatch/releases/20261229-prism-0f9335f6b315/ops/compose.player.json")
FIT_PAIR = Path("/opt/simplewatch/releases/20261229-prism-5d5340b28623/ops/compose.player.json")
REPRISE_PAIR = Path("/opt/simplewatch/releases/20261229-prism-fc224c50a795/ops/compose.player.json")
PREVIOUS_PAIR = Path("/opt/simplewatch/releases/20261229-prism-4439e40a2bda/ops/compose.player.json")
OLD_IMAGE = "sha256:e9dbe97146a675d38d1beb6d8cd491814b79c1c097e285e80931c53819464e69"
release = Path(sys.argv[1]).resolve()
if release.parent != Path("/opt/simplewatch/releases") or not re.fullmatch(r"20261231-prism-[0-9a-f]{12}", release.name):
    raise RuntimeError("Unexpected release target")
source = release / "source"
ops = release / "ops"
if (ops / "deployed.json").exists():
    raise RuntimeError("Release already deployed; inspect its receipt before retrying")
if Path("/opt/simplewatch/current").resolve() != BASELINE:
    raise RuntimeError("Full-stack baseline changed")
if json.loads(PREVIOUS_PAIR.read_text()) != {"services": {"app": {"image": OLD_IMAGE}, "worker": {"image": OLD_IMAGE}}}:
    raise RuntimeError("Previous pair override changed")
os.umask(0o077)


def run(*args, timeout=60):
    return subprocess.check_output(args, text=True, timeout=timeout)


def save(name, data):
    (ops / name).write_text(json.dumps(data, indent=2) + "\n")


def preflight(snapshot=False):
    args = ["--snapshot"] if snapshot else []
    return json.loads(run("python3", str(ops / "player-preflight.py"), *args))


def inventory():
    db = sqlite3.connect("file:/srv/simplewatch/state/simplewatch.sqlite3?mode=ro", uri=True)
    db.execute("PRAGMA query_only=ON")
    result = {}
    for table in ["accounts", "media", "subtitles", "schema_migrations"]:
        rows = db.execute(f"SELECT * FROM {table} ORDER BY 1").fetchall()
        result[table] = {"rows": len(rows), "sha256": hashlib.sha256(json.dumps(rows).encode()).hexdigest()}
    db.close()
    return result


manifest = json.loads((source / "source-manifest.json").read_text())
if manifest.get("dirty") is not False or manifest.get("releaseKind") != "production":
    raise RuntimeError("Production deployment requires a clean, committed Git release manifest")
if not re.fullmatch(r"[0-9a-f]{40}", manifest.get("gitSha", "")):
    raise RuntimeError("Production Git SHA is missing")
if manifest["releaseTag"] != release.name:
    raise RuntimeError("Manifest tag mismatch")
for entry in manifest["entries"]:
    path = source / entry["file"]
    if not path.is_file() or path.is_symlink() or not path.resolve().is_relative_to(source):
        raise RuntimeError("Invalid manifest file")
    if hashlib.sha256(path.read_bytes()).hexdigest() != entry["sha256"]:
        raise RuntimeError("Source hash mismatch")

before = preflight()
if before["containers"]["app"]["image"] != OLD_IMAGE or before["containers"]["worker"]["image"] != OLD_IMAGE:
    raise RuntimeError("Running pair is no longer the validated baseline")
expected_migrations = {
    Path(entry["file"]).stem.split("_", 1)[0]: entry["sha256"]
    for entry in manifest["entries"] if entry["file"].startswith("migrations/")
}
if expected_migrations != before["migrations"]:
    raise RuntimeError("Database migration required: deployment prohibited")

image = run("docker", "image", "inspect", f"simplewatch-app:{release.name}", "--format", "{{.Id}}").strip()
if not re.fullmatch(r"sha256:[0-9a-f]{64}", image) or image == OLD_IMAGE:
    raise RuntimeError("Invalid candidate image")
# The runtime is fixed; OLD_IMAGE is only the rollback target. Both must
# inherit the exact verified runtime. A nested release cannot pass this gate.
runtime_tag = f"simplewatch-app:{BASELINE.name}"
if run("docker", "image", "inspect", runtime_tag, "--format", "{{.Id}}").strip() != RUNTIME_ID:
    raise RuntimeError("Pinned player runtime tag has changed")


def layers_of(ref):
    return json.loads(run("docker", "image", "inspect", ref, "--format", "{{json .RootFS.Layers}}"))


base_layers = layers_of(RUNTIME_ID)
candidate_layers = layers_of(image)
if (
    len(base_layers) != 11 or layers_of(OLD_IMAGE)[:len(base_layers)] != base_layers
    or candidate_layers[:len(base_layers)] != base_layers
    or len(candidate_layers) != len(base_layers) + 5
):
    raise RuntimeError("Unexpected application image depth or runtime ancestry")
labels = json.loads(run("docker", "image", "inspect", image, "--format", "{{json .Config.Labels}}")) or {}
if (
    labels.get("org.opencontainers.image.revision") != manifest["gitSha"]
    or labels.get("simplewatch.source-sha256") != manifest["sourceSha256"]
    or labels.get("simplewatch.release-kind") != "production"
):
    raise RuntimeError("Candidate provenance does not match the production source manifest")

probe = """
import {createRequire} from 'node:module';
import {readdirSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
const require=createRequire(import.meta.url);
if (process.platform!=='linux'||process.arch!=='x64'||process.version!=='v24.18.0') throw Error('runtime changed');
const fastify=require('fastify/package.json').version;
if(fastify!=='5.12.7') throw Error('Fastify patch missing');
const packages=readdirSync('node_modules/.pnpm');
for(const name of packages){
 if(name.startsWith('fast-uri@')&&!/^fast-uri@(3\\.1\\.9|4\\.2\\.3)$/.test(name)) throw Error('fast-uri patch missing');
 if(name.startsWith('zod@')&&name!=='zod@4.6.7') throw Error('Zod patch missing');
 if(name.startsWith('brace-expansion@5.')&&name!=='brace-expansion@5.1.6') throw Error('brace patch missing');
 if(name.startsWith('ws@')&&name!=='ws@8.23.4') throw Error('ws patch missing');
 if(name.startsWith('cross-spawn@')&&name!=='cross-spawn@7.1.2') throw Error('cross-spawn patch missing');
 if(name.startsWith('semver@')&&name!=='semver@7.8.6') throw Error('semver patch missing');
 if(name.startsWith('glob@')&&name!=='glob@14.0.9') throw Error('glob patch missing');
 if(name.startsWith('minimatch@')&&name!=='minimatch@11.0.30') throw Error('minimatch patch missing');
}
if (require('ws/package.json').version !== '8.23.4' || require('@fastify/static/package.json').version !== '10.1.12') throw Error('API runtime dependencies do not match the lock');
const Database=require('better-sqlite3');const db=new Database(':memory:');db.exec('CREATE TABLE proof(v TEXT)');db.close();
await require('argon2').hash('isolated-runtime-probe',{memoryCost:4096,timeCost:1,parallelism:1});
execFileSync(process.execPath,['--check','dist/api.mjs']);
execFileSync(process.execPath,['--check','dist/worker.mjs']);
console.log(JSON.stringify({node:process.version,fastify,securityPackages:packages.filter(name=>/^(fast-uri|zod)@/.test(name)),ffmpeg:execFileSync('ffmpeg',['-version'],{encoding:'utf8'}).split('\\n')[0]}));
"""
runtime = json.loads(run("docker", "run", "--rm", "--network", "none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--memory=192m", "--cpus=0.5", "--pids-limit=32", image, "node", "--input-type=module", "-e", probe))
old_ffmpeg = run("docker", "exec", "simplewatch-server-app-1", "ffmpeg", "-version").splitlines()[0]
if runtime["ffmpeg"] != old_ffmpeg:
    raise RuntimeError("FFmpeg runtime changed")

layers = [BASELINE / "infra/compose/compose.server-ip.yaml", PLAYER_PAIR, VOICE_PAIR, PRISM_PAIR, LOBBY_PAIR, VOICE_RELAY_PAIR, OBS_PAIR, SALON_PAIR, SALON_SCREEN_PAIR, SALON_EPISODE_PAIR, SALON_STUDIO_PAIR, SALON_SIGNALS_PAIR, SALON_STATUS_PAIR, SALON_RAIL_PAIR, SALON_LOGOUT_PAIR, SHIELD_PAIR, DECK_PAIR, CHANNEL_BASE_PAIR, CHANNEL_PAIR, DUET_PAIR, FIT_PAIR, REPRISE_PAIR, PREVIOUS_PAIR]
compose = ["docker", "compose", "-p", "simplewatch-server", "--env-file", str(BASELINE / ".env.server")]
for layer in layers:
    compose.extend(["-f", str(layer)])
for service in ("app", "worker"):
    configured = run("docker", "inspect", f"simplewatch-server-{service}-1", "--format",
                     '{{index .Config.Labels "com.docker.compose.project.config_files"}}').strip()
    if configured.split(",") != [str(layer) for layer in layers]:
        raise RuntimeError(f"Unexpected running Compose layers: {service}")
override = ops / "compose.player.json"
save(override.name, {"services": {"app": {"image": image}, "worker": {"image": image}}})
candidate = compose + ["-f", str(override)]
original_config = json.loads(run(*compose, "config", "--format", "json"))
candidate_config = json.loads(run(*candidate, "config", "--format", "json"))
for service in ["app", "worker"]:
    original_config["services"][service]["image"] = image
if original_config != candidate_config:
    raise RuntimeError("Compose change is not limited to the two images")
save("runtime-check.json", runtime)
print("Candidate runtime, native dependencies, migration and image-only Compose checks passed", flush=True)

# A new consistent backup; never invoke retention cleanup or restore it over
# live state during application rollback.
backup_path = ops / "predeploy.sqlite3"
if backup_path.exists():
    raise RuntimeError("A previous backup exists; inspect prior attempt first")
db = sqlite3.connect("file:/srv/simplewatch/state/simplewatch.sqlite3?mode=ro", uri=True)
backup = sqlite3.connect(backup_path)
db.backup(backup)
assert backup.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
assert not backup.execute("PRAGMA foreign_key_check").fetchall()
backup.close()
db.close()
before_inventory = inventory()
previous = before
before = preflight()
if before["containers"] != previous["containers"] or before["migrations"] != expected_migrations:
    raise RuntimeError("Containers or schema changed during candidate verification")
save("before.json", before)
save("inventory-before.json", before_inventory)


def await_health():
    deadline = time.monotonic() + 150
    while time.monotonic() < deadline:
        states = json.loads(run("docker", "inspect", "simplewatch-server-app-1", "simplewatch-server-worker-1"))
        if all(item["State"].get("Health", {}).get("Status") == "healthy" for item in states):
            result = json.loads(run("curl", "--fail", "--silent", "--show-error", "--max-time", "10", "https://8.134.239.34/health/ready"))
            if result.get("status") == "ready":
                return result
        time.sleep(2)
    raise RuntimeError("Paired deployment did not become ready")


attempted = False
try:
    attempted = True
    subprocess.run(candidate + ["up", "-d", "--no-deps", "--no-build", "--pull", "never", "app", "worker"], check=True, timeout=150)
    health = await_health()
    # A user joining after maintenance is not itself a reason to roll back.
    after = preflight(snapshot=True)
    for service in ["caddy", "tusd", "mediamtx", "livekit"]:
        if after["containers"][service] != before["containers"][service]:
            raise RuntimeError(f"Untargeted service changed: {service}")
    for service in ["app", "worker"]:
        if after["containers"][service]["image"] != image:
            raise RuntimeError("Pair image mismatch")
    after_inventory = inventory()
    if after["migrations"] != before["migrations"]:
        raise RuntimeError("Database migrations changed")
    if after["quiet"] and after_inventory != before_inventory:
        raise RuntimeError("Protected database inventory changed while idle")
    save("deployed.json", {
        "atMs": int(time.time() * 1000), "release": str(release), "image": image,
        "fullStackBaseline": str(BASELINE), "previousPairOverride": str(PREVIOUS_PAIR), "sourceSha256": manifest["sourceSha256"],
        "health": health, "after": after,
        "runtimeImage": RUNTIME_ID, "imageLayers": len(candidate_layers),
        "inventoryUnchanged": after_inventory == before_inventory,
        "maintenanceCommand": candidate,
        "rollbackCommand": compose + ["up", "-d", "--no-deps", "--no-build", "--pull", "never", "app", "worker"],
    })
    print(f"DEPLOYED_APP_WORKER_ONLY {image}", flush=True)
except BaseException:
    if attempted:
        print("Validation failed; rolling back only App/Worker images, not database/media", flush=True)
        subprocess.run(compose + ["up", "-d", "--no-deps", "--no-build", "--pull", "never", "app", "worker"], check=True, timeout=150)
        await_health()
        save("rolled-back.json", {"atMs": int(time.time() * 1000), "image": OLD_IMAGE})
    raise
