"""Disposable Compose acceptance check. No credentials on argv, in logs or in rendered YAML."""
import base64
import http.client
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time
import uuid

ROOT = Path(__file__).resolve().parents[2]
SOURCE = "https://github.com/fernandobayit/agent-swarm"
BASE = "ghcr.io/fernandobayit/agent-swarm"
ORIGIN = "http://localhost:18473"


def require(ok, reason):
    if not ok:
        raise SystemExit(reason)


def init(directory):
    for name in ("operator", "bootstrap", "password"):
        (directory / name).write_text(secrets.token_hex(32))
    (directory / "encryption").write_text(base64.b64encode(secrets.token_bytes(32)).decode())
    for role in ("lead", "worker"):
        (directory / (role + "-token")).touch(mode=0o600, exist_ok=False)


def seed(directory, ids, port=18473):
    # No proxy, cookie jar, redirects or existing login state.
    cookie = None

    def request(path, body=None, operator=False, download=False, denied=False):
        nonlocal cookie
        headers = {"Origin": ORIGIN, "Content-Type": "application/json", "Host": "localhost:18473"}
        if operator:
            headers["Authorization"] = "Bearer " + (directory / "operator").read_text()
        elif cookie:
            headers.update(Cookie=cookie, Authorization="Bearer aswt_web_session")
        if isinstance(body, bytes):
            headers.update({"Content-Type": "text/plain", "X-Agent-ID": ids["worker"]})
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
        try:
            conn.request("GET" if body is None else "POST", "/api/" + path,
                         body if body is None or isinstance(body, bytes) else json.dumps(body), headers)
            response = conn.getresponse()
            if denied:
                require(response.status == 403, "Cross-group file URL not denied")
                return
            if download:
                require(response.status == 200 and "attachment" in response.getheader("Content-Disposition", ""),
                        "Unexpected file response")
                return response.read()
            require(response.status in (200, 201), f"{path}: unexpected HTTP {response.status}")
            if path == "auth/bootstrap":
                cookie = response.getheader("Set-Cookie", "").split(";")[0]
                require(cookie.startswith("__Host-swarm_web_session="), "Missing session")
            return json.loads(response.read())
        finally:
            conn.close()

    status = request("auth/status")
    require(status["enabled"] and status["bootstrapAvailable"], "Expected fresh local login")
    request("auth/bootstrap", {"name": "Pilot", "email": "pilot@example.invalid",
                               "password": (directory / "password").read_text(),
                               "bootstrapToken": (directory / "bootstrap").read_text()})
    require(request("auth/status")["authenticated"], "Cookie login failed")
    for role, agent in ids.items():
        issued = request(f"agents/{agent}/token", {"name": "Pilot" + role.title(),
                                                   "isLead": role == "lead"}, operator=True)
        require(issued["agentId"] == agent and issued["plaintext"].startswith("aseph_"), "Token mismatch")
        (directory / (role + "-token")).write_text(issued["plaintext"])

    tasks, groups = {}, {}
    for name, role, group in (("A1", "worker", "Alpha"), ("A2", "lead", "Alpha"), ("B1", "worker", "Beta")):
        key = "shared/" + group.lower() + "/"
        task = request("tasks", {"agentId": ids[role], "task": name, "routingReason": "skill", "key": key, "source": "api",
                                 "dependsOn": list(tasks.values()) if name == "B1" else []})
        require(task["key"] == key and task["agentId"] == ids[role], "Unexpected routing")
        tasks[name] = task["id"]
        route = "session-context/" + task["id"]
        request(route, {"action": "join", "path": key})
        groups[name] = request(route)["groupId"]
    require(groups["A1"] and groups["A1"] == groups["A2"] != groups["B1"] and groups["B1"], "Group mismatch")
    route = "session-context/" + tasks["A1"]
    marker = "pilot-alpha-" + secrets.token_hex(8)
    request(route, {"action": "group", "kind": "decision", "text": marker, "groupId": groups["A1"]})
    request(route, {"action": "session", "kind": "memory", "text": "pilot-private-" + secrets.token_hex(8)})

    # Synthetic published file. The operator seeds it as A1's assignee, never
    # giving either runner permission to upload via unscoped HTTP endpoints.
    content = b"pilot-local-delivery"
    attachment = request("fs/tasks/" + tasks["A1"] + "/files?name=alpha.txt&intent=output",
                         content, operator=True)
    require(attachment["providerId"] == "local-fs", "Expected pilot local filesystem")

    def verify():
        for name, task in tasks.items():
            context = request("session-context/" + task)
            notes = [row["text"] for row in context["notes"]]
            require(any(f["id"] == attachment["id"] for f in context["files"]) == (name != "B1"),
                    "Unexpected delivery visibility")
            url = "session-context/" + task + "/" + attachment["id"]
            if name == "B1":
                request(url, denied=True)
            else:
                require(request(url, download=True) == content, "Delivery mismatch")
            require((marker in notes) == (name != "B1"), "Group leak or missing decision")
            require(any(s.startswith("pilot-private-") for s in notes) == (name == "A1"), "Private leak")
            if name == "B1":
                require(not any("AlphaChild" in s for s in notes), "Child leak")
    verify()
    print("Local login, enrollment and group checks passed", tasks, flush=True)
    return verify


