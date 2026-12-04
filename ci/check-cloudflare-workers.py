#!/usr/bin/env python3
"""Deploy temporary authenticated Workers, run real SQL, and delete deployments.

Production versions are checked first without upstream credentials. Test-only
versions then run the service SQL fixtures through a separate authenticated
Worker. The fixture remains outside the VGI worker so state survives RPC calls.
No Cloudflare service API credits or user data are used.
"""

from __future__ import annotations

import argparse
import base64
import datetime
import hashlib
import io
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
WRANGLER = str(ROOT / "node_modules/.bin/wrangler")
JWT = re.compile(r"eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")
ISSUER = "https://verification.query.farm"


def sanitized(value):
    return JWT.sub("<redacted-pass>", value)


def child_probe():
    import haybarn

    cfg = json.loads(os.environ["WORKERS_PROBE"])
    con = haybarn.connect()
    con.execute("INSTALL vgi FROM community")
    con.execute("LOAD vgi")
    con.execute(
        f"ATTACH 'cloudflare_services' (TYPE vgi, LOCATION '{cfg['url']}', bearer_token '{cfg['pass']}')"
    )
    rows = con.execute(
        "SELECT schema_name,count(*) FROM duckdb_functions() WHERE database_name='cloudflare_services' GROUP BY schema_name"
    ).fetchall()
    assert rows == [(cfg["service"], cfg["functions"])], rows
    try:
        con.execute(cfg["example"]).fetchall()
    except Exception as exc:
        assert "requires a secret" in str(exc), str(exc)
    else:
        raise AssertionError("Expected credential gate before upstream API execution")
    con.close()
    print(
        f"{cfg['service']}: production catalog + missing-secret SQL passed ({cfg['functions']} functions)"
    )


