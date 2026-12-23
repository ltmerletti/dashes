import { readdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import { dockerCli } from '../src/workspace/docker-cli.js'
import { DockerWorkspace, type WorkspaceRun } from '../src/workspace/docker-workspace.js'
import { browserLimits } from '../src/service.js'
import { egressProxySource } from '../src/workspace/egress-proxy.js'

const enabled = process.env.DASHES_DOCKER_SMOKE === '1'

function dockerOptions() {
  return {
    image: process.env.DASHES_WORKSPACE_IMAGE,
    socket: process.env.DASHES_DOCKER_SOCKET,
    binary: process.env.DASHES_DOCKER_BINARY,
  }
}

async function shell(run: WorkspaceRun, command: string) {
  const output = await run.execute({ op: 'shell', command })
  expect(output.exitCode, output.stderr).toBe(0)
  return output.stdout.trim()
}

async function write(run: WorkspaceRun, path: string, content: string) {
  const output = await run.execute({ op: 'write', path, content })
  expect(output.exitCode, output.stderr).toBe(0)
}

async function listLabeledResources(stateDir: string) {
  const opts = dockerOptions()
  const cli = dockerCli(
    opts.binary ?? '/usr/local/bin/docker',
    opts.socket ?? '/var/run/docker.sock',
    join(stateDir, 'docker-client'),
  )
  const limits = { timeoutMs: 10_000, outputBytes: 64 * 1024 }
  const containers = await cli(
    ['ps', '-a', '--filter', 'label=dashes.workspace=true', '--format', '{{.Names}}'],
    limits,
  )
  const networks = await cli(
    ['network', 'ls', '--filter', 'label=dashes.workspace=true', '--format', '{{.Name}}'],
    limits,
  )
  return {
    containers: containers.stdout
      .toString('utf8')
      .split('\n')
      .filter((line) => line.startsWith('dashes-worker-') || line.startsWith('dashes-proxy-')),
    networks: networks.stdout
      .toString('utf8')
      .split('\n')
      .filter((line) => line.startsWith('dashes-net-')),
  }
}

describe.runIf(enabled)('Docker worker isolation', () => {
  test('two concurrent jobs, loopback fixture, script reuse, and independent cancellation', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dashes-workspace-'))
    const config = { stateDir, ...dockerOptions() }
    const workspace = new DockerWorkspace(config)
    const runs: WorkspaceRun[] = []
    const open = async (job: string) => {
      const run = await workspace.open(job)
      runs.push(run)
      return run
    }

    const secret = process.env.DASHES_WORKSPACE_SMOKE_SECRET
    process.env.DASHES_WORKSPACE_SMOKE_SECRET = 'synthetic-host-only'
    try {
      const [a, b] = await Promise.all([open('job-a'), open('job-b')])
      await expect(workspace.open('job-a')).rejects.toThrow(/already has a run/)
      await Promise.all([write(a, 'only-a', 'a'), write(b, 'only-b', 'b')])
      const markers = await Promise.all([
        shell(a, 'test ! -e /workspace/only-b && cat /workspace/only-a'),
        shell(b, 'test ! -e /workspace/only-a && cat /workspace/only-b'),
      ])
      expect(markers).toEqual(['a', 'b'])
      await expect(a.execute({ op: 'read', path: '../job-b.tar' })).rejects.toThrow()
      await expect(b.execute({ op: 'read', path: '/workspaces/only-a' })).rejects.toThrow()
      await shell(a, 'ln -s /etc os-files')
      expect((await a.execute({ op: 'read', path: 'os-files/passwd' })).exitCode).not.toBe(0)
      await shell(a, 'rm os-files')

      for (const run of [a, b]) {
        await shell(
          run,
          [
            'set -eu',
            'test "$(id -u)" = 1000',
            'test ! -e /var/run/docker.sock',
            'test "${DASHES_WORKSPACE_SMOKE_SECRET-unset}" = unset',
            'test ! -e /workspace/job-b.tar',
            'test ! -w /etc',
            'grep -q "^NoNewPrivs:[[:space:]]*1$" /proc/self/status',
            'grep -q "^CapEff:[[:space:]]*0000000000000000$" /proc/self/status',
            'stat -f -c %T /workspace | grep -qx tmpfs',
            'python3 -I -c "import socket; assert [name for _, name in socket.if_nameindex()] == [\'lo\']"',
          ].join('\n'),
        )
      }

      await write(a, 'fixture.json', '{"observed":"smoke-ok"}')
      await write(
        a,
        'parse.py',
        [
          '#!/usr/local/bin/python3',
          'import json, sys',
          'assert json.load(open(sys.argv[1]))["observed"] == "smoke-ok"',
          'print("script reused")',
          '',
        ].join('\n'),
      )
      const transport = await shell(
        a,
        [
          'set -eu',
          'python3 -I -m http.server 8080 --bind 127.0.0.1 >/tmp/fixture.log 2>&1 &',
          'fixture=$!',
          'trap \'kill "$fixture" 2>/dev/null || true\' EXIT',
          'if command -v curl >/dev/null; then',
          '  curl -fsS --retry 5 --retry-connrefused --max-time 4 -o result.json http://127.0.0.1:8080/fixture.json',
          '  echo curl',
          'else',
          process.env.DASHES_WORKSPACE_REQUIRE_CURL === '1' ? '  exit 42' : '  echo "Python HTTP"',
          "  python3 -I -c \"import os, pathlib, time, urllib.request as u; [time.sleep(.05) for _ in range(20) if not os.path.exists('/tmp/fixture.log')]; time.sleep(.3); pathlib.Path('result.json').write_bytes(u.urlopen('http://127.0.0.1:8080/fixture.json', timeout=2).read())\"",
          'fi',
          'python3 parse.py result.json',
        ].join('\n'),
      )
      expect(transport).toMatch(/^(curl|Python HTTP)\nscript reused$/)
      await a.checkpoint()

      const nextA = await new DockerWorkspace(config).open('job-a')
      runs.push(nextA)
      expect(await shell(nextA, 'test ! -e /tmp/fixture.log && python3 parse.py result.json')).toBe(
        'script reused',
      )
      await write(nextA, 'only-a', 'uncommitted')
      const sleeping = nextA.execute({ op: 'shell', command: 'sleep 40' }).then(
        () => false,
        () => true,
      )
      const survivor = shell(b, 'sleep 1 && cat only-b')
      await new Promise((resolve) => setTimeout(resolve, 300))
      await nextA.cancel()
      expect(await sleeping).toBe(true)
      expect(await survivor).toBe('b')
      await expect(nextA.execute({ op: 'list', path: '.' })).rejects.toThrow(/closed/)
      await b.checkpoint()
      const reopened = await open('job-a')
      expect(await shell(reopened, 'cat only-a')).toBe('a')
    } finally {
      if (secret === undefined) delete process.env.DASHES_WORKSPACE_SMOKE_SECRET
      else process.env.DASHES_WORKSPACE_SMOKE_SECRET = secret
      await Promise.all(runs.map((run) => run.cancel()))
      await rm(stateDir, { recursive: true, force: true })
    }
  }, 90_000)

  test('command timeout and output overflow are recoverable and kill spawned processes', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dashes-recover-'))
    const workspace = new DockerWorkspace({
      stateDir,
      ...dockerOptions(),
      commandTimeoutMs: 1_500,
      requestLimit: 20,
    })
    const run = await workspace.open('recover-job')
    try {
      const timedOut = await run.execute({
        op: 'shell',
        command: 'echo "runaway-marker" > /tmp/pid-tag; sleep 60 & sleep 60 & wait',
      })
      expect(timedOut.exitCode).toBe(124)
      expect(timedOut.stderr).toMatch(/timed out/)
      // Verify the container is still usable and no sleep 60 process survived.
      const remaining = await shell(run, 'ps -eo args | grep "[s]leep 60" || true')
      expect(remaining).toBe('')

      const overflow = await run.execute({
        op: 'shell',
        command: "python3 -c \"import sys; sys.stdout.write('A' * 200000)\"",
      })
      expect(overflow.exitCode).toBe(125)
      expect(overflow.stderr).toMatch(/output limit/)
      expect(await shell(run, 'echo still-alive')).toBe('still-alive')
      await run.checkpoint()
    } finally {
      await run.cancel()
      await rm(stateDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('saves and restores a large folder without holding it in memory', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dashes-large-'))
    const workspace = new DockerWorkspace({ stateDir, ...dockerOptions(), memoryMb: 4096, workspaceSizeMb: 2048 })
    const sum = "find . -type f | sort | xargs cat | sha256sum"
    let run = await workspace.open('large-job')
    let most = 0
    const before = process.memoryUsage().rss
    const watch = setInterval(() => (most = Math.max(most, process.memoryUsage().rss - before)), 10)
    try {
      await shell(run, 'for n in 1 2 3; do head -c 300000000 /dev/urandom > big-$n; done; mkdir many; cd many; seq 1 20000 | split -l 1 -a 4')
      const saved = await shell(run, sum)
      await run.checkpoint()
      run = await workspace.open('large-job')
      expect(await shell(run, sum)).toBe(saved)
      expect(most).toBeLessThan(200 * 1024 ** 2)
    } finally {
      clearInterval(watch)
      await run.cancel()
      await rm(stateDir, { recursive: true, force: true })
    }
  }, 180_000)

  test('checkpoint keeps links without following them, skips special files, and survives unreadable and changing ones', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dashes-symlink-'))
    const workspace = new DockerWorkspace({ stateDir, ...dockerOptions() })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    let run: WorkspaceRun | undefined
    try {
      run = await workspace.open('symlink-job')
      await write(run, 'keep.txt', 'kept')
      await shell(
        run,
        [
          'set -eu',
          'ln -s /etc/passwd escape-link',
          'ln -s keep.txt internal-link',
          'ln -s /nonexistent dangling-link',
          'mkfifo pipe-entry',
          'printf "#!/bin/sh\\necho ok\\n" > script.sh',
          'chmod 700 script.sh',
          'mkdir shut && echo inside > shut/file && chmod 000 shut',
          'echo secret > unreadable && chmod 000 unreadable',
          '(while :; do date >> busy.log; done) >/dev/null 2>&1 &',
        ].join('\n'),
      )
      await run.checkpoint()
      expect(warn).toHaveBeenCalled()
      const warningText = warn.mock.calls.map((args) => args.join(' ')).join('\n')
      expect(warningText).toContain('pipe-entry')

      run = await workspace.open('symlink-job')
      expect(await shell(run, 'cat keep.txt')).toBe('kept')
      const listing = await shell(run, 'ls -a /workspace | sort')
      expect(listing.split('\n')).toEqual(
        ['.', '..', 'busy.log', 'dangling-link', 'escape-link', 'internal-link', 'keep.txt', 'script.sh', 'shut', 'unreadable'],
      )
      expect(await shell(run, 'readlink escape-link && cat internal-link')).toBe('/etc/passwd\nkept')
      expect(await shell(run, 'chmod 700 shut unreadable && cat shut/file unreadable')).toBe('inside\nsecret')
      expect(await shell(run, 'test -x script.sh && echo exec-ok')).toBe('exec-ok')
      await run.cancel()
      run = undefined
    } finally {
      warn.mockRestore()
      if (run) await run.cancel()
      await rm(stateDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('egress proxy allows public HTTP/HTTPS, blocks private/metadata/gateway/siblings/bypass, logs minimally, and cleans up', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dashes-egress-'))
    const opts = dockerOptions()
    const cli = dockerCli(
      opts.binary ?? '/usr/local/bin/docker',
      opts.socket ?? '/var/run/docker.sock',
      join(stateDir, 'docker-client'),
    )
    const workspace = new DockerWorkspace({ stateDir, ...opts, egress: true })
    const runs: WorkspaceRun[] = []
    try {
      const [a, b] = await Promise.all([workspace.open('egress-a'), workspace.open('egress-b')])
      runs.push(a, b)

      // Inspect exact container/network topology and Docker gateway IPs.
      const netInspect = await cli(
        ['network', 'ls', '--filter', 'label=dashes.workspace=true', '--format', '{{.Name}}'],
        { timeoutMs: 10_000, outputBytes: 16_384 },
      )
      const createdNets = netInspect.stdout
        .toString('utf8')
        .split('\n')
        .filter((n) => n.startsWith('dashes-net-'))
      expect(createdNets.length).toBeGreaterThanOrEqual(2)

      const bridgeGatewayRaw = await cli(
        ['network', 'inspect', '--format', '{{range .IPAM.Config}}{{.Gateway}}{{end}}', 'bridge'],
        { timeoutMs: 10_000, outputBytes: 4096 },
      )
      const bridgeGateway = bridgeGatewayRaw.stdout.toString('utf8').trim()

      // Discover sibling container IP on its own internal network.
      const bIp = await shell(b, "hostname -i | awk '{print $1}'")
      const aGateway = await shell(a, "python3 -c \"import ipaddress, socket; ip=ipaddress.ip_address(socket.gethostbyname(socket.gethostname())); print(str(next(ipaddress.ip_network(f'{ip}/24', strict=False).hosts())))\"")

      // Confirm proxy environment variables are present (upper and lower case).
      const envCheck = await shell(
        a,
        'test -n "$HTTP_PROXY" && test -n "$HTTPS_PROXY" && test -n "$http_proxy" && test -n "$https_proxy" && echo env-ok',
      )
      expect(envCheck).toBe('env-ok')

      // 1. Public HTTPS fetch works via curl.
      const httpsBody = await shell(a, 'curl -fsS --max-time 15 https://example.com')
      expect(httpsBody.toLowerCase()).toContain('example domain')

      // 2. Public plain HTTP fetch works via curl.
      const httpBody = await shell(a, 'curl -fsS --max-time 15 http://example.com')
      expect(httpBody.toLowerCase()).toContain('example domain')

      // 3. Direct connection ignoring proxy fails (no route out of --internal network).
      const directCurl = await a.execute({
        op: 'shell',
        command: 'curl -fsS --noproxy "*" --max-time 3 https://example.com',
      })
      expect(directCurl.exitCode).not.toBe(0)
      const directSocket = await a.execute({
        op: 'shell',
        command: "python3 -c \"import socket; socket.create_connection(('1.1.1.1', 443), timeout=2)\"",
      })
      expect(directSocket.exitCode).not.toBe(0)

      // 4. Denied destinations (metadata, host.docker.internal, gateways, private, CGNAT, benchmarking, IPv6 transition, sibling, bad ports).
      const deniedTargets = [
        'http://169.254.169.254/latest/meta-data/',
        'https://169.254.169.254/latest/meta-data/',
        'http://host.docker.internal/',
        'https://host.docker.internal/',
        'http://gateway.docker.internal/',
        `http://${aGateway}/`,
        `http://${bridgeGateway}/`,
        `http://${bIp}/`,
        'http://127.0.0.1/',
        'http://10.0.0.1/',
        'http://172.16.0.1/',
        'http://192.168.1.1/',
        'http://100.64.0.1/',
        'http://198.18.0.1/',
        'http://2130706433/',
        'http://0177.0.0.1/',
        'http://[::ffff:127.0.0.1]/',
        'http://[64:ff9b::169.254.169.254]/',
        'http://[2002:7f00:0001::]/',
        'http://example.com:8080/',
        'https://example.com:8443/',
      ]
      for (const target of deniedTargets) {
        const res = await a.execute({
          op: 'shell',
          command: `curl --noproxy '' -sS -o /tmp/deny.out -w '%{http_code}' --max-time 5 '${target}'`,
        })
        if (target.startsWith('https://')) {
          expect(res.exitCode, `expected CONNECT denial for ${target}`).not.toBe(0)
          expect(res.stderr, `expected 403 CONNECT response for ${target}`).toContain('response 403')
        } else {
          expect(res.stdout.trim(), `expected 403 for ${target}, got ${res.stdout} ${res.stderr}`).toBe('403')
        }
      }

      // Direct connection to sibling container IP also fails.
      const directSibling = await a.execute({
        op: 'shell',
        command: `python3 -c "import socket; socket.create_connection(('${bIp}', 80), timeout=2)"`,
      })
      expect(directSibling.exitCode).not.toBe(0)

      // 5. Verify proxy logs contain only host, port, decision (no secret path/query/header).
      await a.execute({
        op: 'shell',
        command: 'curl -sS --max-time 5 -H "X-Secret: topsecret-hdr" "http://169.254.169.254/secret-path?tok=topsecret-q" >/dev/null || true',
      })
      const proxyList = await cli(
        ['ps', '--filter', 'label=dashes.workspace=true', '--format', '{{.Names}}'],
        { timeoutMs: 10_000, outputBytes: 4096 },
      )
      const proxyNames = proxyList.stdout
        .toString('utf8')
        .split('\n')
        .filter((n) => n.startsWith('dashes-proxy-'))
      expect(proxyNames.length).toBeGreaterThanOrEqual(2)
      let sawLog = false
      for (const pName of proxyNames) {
        const logs = await cli(['logs', pName], { timeoutMs: 10_000, outputBytes: 64 * 1024 })
        const lines = (logs.stdout.toString('utf8') + '\n' + logs.stderr.toString('utf8'))
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
        expect(lines.join('\n')).not.toContain('secret-path')
        expect(lines.join('\n')).not.toContain('topsecret-q')
        expect(lines.join('\n')).not.toContain('topsecret-hdr')
        for (const line of lines) {
          const parsed = JSON.parse(line) as Record<string, unknown>
          expect(Object.keys(parsed).sort()).toEqual(['decision', 'host', 'port'])
          expect(['allow', 'deny']).toContain(parsed.decision)
          sawLog = true
        }
      }
      expect(sawLog).toBe(true)

      // 6. Cancel run A and verify run B keeps fetching public HTTPS.
      await a.cancel()
      const bHttps = await shell(b, 'curl -fsS --max-time 15 https://example.com')
      expect(bHttps.toLowerCase()).toContain('example domain')

      // 7. Checkpoint run B and confirm zero containers, networks, or lock files remain.
      await b.checkpoint()
      runs.length = 0
      const leftovers = await listLabeledResources(stateDir)
      expect(leftovers.containers).toEqual([])
      expect(leftovers.networks).toEqual([])
      const files = await readdir(stateDir)
      expect(files.filter((f) => f.endsWith('.lock'))).toEqual([])
    } finally {
      await Promise.all(runs.map((run) => run.cancel().catch(() => undefined)))
      await rm(stateDir, { recursive: true, force: true })
    }
  }, 120_000)

  test('egress proxy refuses redirects to private addresses, DNS rebinding, and enforces byte/connection limits', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dashes-proxy-self-'))
    const opts = dockerOptions()
    const cli = dockerCli(
      opts.binary ?? '/usr/local/bin/docker',
      opts.socket ?? '/var/run/docker.sock',
      join(stateDir, 'docker-client'),
    )
    const testScript = String.raw`
import http.server, ipaddress, json, os, socket, subprocess, sys, threading, time, urllib.request, urllib.error
ns = {}
exec(sys.stdin.read(), ns)

# 1. Unit-check non-public IP blocking directly.
blocked = {ipaddress.ip_address("198.51.100.7")}
bad_ips = [
    "0.0.0.0", "10.0.0.1", "100.64.0.1", "127.0.0.1", "169.254.169.254",
    "172.16.0.1", "192.168.1.1", "198.18.0.1", "224.0.0.1", "240.0.0.1",
    "255.255.255.255", "198.51.100.7",
    "::", "::1", "::ffff:127.0.0.1", "::ffff:1.1.1.1", "64:ff9b::169.254.169.254",
    "64:ff9b:1::1", "2002:7f00:1::", "2001::1", "fc00::1", "fd00:ec2::254",
    "fe80::1", "fec0::1", "ff02::1", "2001:db8::1",
]
for raw in bad_ips:
    assert not ns["is_public_ip"](ipaddress.ip_address(raw), blocked), f"should block {raw}"
for raw in ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]:
    assert ns["is_public_ip"](ipaddress.ip_address(raw), blocked), f"should allow {raw}"

# 2. Anti-rebinding: mixed [public, private] DNS result is denied; connect receives literal IP.
state = ns["ProxyState"](8, 2.0, 5.0, 1024 * 1024, ipaddress.ip_network("127.0.0.0/8"), blocked)
orig_gai = socket.getaddrinfo
socket.getaddrinfo = lambda host, port, type=0: [
    (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port)),
    (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.169.254", port)),
]
try:
    try:
        ns["resolve_and_connect"]("rebind.example", 80, state)
        raise AssertionError("expected mixed DNS denial")
    except ns["DenyError"] as err:
        assert err.status == 403
finally:
    socket.getaddrinfo = orig_gai

# 3. Verify redirect to private address is refused when client follows redirects through proxy.
class RedirectHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(302)
        self.send_header("Location", "http://169.254.169.254/latest/meta-data/")
        self.end_headers()
    def log_message(self, *args):
        pass

upstream = http.server.HTTPServer(("127.0.0.1", 0), RedirectHandler)
up_port = upstream.server_address[1]
threading.Thread(target=upstream.serve_forever, daemon=True).start()

# Start proxy on loopback with a tiny byte limit test next.
def start_proxy(port, max_conns=8, max_bytes=1024*1024):
    st = ns["ProxyState"](max_conns, 2.0, 5.0, max_bytes, ipaddress.ip_network("127.0.0.0/8"), blocked)
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", port))
    srv.listen(32)
    actual_port = srv.getsockname()[1]
    def loop():
        while not st.stopping:
            srv.settimeout(0.2)
            try:
                c, a = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(target=ns["handle_client"], args=(c, a, st), daemon=True).start()
    threading.Thread(target=loop, daemon=True).start()
    return st, srv, actual_port

# Allow only the simulated redirect server via a patched validate step so curl hits proxy twice:
# first request redirects to 169.254.169.254, second request MUST be refused with 403 by the proxy!
orig_validate = ns["resolve_and_connect"]
def fake_public_first(host, port, st):
    if host == "public-redirect.example":
        s = socket.create_connection(("127.0.0.1", up_port), timeout=2)
        return host, s
    return orig_validate(host, port, st)
ns["resolve_and_connect"] = fake_public_first

st1, srv1, p1 = start_proxy(0, max_conns=8, max_bytes=1024*1024)
try:
    res = subprocess.run(
        ["curl", "-sS", "-L", "-o", "/dev/null", "-w", "%{http_code}", "-x", f"http://127.0.0.1:{p1}", "http://public-redirect.example/start"],
        capture_output=True, text=True, timeout=5,
    )
    assert res.stdout.strip() == "403", f"redirect should be 403, got {res.stdout!r} {res.stderr!r}"
finally:
    st1.stopping = True
    srv1.close()

# 4. Byte limit test (max_bytes=50 denies second request with 429).
st2, srv2, p2 = start_proxy(0, max_conns=8, max_bytes=50)
try:
    r1 = subprocess.run(["curl", "-sS", "-i", "-x", f"http://127.0.0.1:{p2}", "http://public-redirect.example/a"], capture_output=True, text=True, timeout=5)
    r2 = subprocess.run(["curl", "-sS", "-o", "/dev/null", "-w", "%{http_code}", "-x", f"http://127.0.0.1:{p2}", "http://public-redirect.example/b"], capture_output=True, text=True, timeout=5)
    assert r2.stdout.strip() == "429", f"expected 429 byte limit, got {r2.stdout!r} {r2.stderr!r}"
finally:
    st2.stopping = True
    srv2.close()

# 5. Connection limit test (max_conns=1 returns 503 for second concurrent request).
st3, srv3, p3 = start_proxy(0, max_conns=1, max_bytes=1024*1024)
try:
    holder = socket.create_connection(("127.0.0.1", p3), timeout=2)
    time.sleep(0.1)
    r = subprocess.run(["curl", "-sS", "-o", "/dev/null", "-w", "%{http_code}", "-x", f"http://127.0.0.1:{p3}", "http://example.com/"], capture_output=True, text=True, timeout=5)
    holder.close()
    assert r.stdout.strip() == "503", f"expected 503 conn limit, got {r.stdout!r} {r.stderr!r}"
finally:
    st3.stopping = True
    srv3.close()
    upstream.shutdown()

print("proxy-self-checks-ok")
`
    try {
      const result = await cli(
        [
          'run',
          '--rm',
          '--label',
          'dashes.workspace=true',
          '--network=none',
          '--interactive',
          opts.image ?? 'dashes-worker:dev',
          '/usr/local/bin/python3',
          '-I',
          '-S',
          '-B',
          '-c',
          testScript,
        ],
        { timeoutMs: 30_000, outputBytes: 64 * 1024, input: Buffer.from(egressProxySource) },
      )
      expect(result.code, result.stderr.toString('utf8')).toBe(0)
      expect(result.stdout.toString('utf8').trim()).toBe('proxy-self-checks-ok')
    } finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  }, 60_000)

  test('a service listening on the Docker host is unreachable, directly or through the proxy', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dashes-host-'))
    const opts = dockerOptions()
    const cli = dockerCli(
      opts.binary ?? '/usr/local/bin/docker',
      opts.socket ?? '/var/run/docker.sock',
      join(stateDir, 'probe-client'),
    )
    const limits = { timeoutMs: 15_000, outputBytes: 64 * 1024 }
    const probe = 'dashes-host-probe-' + process.pid
    const listen = ['-m', 'http.server', '18099', '--bind', '0.0.0.0', '--directory', '/usr/share']
    const started = await cli(
      ['run', '-d', '--rm', '--label=dashes.workspace=true', '--name', probe, '--network=host']
        .concat('--entrypoint=python3', opts.image ?? 'python:3.13-alpine', listen),
      limits,
    )
    expect(started.code, started.stderr.toString()).toBe(0)
    const run = await new DockerWorkspace({ stateDir, ...opts, egress: true }).open('host')
    try {
      const status = "curl -s -o /dev/null -m 3 -w '%{http_code}'"
      // The listener works from the host itself, so a failure below means isolation and not a dead server.
      const control = await cli(['exec', probe, 'sh', '-c', `${status} http://127.0.0.1:18099/`], limits)
      expect(control.stdout.toString()).toBe('200')
      const ip = await shell(run, 'python3 -c "import os;print(os.environ[\'HTTP_PROXY\'].split(\'/\')[2].split(\':\')[0])"')
      const gateway = ip.replace(/\.\d+$/, '.1')
      expect(await shell(run, `${status} --noproxy '*' http://${gateway}:18099/ || true`)).toBe('000')
      expect(await shell(run, `${status} http://${gateway}:18099/ || true`)).toBe('403')
      // Tools an agent installs in its own folder must run.
      expect(await shell(run, "printf '#!/bin/sh\\necho ran\\n' > t && chmod +x t && ./t")).toBe('ran')
    } finally {
      await run.cancel()
      await cli(['stop', '-t', '1', probe], limits)
      await rm(stateDir, { recursive: true, force: true })
    }
  }, 60_000)

  test.runIf(process.env.DASHES_BROWSER_IMAGE)('a browser runs page scripts and stays behind the filter', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dashes-browser-'))
    const image = process.env.DASHES_BROWSER_IMAGE
    const options = { stateDir, ...dockerOptions(), image, memoryMb: 2048, ...browserLimits }
    const run = await new DockerWorkspace(options).open('browser')
    try {
      await write(run, 'index.html', '<title>Shop</title><a href="/item/1"></a><script>document.links[0].textContent = "Pi " + 2 * 2</script>')
      const serve = 'python3 -m http.server 8080 --bind 127.0.0.1 >/dev/null 2>&1 & trap "kill $!" EXIT; sleep 1; '
      const page = await shell(run, serve + 'browse http://127.0.0.1:8080/')
      expect(page).toContain('Shop\nhttp://127.0.0.1:8080/ (HTTP 200)')
      expect(page).toContain('Pi 4 | http://127.0.0.1:8080/item/1')
      const script = 'const { open, visit, read } = require("browser"); open().then(async ({ browser, page }) => { await visit(page, "http://127.0.0.1:8080/"); console.log((await read(page)).title); await browser.close() })'
      expect(await shell(run, `${serve}node -e '${script}'`)).toBe('Shop')
      // An error page counts as a failed command, so it can never prove a quiet report.
      expect((await run.execute({ op: 'shell', command: serve + 'browse http://127.0.0.1:8080/none' })).exitCode).toBe(1)
      for (const url of ['http://192.168.1.1/', 'http://169.254.169.254/', 'http://host.docker.internal/']) {
        const refused = await run.execute({ op: 'shell', command: `browse ${url}` })
        expect(refused.exitCode).toBe(1)
        // Chromium skips the proxy for link-local addresses, and the container has no route to them.
        expect(refused.stdout + refused.stderr).toMatch(/dashes-proxy: destination|ERR_ADDRESS_UNREACHABLE/)
      }
    } finally {
      await run.cancel()
      await rm(stateDir, { recursive: true, force: true })
    }
  }, 120_000)

  test.runIf(process.env.DASHES_BROWSER_IMAGE)('the browser leaves a site alone once it refuses, and saves pictures', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dashes-browser-'))
    const image = process.env.DASHES_BROWSER_IMAGE
    const options = { stateDir, ...dockerOptions(), image, memoryMb: 2048, ...browserLimits }
    const server = `
import http.server, struct, zlib
def chunk(kind, data):
    return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
png = b'\\x89PNG\\r\\n\\x1a\\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 300, 300, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress((b'\\0' + b'\\xff\\0\\0' * 300) * 300)) + chunk(b'IEND', b'')
class Site(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        with open('asked.txt', 'a') as asked: asked.write(self.path + '\\n')
        status, kind, body = 200, 'text/html', b'<title>Shop</title><p>Welcome</p><img src="/red.png" alt="A red square">'
        if self.path == '/red.png': kind, body = 'image/png', png
        if self.path.startswith('/search'): status, body = 403, b'<title>No</title>Access denied'
        if self.path.startswith('/rules'): body = b'<p>Use by an unauthorized AI agent violates our terms.</p>'
        self.send_response(status); self.send_header('content-type', kind); self.end_headers(); self.wfile.write(body)
    def log_message(self, *args): pass
http.server.ThreadingHTTPServer(('127.0.0.1', 8080), Site).serve_forever()
`
    const run = await new DockerWorkspace(options).open('browser')
    try {
      await write(run, 'site.py', server)
      const browse = async (args: string) => {
        const command = `rm -f asked.txt; python3 site.py & trap "kill $!" EXIT; sleep 1; browse ${args}`
        const { exitCode, stdout } = await run.execute({ op: 'shell', command })
        const asked = await shell(run, 'grep -v favicon asked.txt || true')
        return { exitCode, stdout, asked: asked.split('\n').filter(Boolean) }
      }
      const site = 'http://127.0.0.1:8080'

      const seen = await browse(`--pictures shots ${site}/`)
      expect(seen.stdout).toMatch(/shots\/1-page\.jpg \| \d+x\d+ \| the page as it looks/)
      expect(seen.stdout).toContain('shots/1-1.jpg | 300x300 | A red square')
      // The picture is the one the page loaded, not a second request.
      expect(seen.asked).toEqual(['/', '/red.png'])
      const look = await run.execute({ op: 'look', path: 'shots/1-1.jpg' })
      expect(Buffer.from(look.stdout, 'base64').subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]))

      expect(await browse(`${site}/search?q=pi`)).toMatchObject({
        exitCode: 1,
        stdout: expect.stringContaining('This site refused the browser'),
        asked: ['/search?q=pi'],
      })
      expect(await browse(`${site}/search?q=pie`)).toMatchObject({
        exitCode: 1,
        stdout: expect.stringContaining('Not opened, because 127.0.0.1/search turned the browser away'),
        asked: [],
      })
      expect((await browse(`--anyway ${site}/search?q=pie`)).asked).toEqual(['/search?q=pie'])
      expect((await browse(`${site}/item`)).exitCode).toBe(0)

      expect((await browse(`${site}/rules`)).stdout).toContain('says AI agents may not use it')
      expect(await browse(`--anyway ${site}/`)).toMatchObject({ exitCode: 1, asked: [] })
    } finally {
      await run.cancel()
      await rm(stateDir, { recursive: true, force: true })
    }
  }, 180_000)

  test.runIf(process.env.DASHES_BROWSER_IMAGE)('a check asks the owner, and their tap clears it for the next run', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dashes-page-'))
    const image = process.env.DASHES_BROWSER_IMAGE
    const options = { stateDir, ...dockerOptions(), image, memoryMb: 2048, ...browserLimits }
    const server = `
import http.server
BOX = b'<button style="width:600px;height:200px" onclick="document.cookie=\\'%s=ok;path=/\\';location.reload()">tick</button>'
CONTENT = b'<p>%s deals</p>'
class Site(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        jar = self.headers.get('Cookie') or ''
        name = 'frame' if 'frame' in self.path else 'plain'
        passed = name + '=ok' in jar
        if self.path == '/box':
            return self.reply(200, 'text/html', BOX % b'frame')
        if passed:
            return self.reply(200, 'text/html', b'<title>Deals</title>' + CONTENT % name.encode())
        # A check page: the frame one has a box in a frame, the plain one only a box for a person.
        frame = b'<iframe src="/box" style="width:600px;height:200px;border:0"></iframe><script>setTimeout(() => location.reload(), 1500)</script>' if name == 'frame' else (BOX % b'plain')
        self.reply(200, 'text/html', b'<title>Just a moment...</title>' + frame)
    def reply(self, status, kind, body):
        self.send_response(status); self.send_header('content-type', kind); self.end_headers(); self.wfile.write(body)
    def log_message(self, *args): pass
http.server.ThreadingHTTPServer(('127.0.0.1', 8080), Site).serve_forever()
`
    const run = await new DockerWorkspace(options).open('browser')
    const page = new URL(run.page!).pathname
    const at = (path: string) => `http://127.0.0.1:${new URL(run.page!).port}${page}${path}`
    try {
      await write(run, 'site.py', server)
      // The site has to outlive the command, because the page is used after it returns.
      expect(await shell(run, 'nohup python3 site.py >/dev/null 2>&1 & sleep 1; echo up')).toBe('up')

      const asked = await run.execute({ op: 'shell', command: 'browse http://127.0.0.1:8080/plain' })
      expect(asked.exitCode, asked.stderr).toBe(1)
      expect(asked.stdout).toContain('This site wants to check that a person is there')
      const link = /A page for the owner is open: (\S+)/.exec(asked.stdout)?.[1]
      expect(link).toBeTruthy()

      let view = await fetch(at('')).catch(() => undefined)
      for (let i = 0; i < 20 && !view; i++) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        view = await fetch(at('')).catch(() => undefined)
      }
      const log = (await run.execute({ op: 'read', path: '.browser/handoff.log' })).stdout
      expect(view?.status, log).toBe(200)
      expect(await view!.text()).toContain('Done')
      expect((await fetch(at('/nope'))).status).toBe(404)
      const shot = await fetch(at('/shot'))
      expect(shot.headers.get('content-type')).toBe('image/jpeg')
      expect((await shot.arrayBuffer()).byteLength).toBeGreaterThan(1000)

      // A tap is passed to the page at the same place, which is where the box is.
      const tap = await fetch(at('/act'), { method: 'POST', body: JSON.stringify({ what: 'tap', x: 0.02, y: 0.03, size: 1440 }) })
      expect((await tap.json()).note).toBe('')
      let title = ''
      for (let i = 0; i < 40 && title !== 'Deals'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 250))
        title = JSON.parse(await (await fetch(at('/state'))).text()).title
      }
      expect(title).toBe('Deals')

      expect((await (await fetch(at('/act'), { method: 'POST', body: JSON.stringify({ what: 'done' }) })).json()).note).toContain('Saving')
      for (let i = 0; i < 40; i++) {
        const state = JSON.parse((await run.execute({ op: 'read', path: '.browser/handoff.json' })).stdout)
        if (!state.pid) break
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      expect((await run.execute({ op: 'read', path: '.browser/cleared.json' })).exitCode).toBe(0)
      expect((await run.execute({ op: 'read', path: '.browser/cookies.json' })).stdout).toContain('plain')

      // The page the owner got through is opened first, and no longer held back.
      const after = await run.execute({ op: 'shell', command: 'browse http://127.0.0.1:8080/plain' })
      expect(after.exitCode, after.stdout).toBe(0)
      expect(after.stdout).toContain('plain deals')
    } finally {
      await run.cancel()
      await rm(stateDir, { recursive: true, force: true })
    }
  }, 240_000)

  test('pictures go into a workspace and come back out unchanged', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'dashes-pictures-'))
    const run = await new DockerWorkspace({ stateDir, ...dockerOptions() }).open('pictures')
    try {
      // Larger than the usual limit on a command's output.
      const data = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2 * 1024 * 1024, 7)]).toString('base64')
      expect((await run.execute({ op: 'put', path: 'from-owner/1.jpeg', content: data })).exitCode).toBe(0)
      expect(await shell(run, 'stat -c %s from-owner/1.jpeg')).toBe(String(2 * 1024 * 1024 + 3))
      expect((await run.execute({ op: 'look', path: 'from-owner/1.jpeg' })).stdout.trim()).toBe(data)
      await shell(run, 'ln -s /etc/hostname link.jpg; head -c 4000000 /dev/zero > big.jpg')
      for (const path of ['gone.jpg', 'link.jpg', 'big.jpg']) {
        const refused = await run.execute({ op: 'look', path })
        expect([path, refused.exitCode === 0, refused.stdout]).toEqual([path, false, ''])
        expect(refused.stderr).not.toBe('')
      }
    } finally {
      await run.cancel()
      await rm(stateDir, { recursive: true, force: true })
    }
  }, 60_000)
})