def main():
    require(sys.argv[1:] in (["render"], ["run"]), "Use pilot.py render or pilot.py run")
    os.chdir(ROOT)
    os.umask(0o077)
    rev = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    env = {k: v for k, v in os.environ.items() if not k.startswith(("COMPOSE_", "PILOT_"))}
    for component, suffix in (("API", ""), ("UI", "-ui"), ("WORKER", "-worker")):
        key = f"PILOT_{component}_IMAGE"
        ref = BASE + suffix + ":" + rev
        require(os.getenv(key) == ref, f"Expected {key}={ref}")
        env[key] = ref

    render = sys.argv[1] == "render"
    run_id = secrets.token_hex(8)
    project = "ctxpilot-" + run_id
    directory = Path.home() / project
    ids = {role: str(uuid.uuid4()) for role in ("lead", "worker")}
    env.update(PILOT_DIR=str(directory), PILOT_ID=run_id,
               PILOT_LEAD_ID=ids["lead"], PILOT_WORKER_ID=ids["worker"])
    cmd = ["docker", "compose", "--env-file", "/dev/null", "-p", project, "-f",
           "docker-compose.context-pilot.yml"]
    config = json.loads(subprocess.check_output(cmd + ["config", "--format", "json"], env=env))
    services = config["services"]
    require(set(services) == {"api", "ui", "worker", "lead"}, "Unexpected services")
    for name, service in services.items():
        require(service["pull_policy"] == "never" and "build" not in service, "Mutable image")
        require(service["image"] == env["PILOT_" + ("WORKER" if name == "lead" else name.upper()) + "_IMAGE"],
                "Image mismatch")
        if name != "ui":
            require(not service.get("ports") and list(service["networks"]) == ["private"] and
                    service["environment"]["SESSION_GROUP_CONTEXT"] == "true", "Unsafe context")
    ports = services["ui"]["ports"]
    require(len(ports) == 1 and ports[0]["host_ip"] == "127.0.0.1" and ports[0]["published"] == "18473"
            and config["networks"]["private"]["internal"], "Unsafe networking")
    for role, agent in ids.items():
        service = services[role]
        cfg = service["environment"]
        require(cfg["AGENT_ID"] == agent and cfg["HARNESS_PROVIDER"] == "codex" and
                cfg["AGENT_ROLE"] == role and cfg["MCP_BASE_URL"] == "http://api:3013" and
                json.loads(cfg["AGENT_SWARM_CODEX_RUNNER_ARGV"]) == ["/usr/local/bin/bun", "/pilot.mjs"] and
                [item["source"] for item in service["secrets"]] == [role + "-token"] and
                not any("API_KEY" in name for name in cfg), "Unsafe runner")
    require(config["name"] == project and len(config["volumes"]) == 3 and
            all(v["name"].startswith(project + "_") and not v.get("external")
                for v in config["volumes"].values()), "Unexpected volume")
    print("Validated isolated Compose", project, rev, flush=True)
    if render:
        return

    require(not subprocess.check_output(["git", "status", "--porcelain"]), "Use a clean checkout")
    endpoint = subprocess.check_output(["docker", "context", "inspect", "--format",
                                        "{{.Endpoints.docker.Host}}"], env=env, text=True).strip()
    require(not os.getenv("DOCKER_HOST") and endpoint.startswith("unix://"), "Use a local Docker context")
    for image in sorted({service["image"] for service in services.values()}):
        data = json.loads(subprocess.check_output(["docker", "image", "inspect", image], env=env))[0]
        labels = data["Config"].get("Labels") or {}
        print(image, data["Architecture"], data["Id"])
        require(labels.get("org.opencontainers.image.revision") == rev and
                labels.get("org.opencontainers.image.source") == SOURCE, "Incorrect OCI provenance")
    directory.mkdir(mode=0o700)
    init(directory)
    print("Private pilot files:", directory, flush=True)
    # Keep the generated files outside the checkout for repeatable stop/removal.
    (directory / "compose.env").write_text("".join(f"{k}={v}\n" for k, v in env.items() if k.startswith("PILOT_")))

    def compose(*args):
        subprocess.run(cmd + list(args), env=env, check=True)

    compose("up", "--pull", "never", "--no-build", "-d", "--wait", "--wait-timeout", "180", "api", "ui")
    verify = seed(directory, ids)

    compose("up", "--pull", "never", "--no-build", "-d", "--no-deps", "worker", "lead")
    for role in ids:
        compose("exec", "-T", role, "/bin/sh", "-ec",
                "test -x /usr/local/bin/agent-swarm && test -r /pilot.mjs")
    audit = (ROOT / "scripts/context-pilot/audit.mjs").read_text()
    deadline = time.monotonic() + 240
    while True:
        result = subprocess.run(cmd + ["exec", "-T", "api", "bun", "-e", audit], env=env)
        if not result.returncode:
            break
        require(result.returncode == 10 and time.monotonic() < deadline, "Runner audit failed or timed out")
        time.sleep(4)
    verify()
    print("PASS: simulated inference only. Synthetic local-fs delivery verified.")


if __name__ == "__main__":
    main()
