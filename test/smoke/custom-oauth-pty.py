"""From the repository root run python3 test/smoke/custom-oauth-pty.py.

Drives the real setup CLI in a PTY. All credentials, paths and HTTPS replies
are synthetic. No relay runs, so a save ends with the expected restart warning.
"""
import json
import os
import pty
import re
import select
import shutil
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

# Override the HTTPS and DNS boundaries before loading the CLI. No listener.
BOOT = r"""
import https from 'node:https';
import dns from 'node:dns/promises';
import {syncBuiltinESMExports} from 'node:module';
import {Readable, Writable} from 'node:stream';
dns.lookup = async () => [{address:"93.184.216.34", family:4}];
const issuer = "https://login.example";
https.request = (url, opts, reply) => {
  const request = new Writable({write(buf, enc, done){done()}});
  request.on('finish', () => {
    const data = {
      "https://tools.example/docs": {},
      "https://tools.example/meta": {resource:"https://tools.example/docs",authorization_servers:[issuer]},
      [issuer+"/.well-known/oauth-authorization-server"]: {
        issuer,authorization_endpoint:issuer+"/authorize",token_endpoint:issuer+"/token",
        registration_endpoint:issuer+"/register", code_challenge_methods_supported:["S256"]
      },
      [issuer+"/register"]:{client_id:"pty-client"},
      [issuer+"/token"]:{access_token:"private-access",refresh_token:"private-refresh",expires_in:3600}
    }[url.href];
    if (!data) throw new Error("Unexpected OAuth request");
    const res = Readable.from([Buffer.from(JSON.stringify(data))]);
    res.statusCode = url.pathname==="/docs" ? 401 : 200;
    res.headers = {"www-authenticate":'Bearer resource_metadata="https://tools.example/meta"'};
    reply(res);
  });
  return request;
};
syncBuiltinESMExports();
const {main} = await import("./src/main.ts");
try {await main(["setup","--config",process.env.FIO_CONFIG]);}
catch (e) {
  if (!e.message.startsWith("Restart could not be confirmed")) throw e;
  console.log("Saved offline.");
}
"""
CHOICE = "Choice: "


def visit(root, action):
    file = root / "fio.yaml"
    env = dict(PATH="/usr/bin:/bin", HOME=str(root), XDG_CONFIG_HOME=str(root / "config"),
               FIO_CONFIG=str(file), FIO_DATA_DIR=str(root / "data"),
               TMPDIR=os.getenv("TMPDIR", "/tmp"))
    master, slave = pty.openpty()
    process = subprocess.Popen([shutil.which("node"), "--import", "tsx", "--input-type=module", "-e", BOOT],
                               stdin=slave, stdout=slave, stderr=slave, env=env)
    os.close(slave)
    transcript = b""
    cursor = 0

    def wait(prompt):
        nonlocal transcript, cursor
        start = cursor
        while prompt.encode() not in transcript[start:]:
            assert select.select([master], [], [], 12)[0], "Timed out waiting for " + prompt
            try:
                block = os.read(master, 8192)
            except OSError:
                block = b""
            assert block, "Setup exited before " + prompt
            transcript += block
            assert b"private-" not in transcript, "Terminal exposed a secret"
        cursor = transcript.index(prompt.encode(), start) + len(prompt.encode())
        return transcript[start:cursor].decode()

    def send(value, prompt=CHOICE):
        output = wait(prompt)
        os.write(master, (value + "\r").encode())
        return output

    try:
        send("2")
        if action == "new":
            send("1")
            send("1")
            send("desk", "Bot name: ")
            send("3")
            send("1", "Gateway: ")
            send("123:private-gateway", "Telegram bot token (hidden): ")
            send("42", "Telegram user IDs (comma-separated): ")
            send("2")
            send("c", "Harness: ")
            send("/bin/false", "Installed ACP executable: ")
            send("[]", "Arguments as a JSON list [[]]: ")
            send("4")
        else:
            send("2")
            send("1", "Bot number: ")
            send("3")
        menu = send("5")
        if action != "new":
            assert "docs (custom, OAuth)" in menu, "Saved OAuth method missing on reopen"
        send("docs", "Server name (use the same name to edit): ")
        send("https://tools.example/docs", "HTTPS URL: ")
        method = "Authentication: " if action == "new" else "Authentication (Enter to keep): "
        if action == "key":
            send("2", method)
            send("private-key", "API key or Bearer token (hidden): ")
        elif action == "keep":
            send("", method)
        else:
            send("3", method)
            text = wait("page fails to load (hidden): ")
            authorize = re.search(r"https://login\.example/authorize\?\S+", text)[0]
            params = parse_qs(urlsplit(authorize).query)
            callback = params["redirect_uri"][0] + "?code=private-code&state=" + params["state"][0]
            os.write(master, (callback + ("\x03" if action == "cancel" else "\r")).encode())
        send("b" if action == "discard" else "s")
        send("b" if action == "key" else "s")
        send("s")
        send("s")
        wait("Saved offline." if action in ("new", "edit") else "Nothing to save.")
        assert process.wait(timeout=5) == 0
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
        os.close(master)
    yaml = file.read_text()
    assert "private-" not in yaml and "pty-client" not in yaml
    ref = re.search(r"FIO_SAVED_LOGIN_[A-F0-9_]+", yaml)[0]
    saved = root / "data" / "credentials" / ref
    assert saved.stat().st_mode & 0o777 == 0o600
    grant = json.loads(saved.read_text())
    assert grant["access"] == "private-access" and "pending" not in grant
    return yaml, set(saved.parent.iterdir())


with tempfile.TemporaryDirectory(dir=".", prefix=".pty-") as directory:
    root = Path(directory).resolve()
    new = visit(root, "new")
    for action in ("cancel", "discard", "key", "keep"):
        assert visit(root, action) == new
    edit = visit(root, "edit")
    assert edit[0] != new[0] and len(edit[1] - new[1]) == 1
    assert visit(root, "keep") == edit
    print("PASS New, reopen, Ctrl+C, discard, keep, Edit, save and reopen")
