#!/usr/bin/env python3
"""Exercise production launchers with Orchard Passes and the real Haybarn engine.

No Cloudflare account is used. The local API fixture records the credential of
overlapping queries; every other service must stop at its missing-secret error.
Use --image IMAGE --service NAME for the same checks against a Linux container
on a Linux host (the fixture and JWKS use the host network).
"""

from __future__ import annotations

import argparse
import base64
import concurrent.futures
import contextlib
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
ISSUER = "https://auth.orchard.test"
AUDIENCE = "https://orchard.test/d/cloudflare-conformance"
KEY = "ab" * 32


def b64(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode()


def sql_child() -> None:
    import haybarn

    config = json.loads(os.environ["HOSTED_TEST_CONFIG"])

    # This check also runs alone on fresh CI runners, without SQL integration's
    # extension bootstrap. Install once before opening concurrent tenant sessions.
    with contextlib.closing(haybarn.connect()) as bootstrap:
        bootstrap.execute("INSTALL vgi FROM community")

    def connection(token: str):
        con = haybarn.connect()
        con.execute("LOAD vgi")
        con.execute(
            f"ATTACH 'cloudflare_services' (TYPE vgi, LOCATION '{config['url']}', bearer_token '{token}')"
        )
        return con

    con = connection(config["tokens"][0])
    actual = dict(
        con.execute(
            "SELECT schema_name, count(*) FROM duckdb_functions() WHERE database_name = 'cloudflare_services' GROUP BY schema_name"
        ).fetchall()
    )
    assert actual == config["counts"], actual
    for query in config["queries"]:
        try:
            con.execute(query).fetchall()
        except Exception as exc:
            assert re.search(
                r"requires? (a )?secret|CREATE SECRET|missing secret", str(exc), re.I
            ), str(exc)
        else:
            raise AssertionError("Credential-gated example unexpectedly succeeded")
    con.close()

    if "d1" in actual:
        barrier = threading.Barrier(2)

        def tenant(index: int):
            with contextlib.closing(connection(config["tokens"][index])) as tenant_con:
                tenant_con.execute(
                    f"CREATE SECRET cf (TYPE cloudflare_services, api_token 'tenant-{index}', account_id 'account-{index}')"
                )
                barrier.wait(timeout=15)
                rows = tenant_con.execute(
                    "SELECT name FROM cloudflare_services.d1.tables('database')"
                ).fetchall()
                assert rows == [(f"tenant-{index}",)], rows

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(tenant, range(2)))
        # A subsequent connection must not inherit either tenant's secret.
        with contextlib.closing(connection(config["tokens"][0])) as empty:
            try:
                empty.execute(
                    "SELECT name FROM cloudflare_services.d1.tables('database')"
                ).fetchall()
            except Exception as exc:
                assert "requires a secret" in str(exc), str(exc)
            else:
                raise AssertionError("A previous caller's credential leaked")
    print(
        json.dumps(
            {
                "engine": haybarn.__version__,
                "schemas": actual,
                "credential_gate": "pass",
                "tenant_isolation": "pass" if "d1" in actual else "not applicable",
            }
        )
    )