def main():
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--service", action="append")
    parser.add_argument("--output", required=True)
    parser.add_argument("--runner", required=True)
    args = parser.parse_args()
    out = Path(args.output).resolve()
    out.mkdir(parents=True, exist_ok=False)
    os.chmod(out, 0o700)
    report = {
        "runtime": "Cloudflare Workers",
        "status": "running",
        "compatibility_date": "2026-06-18",
        "source_sha256": {
            str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest()
            for path in sorted(
                [
                    *ROOT.glob("src/**/*.ts"),
                    *ROOT.glob("tests/*fixture*.ts"),
                    *ROOT.glob("test/sql/*.test"),
                    ROOT / "package.json",
                    ROOT / "bun.lock",
                    Path(__file__).resolve(),
                ]
            )
        },
        "started": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "services": [],
        "cleanup": [],
        "live_upstream_service_calls": False,
    }
    configs = []
    secret_files = []
    tails = []

    def run(command, name, timeout=180, env=None):
        result = subprocess.run(
            command, cwd=ROOT, env=env, capture_output=True, text=True, timeout=timeout
        )
        output = sanitized(result.stdout + result.stderr)
        (out / f"{name}.log").write_text(output)
        if result.returncode:
            raise RuntimeError(f"{name} failed ({result.returncode}): {output[-3500:]}")
        return output

    def save():
        (out / "report.json").write_text(json.dumps(report, indent=2) + "\n")

    def b64(value):
        return base64.urlsafe_b64encode(value).rstrip(b"=").decode()

    private = ec.generate_private_key(ec.SECP256R1())
    public = private.public_key().public_numbers()
    jwks = {
        "keys": [
            {
                "kty": "EC",
                "crv": "P-256",
                "alg": "ES256",
                "kid": "verification-key",
                "use": "sig",
                "x": b64(public.x.to_bytes(32, "big")),
                "y": b64(public.y.to_bytes(32, "big")),
            }
        ]
    }
    fixture_key = secrets.token_urlsafe(32)
    signing_key = secrets.token_hex(32)
    secret_path = out / "secrets.json"
    secret_path.write_text(
        json.dumps(
            {"VGI_SIGNING_KEY": signing_key, "FIXTURE_ACCESS_TOKEN": fixture_key}
        )
    )
    os.chmod(secret_path, 0o600)
    secret_files.append(secret_path)

    def start_tail(name, config_path, service):
        proc = subprocess.Popen(
            [WRANGLER, "tail", name, "-c", str(config_path), "--format", "json"],
            cwd=ROOT,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )

        def consume():
            with (out / f"{service}-runtime.log").open("w") as log:
                for line in proc.stdout:
                    log.write(
                        sanitized(line)
                        .replace(fixture_key, "<redacted-fixture-token>")
                        .replace(signing_key, "<redacted-signing-key>")
                    )
                    log.flush()

        thread = threading.Thread(target=consume, daemon=True)
        thread.start()
        tails.append((proc, thread))
        time.sleep(2)

    def mint(audience, **changes):
        now = int(time.time())
        claims = {
            "iss": ISSUER,
            "aud": audience,
            "sub": "verification-user",
            "iat": now,
            "nbf": now - 5,
            "exp": now + 3600,
            **changes,
        }
        typ = claims.pop("typ", "at+jwt")
        message = f"{b64(json.dumps({'alg': 'ES256', 'typ': typ, 'kid': 'verification-key'}).encode())}.{b64(json.dumps(claims).encode())}"
        r, s = decode_dss_signature(
            private.sign(message.encode(), ec.ECDSA(hashes.SHA256()))
        )
        return f"{message}.{b64(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))}"

    def request(url, token=None, method="GET", body=None, headers=None):
        req = urllib.request.Request(
            url,
            method=method,
            data=None if body is None else json.dumps(body).encode(),
            headers={
                "User-Agent": "vgi-cloudflare-workers-verification/0.1",
                **({} if token is None else {"Authorization": f"Bearer {token}"}),
                **({} if body is None else {"Content-Type": "application/json"}),
                **(headers or {}),
            },
        )
        # Only read-only control probes retry edge propagation/auth-key availability.
        # SQL execution and upstream mutations are never replayed by this harness.
        attempts = 30 if method in ("GET", "HEAD") else 1
        for attempt in range(attempts):
            try:
                return urllib.request.urlopen(req, timeout=30)
            except urllib.error.HTTPError as exc:
                payload = exc.read()
                response = urllib.error.HTTPError(
                    url, exc.code, exc.reason, exc.headers, io.BytesIO(payload)
                )
                transient = (exc.code == 404 and b"1042" in payload) or exc.code in (
                    500,
                    502,
                    503,
                    504,
                )
                if transient and attempt + 1 < attempts:
                    report.setdefault("http_read_retries", []).append(
                        {
                            "url": url,
                            "status": exc.code,
                            "cf_ray": exc.headers.get("CF-Ray"),
                            "body": sanitized(payload.decode(errors="replace")[:500]),
                        }
                    )
                    time.sleep(1)
                    continue
                return response

    try:
        prefix = "vgi-cfcheck-" + secrets.token_hex(4)
        fixture_name = prefix + "-fixture"
        fixture_config = {
            "name": fixture_name,
            "main": str(ROOT / "tests/workers_upstream_fixture.ts"),
            "compatibility_date": "2026-06-18",
            "compatibility_flags": ["nodejs_compat", "global_fetch_strictly_public"],
            "minify": True,
            "workers_dev": True,
            "preview_urls": False,
            "observability": {"enabled": False},
            "vars": {"FIXTURE_JWKS": json.dumps(jwks)},
            "durable_objects": {
                "bindings": [
                    {"name": "FIXTURE_STATE", "class_name": "VerificationFixture"}
                ]
            },
            "migrations": [
                {"tag": "v1", "new_sqlite_classes": ["VerificationFixture"]}
            ],
        }
        fixture_config_path = out / "fixture.json"
        fixture_config_path.write_text(json.dumps(fixture_config, indent=2))
        configs.append((fixture_name, fixture_config_path))
        print("Deploying external fixture Worker", flush=True)
        deployed = run(
            [
                WRANGLER,
                "deploy",
                "-c",
                str(fixture_config_path),
                "--secrets-file",
                str(secret_path),
            ],
            "fixture-deploy",
        )
        fixture_url = re.search(r"https://[a-z0-9.-]+\.workers\.dev", deployed).group()
        report["fixture"] = {
            "worker": fixture_name,
            "url": fixture_url,
            "version": re.search(r"Current Version ID:\s*(\S+)", deployed).group(1),
        }
        save()
        for _ in range(120):
            try:
                with request(fixture_url + "/jwks") as response:
                    if response.status == 200:
                        assert json.load(response) == jwks
                        break
            except OSError:
                pass
            time.sleep(1)
        else:
            raise RuntimeError("External fixture Worker unavailable")
        for attempt in range(30):
            with request(
                fixture_url
                + "/accounts/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/browser-run/content",
                "test-token",
                "POST",
                {"url": "https://example.com"},
                {"X-Verification-Token": fixture_key},
            ) as response:
                payload = response.read().decode()
                if response.status == 404 and "1042" in payload and attempt < 29:
                    # Synthetic, side-effect-free fixture readiness call; the edge has no route yet.
                    time.sleep(1)
                    continue
                assert response.status == 200, (
                    "external fixture",
                    response.status,
                    payload[:500],
                )
                assert (
                    json.loads(payload)["result"] == "<main>https://example.com</main>"
                )
                break
        report["fixture"]["http_probe"] = "passed"
        save()
        metadata = json.loads(
            run(
                [
                    "bun",
                    "-e",
                    "import {createCatalog,SERVICE_NAMES} from './src/catalog.ts'; console.log(JSON.stringify(Object.fromEntries(SERVICE_NAMES.map(s=>{const c=createCatalog(s);return [s,{functions:c.schemas[0].functions.length,example:c.schemas[0].functions[0].meta.examples[0].sql}]}))))",
                ],
                "metadata",
            )
        )
        chosen = args.service or list(metadata)
        for service in chosen:
            name = prefix + "-" + service.replace("_", "-")
            audience = f"https://verification.query.farm/{name}"
            config = {
                "name": name,
                "main": str(ROOT / "src/worker-cf.ts"),
                "compatibility_date": "2026-06-18",
                "compatibility_flags": [
                    "nodejs_compat",
                    "global_fetch_strictly_public",
                ],
                "minify": True,
                "workers_dev": True,
                "preview_urls": False,
                "observability": {"enabled": False},
                "vars": {
                    "CLOUDFLARE_SERVICE": service,
                    "VGI_ORCHARD_HOSTED": "1",
                    "VGI_JWT_ISSUER": ISSUER,
                    "VGI_JWT_AUDIENCE": audience,
                    "VGI_JWT_JWKS_URI": fixture_url + "/jwks",
                },
            }
            config_path = out / f"{service}.json"
            config_path.write_text(json.dumps(config, indent=2))
            run(
                [
                    WRANGLER,
                    "deploy",
                    "-c",
                    str(config_path),
                    "--dry-run",
                    "--outdir",
                    str(out / service / "bundle"),
                ],
                f"{service}-dry-run",
            )
            # Record before deployment so cleanup also covers partially successful uploads.
            configs.append((name, config_path))
            print(f"{service}: deploying production entrypoint", flush=True)
            deployed = run(
                [
                    WRANGLER,
                    "deploy",
                    "-c",
                    str(config_path),
                    "--secrets-file",
                    str(secret_path),
                ],
                f"{service}-production-deploy",
            )
            url = re.search(r"https://[a-z0-9.-]+\.workers\.dev", deployed).group()
            version = re.search(r"Current Version ID:\s*(\S+)", deployed).group(1)
            record = {
                "service": service,
                "worker": name,
                "url": url,
                "production_version": version,
            }
            report["services"].append(record)
            save()
            start_tail(name, config_path, service)
            good = mint(audience)
            # Require consecutive HTTP responses from the new route after propagation.
            ready = 0
            for _ in range(60):
                try:
                    with request(url + "/health") as response:
                        ready = ready + 1 if response.status == 401 else 0
                        if ready == 3:
                            break
                except OSError:
                    ready = 0
                time.sleep(1)
            else:
                raise RuntimeError(f"{service}: deployed health endpoint unavailable")
            with request(url + "/health", method="HEAD") as response:
                assert response.status == 200, (service, "HEAD health", response.status)
            for bad in [
                None,
                "invalid",
                mint("https://wrong.test"),
                mint(audience, iss="https://wrong.test"),
                mint(audience, exp=int(time.time()) - 120),
                mint(audience, typ="JWT"),
            ]:
                with request(url + "/health", bad) as response:
                    assert response.status == 401, (
                        service,
                        response.status,
                        response.read().decode()[:500],
                    )
                    assert (
                        response.headers["WWW-Authenticate"]
                        == 'Bearer error="invalid_token"'
                    )
            with request(url + "/health", good) as response:
                assert response.status == 200, (
                    service,
                    response.status,
                    response.read().decode()[:500],
                )
            probe = {"url": url, "service": service, "pass": good, **metadata[service]}
            run(
                [sys.executable, __file__, "--probe"],
                f"{service}-production-sql",
                timeout=90,
                env={**os.environ, "WORKERS_PROBE": json.dumps(probe)},
            )
            record["production_auth_sql"] = "passed"
            save()
            print(
                f"{service}: production auth/SQL passed; deploying fixture adapter",
                flush=True,
            )
            config["main"] = str(ROOT / "tests/workers_fixture_entry.ts")
            config["vars"]["TEST_UPSTREAM_URL"] = fixture_url
            config_path.write_text(json.dumps(config, indent=2))
            deployed = run(
                [
                    WRANGLER,
                    "deploy",
                    "-c",
                    str(config_path),
                    "--secrets-file",
                    str(secret_path),
                ],
                f"{service}-fixture-deploy",
            )
            record["fixture_version"] = re.search(
                r"Current Version ID:\s*(\S+)", deployed
            ).group(1)
            ready = 0
            for _ in range(60):
                try:
                    with request(
                        url + "/__verification_ready",
                        headers={"X-Verification-Token": fixture_key},
                    ) as response:
                        ready = (
                            ready + 1
                            if response.status == 200
                            and json.load(response)
                            == {"service": service, "adapter": "external-fixture"}
                            else 0
                        )
                        if ready == 3:
                            break
                except OSError:
                    ready = 0
                time.sleep(1)
            else:
                raise RuntimeError(
                    f"{service}: fixture adapter deployment did not become ready"
                )
            source = (
                "data_sql"
                if service in ["d1", "basin"]
                else "browser_ai"
                if service in ["browser", "ai", "ai_search", "agent_memory"]
                else "storage"
            )
            temporary = set()
            blocks = []
            for block in re.split(
                r"\n\s*\n", (ROOT / f"test/sql/{source}.test").read_text()
            ):
                if not re.search(r"^(statement|query)\b", block, re.M):
                    continue
                sql = block.split("\n----")[0]
                if "__fixture_counters" in sql:
                    continue
                found = re.findall(r"cloudflare_services\.([a-z0-9_]+)\.", sql)
                if found:
                    if any(x != service for x in found):
                        continue
                    table = re.search(r"CREATE TEMP TABLE ([a-z0-9_]+)", sql)
                    if table:
                        temporary.add(table.group(1))
                elif not (
                    re.search(r"\b(ATTACH|CREATE SECRET|DROP SECRET|DETACH)\b", sql)
                    or any(re.search(rf"\b{table}\b", sql) for table in temporary)
                ):
                    continue
                if "ATTACH 'cloudflare_services'" in block:
                    block = f"statement ok\nATTACH 'cloudflare_services' (TYPE vgi, LOCATION '{url}', bearer_token '{good}');"
                blocks.append(block)
            assert len(blocks) >= 4
            stage = out / service / "sql"
            (stage / "test").mkdir(parents=True)
            sql_file = stage / "test/service.test"
            sql_file.write_text(
                "statement ok\nLOAD vgi;\n\nstatement ok\nLOAD json;\n\nstatement ok\nLOAD httpfs;\n\n"
                + "\n\n".join(blocks)
                + "\n"
            )
            secret_files.append(sql_file)
            skip = stage / "no-skip.json"
            skip.write_text(
                '{"skip_error_messages":["__required_deployed_workers_never_skip__"]}'
            )
            output = run(
                [
                    args.runner,
                    "--keep-home",
                    "--test-dir",
                    str(stage),
                    "--test-config",
                    str(skip),
                    "test/service.test",
                ],
                f"{service}-fixture-sql",
                timeout=240,
            )
            assert "All tests passed" in output and not re.search(
                "Skipped tests for|No tests ran|No test cases matched", output
            ), output
            record["fixture_sql"] = re.search(r"All tests passed[^\n]*", output).group()
            print(f"{service}: {record['fixture_sql']}", flush=True)
            save()
        report["status"] = "passed"
    except BaseException as exc:
        report["status"] = "failed"
        report["error"] = sanitized(str(exc) or type(exc).__name__)
        raise
    finally:
        for proc, thread in tails:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
            thread.join(timeout=10)
        for name, config_path in reversed(configs):
            try:
                if name == report.get("fixture", {}).get("worker"):
                    # Explicitly retire only the disposable namespace created by this run.
                    retired = out / "fixture-retired.js"
                    retired.write_text(
                        "export default {fetch() {return new Response('Verification finished', {status:410});}};\n"
                    )
                    config = json.loads(config_path.read_text())
                    config["main"] = str(retired)
                    config.pop("durable_objects", None)
                    config["migrations"].append(
                        {"tag": "v2", "deleted_classes": ["VerificationFixture"]}
                    )
                    config_path.write_text(json.dumps(config, indent=2))
                    run(
                        [WRANGLER, "deploy", "-c", str(config_path)],
                        name + "-delete-storage",
                    )
                    report["fixture"]["storage_deleted"] = True
                deleted = run(
                    [WRANGLER, "delete", name, "-c", str(config_path)],
                    name + "-delete",
                )
                if f"Successfully deleted {name}" not in deleted:
                    raise RuntimeError("Wrangler did not confirm deletion")
                report["cleanup"].append({"worker": name, "deleted": True})
            except Exception as exc:
                report["cleanup"].append(
                    {"worker": name, "deleted": False, "error": sanitized(str(exc))}
                )
        for path in secret_files:
            path.unlink(missing_ok=True)
        if any(not item["deleted"] for item in report["cleanup"]):
            report["status"] = "failed"
        report["finished"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        save()
        print(f"Evidence: {out / 'report.json'}", flush=True)
    if report["status"] != "passed":
        raise RuntimeError("Verification cleanup incomplete; inspect report.json")


if __name__ == "__main__":
    if "--probe" in sys.argv:
        child_probe()
    else:
        main()