def main() -> None:
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--service", action="append")
    ap.add_argument("--image")
    args = ap.parse_args()
    if args.image and len(args.service or []) != 1:
        ap.error("--image requires exactly one --service (or 'all')")
    catalogs = json.loads(
        subprocess.check_output(
            [
                "bun",
                "-e",
                "import {createCatalog,SERVICE_NAMES} from './src/catalog.ts'; console.log(JSON.stringify(Object.fromEntries(['all',...SERVICE_NAMES].map(s=>{const c=createCatalog(s==='all'?undefined:s);return [s,{counts:Object.fromEntries(c.schemas.map(x=>[x.path[0],x.functions.length])),queries:c.schemas.map(x=>x.functions[0].meta.examples[0].sql)}]}))))",
            ],
            cwd=ROOT,
        )
    )
    selected = args.service or list(catalogs)
    private = ec.generate_private_key(ec.SECP256R1())
    numbers = private.public_key().public_numbers()
    jwk = {
        "kty": "EC",
        "crv": "P-256",
        "kid": "test-key",
        "alg": "ES256",
        "use": "sig",
        "x": b64(numbers.x.to_bytes(32, "big")),
        "y": b64(numbers.y.to_bytes(32, "big")),
    }
    calls: list[tuple[str, str]] = []
    overlap = threading.Barrier(2)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            self.reply({"keys": [jwk]})

        def do_POST(self):
            token = self.headers.get("Authorization", "")
            self.rfile.read(int(self.headers.get("Content-Length", "0")))
            calls.append((self.path, token))
            assert token in {"Bearer tenant-0", "Bearer tenant-1"}, (
                "Unexpected upstream credential"
            )
            tenant = token.removeprefix("Bearer ")
            assert f"/accounts/account-{tenant[-1]}/" in self.path
            overlap.wait(timeout=15)
            self.reply(
                {
                    "success": True,
                    "result": [
                        {
                            "success": True,
                            "results": {
                                "columns": ["name", "kind", "definition"],
                                "rows": [
                                    [
                                        tenant,
                                        "table",
                                        "CREATE TABLE sample (id INTEGER)",
                                    ]
                                ],
                            },
                            "meta": {},
                        }
                    ],
                }
            )

        def reply(self, value):
            data = json.dumps(value).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    fixture = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=fixture.serve_forever, daemon=True).start()
    fixture_url = f"http://127.0.0.1:{fixture.server_port}"

    def mint(**changes):
        now = int(time.time())
        payload = {
            "iss": ISSUER,
            "aud": AUDIENCE,
            "sub": "tenant-0",
            "iat": now,
            "nbf": now - 5,
            "exp": now + 600,
            **changes,
        }
        typ = payload.pop("typ", "at+jwt")
        signing = f"{b64(json.dumps({'alg': 'ES256', 'kid': 'test-key', 'typ': typ}).encode())}.{b64(json.dumps(payload).encode())}"
        r, s = decode_dss_signature(
            private.sign(signing.encode(), ec.ECDSA(hashes.SHA256()))
        )
        return f"{signing}.{b64(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))}"

    env = {
        k: v for k, v in os.environ.items() if not k.startswith(("VGI_", "CLOUDFLARE_"))
    }
    env.update(
        VGI_ORCHARD_HOSTED="1",
        VGI_SIGNING_KEY=KEY,
        VGI_JWT_ISSUER=ISSUER,
        VGI_JWT_AUDIENCE=AUDIENCE,
        VGI_JWT_JWKS_URI=fixture_url,
        CLOUDFLARE_API_BASE=fixture_url,
        CLOUDFLARE_API_TOKEN="ambient-must-not-be-used",
        CLOUDFLARE_ACCOUNT_ID="ambient-must-not-be-used",
        VGI_DEBUG="1",
    )
    try:
        for service in selected:
            catalog = catalogs[service]
            launcher = (
                ROOT
                / "bin"
                / f"vgi-cloudflare-{service.replace('_', '-') if service != 'all' else 'services'}-worker"
            )
            tokens = [mint(sub=f"tenant-{i}") for i in range(2)]
            bad = [
                "garbage",
                mint(aud="https://wrong.test"),
                mint(iss="https://wrong.test"),
                mint(exp=int(time.time()) - 120),
                mint(typ="JWT"),
            ]
            pieces = tokens[0].split(".")
            bad.append(
                f"{pieces[0]}.{b64(json.dumps({'sub': 'tampered'}).encode())}.{pieces[2]}"
            )
            calls.clear()
            with tempfile.TemporaryDirectory(prefix="cf-hosted-") as tmp:
                log_path = Path(tmp) / "worker.log"
                with socket.socket() as free:
                    free.bind(("127.0.0.1", 0))
                    port = free.getsockname()[1]
                command = [str(launcher), "--http", "--port", str(port)]
                container = f"cf-hosted-{os.getpid()}"
                if args.image:
                    command = [
                        "docker",
                        "run",
                        "--rm",
                        "--name",
                        container,
                        "--network",
                        "host",
                    ]
                    for name in env:
                        if name.startswith(("VGI_", "CLOUDFLARE_")):
                            command.extend(["-e", name])
                    command.extend(["-e", f"PORT={port}", args.image])
                with log_path.open("w") as log:
                    proc = subprocess.Popen(
                        command, cwd=ROOT, env=env, stdout=log, stderr=log
                    )
                url = f"http://127.0.0.1:{port}"

                def request(path="/health", method="GET", token=None):
                    headers = (
                        {} if token is None else {"Authorization": f"Bearer {token}"}
                    )
                    req = urllib.request.Request(
                        url + path, method=method, headers=headers
                    )
                    try:
                        return urllib.request.urlopen(req, timeout=3)
                    except urllib.error.HTTPError as exc:
                        return exc

                try:
                    deadline = time.monotonic() + 30
                    while True:
                        if proc.poll() is not None:
                            raise RuntimeError(log_path.read_text())
                        try:
                            with request(method="HEAD") as response:
                                assert response.status == 200
                            break
                        except OSError:
                            if time.monotonic() > deadline:
                                raise TimeoutError("Hosted worker did not start")
                            time.sleep(0.1)
                    for token in [None, *bad]:
                        with request(token=token) as response:
                            assert response.status == 401, response.status
                            assert (
                                response.headers["WWW-Authenticate"]
                                == 'Bearer error="invalid_token"'
                            )
                            assert response.headers["VGI-Protocol-Versions"].startswith(
                                "vgi.v3=3.4-3.4"
                            )
                    with request(token=tokens[0]) as response:
                        assert response.status == 200
                    config = {**catalog, "url": url, "tokens": tokens}
                    result = subprocess.run(
                        [sys.executable, __file__, "--sql-child"],
                        env={**env, "HOSTED_TEST_CONFIG": json.dumps(config)},
                        text=True,
                        capture_output=True,
                        timeout=60,
                    )
                    assert result.returncode == 0, result.stdout + result.stderr
                    expected_calls = 2 if "d1" in catalog["counts"] else 0
                    assert len(calls) == expected_calls, calls
                    print(
                        f"{service}: Pass authentication passed; {result.stdout.strip()}",
                        flush=True,
                    )
                finally:
                    if args.image:
                        subprocess.run(
                            ["docker", "stop", "-t", "2", container],
                            capture_output=True,
                            timeout=15,
                        )
                    proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()
                logs = log_path.read_text()
                for token in [
                    *tokens,
                    *bad,
                    "tenant-0",
                    "tenant-1",
                    "ambient-must-not-be-used",
                ]:
                    # Tenant names can appear as public JWT principals, but never
                    # as an Authorization header or DuckDB secret field value.
                    if token.startswith("tenant-"):
                        assert f"Bearer {token}" not in logs
                    else:
                        assert token not in logs
            if args.image:
                uid = subprocess.check_output(
                    ["docker", "run", "--rm", "--entrypoint", "id", args.image, "-u"],
                    text=True,
                    timeout=15,
                ).strip()
                assert uid.isdigit() and uid != "0", f"Worker runs as UID {uid}"
            for label, overrides, needle in [
                ("stdio", {}, "only HTTP"),
                ("missing signing key", {"VGI_SIGNING_KEY": ""}, "VGI_SIGNING_KEY"),
                ("short signing key", {"VGI_SIGNING_KEY": "ab"}, "VGI_SIGNING_KEY"),
                ("missing issuer", {"VGI_JWT_ISSUER": ""}, "VGI_JWT_ISSUER"),
                ("missing audience", {"VGI_JWT_AUDIENCE": ""}, "VGI_JWT_AUDIENCE"),
                ("missing JWKS", {"VGI_JWT_JWKS_URI": ""}, "VGI_JWT_JWKS_URI"),
                (
                    "alternate bearer credential",
                    {"VGI_BEARER_TOKENS": "forbidden=caller"},
                    "VGI_BEARER_TOKENS",
                ),
            ]:
                command = [str(launcher), *([] if label == "stdio" else ["--http"])]
                if args.image:
                    command = ["docker", "run", "--rm", "--name", container]
                    for name in {**env, **overrides}:
                        if name.startswith(("VGI_", "CLOUDFLARE_")):
                            command.extend(["-e", name])
                    command.extend(
                        [args.image, "stdio" if label == "stdio" else "http"]
                    )
                try:
                    refused = subprocess.run(
                        command,
                        env={**env, **overrides},
                        text=True,
                        capture_output=True,
                        timeout=15,
                    )
                    assert refused.returncode != 0 and "PORT:" not in refused.stdout, (
                        label
                    )
                    assert needle.lower() in refused.stderr.lower(), (
                        label,
                        refused.stderr,
                    )
                finally:
                    if args.image:
                        subprocess.run(
                            ["docker", "rm", "-f", container],
                            capture_output=True,
                            timeout=15,
                        )
        print(f"Hosted conformance passed for {len(selected)} catalog(s).", flush=True)
    finally:
        fixture.shutdown()
        fixture.server_close()


if __name__ == "__main__":
    if "--sql-child" in sys.argv:
        sql_child()
    else:
        main()
