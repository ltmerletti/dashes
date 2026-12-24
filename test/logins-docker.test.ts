import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import type { LoginGrant } from '../src/contracts.js'
import { Logins } from '../src/logins.js'
import { browserLimits } from '../src/service.js'
import { DockerWorkspace, type WorkspaceRun } from '../src/workspace/docker-workspace.js'

const base = process.env.DASHES_BROWSER_IMAGE
const enabled = process.env.DASHES_DOCKER_SMOKE === '1' && !!base
const binary = process.env.DASHES_DOCKER_BINARY ?? '/usr/local/bin/docker'
const socket = process.env.DASHES_DOCKER_SOCKET ?? '/var/run/docker.sock'
const image = `dashes-login-test:${process.pid}`
const docker = (...args: string[]) => execFileSync(binary, ['--host', `unix://${socket}`, ...args], { encoding: 'utf8' })

const PASSWORD = 'c0rrect-Horse&"battery"'

/** Many sites on one server. Chrome in the test image is told that every name ends up here. */
const SITE = String.raw`
import http.server, json, os, ssl, time, urllib.parse as u
PASSWORD = os.environ['SITE_PASSWORD']
def form(action, *fields, method='post', button='Sign in'):
    return f'<form method={method} action="{action}">' + ''.join(fields) + f'<button>{button}</button></form>'
user = '<label>Email <input name=email type=email></label>'
word = '<label>Password <input name=pass type=password></label><button type=button>Show</button>'
code = '<label>Code <input name=otp inputmode=numeric></label>'
class Site(http.server.BaseHTTPRequestHandler):
    def reply(self, body, status=200, to=None, cookies=()):
        self.send_response(303 if to else status)
        if to: self.send_header('location', to)
        for cookie in cookies: self.send_header('set-cookie', cookie + '; Secure; Path=/')
        self.send_header('content-type', 'text/html'); self.end_headers(); self.wfile.write(('<title>Site</title>' + body).encode())
    def handle_any(self, data):
        host, path = self.headers['host'].split(':')[0], self.path.split('?')[0]
        with open('/tmp/asked.txt', 'a') as asked: asked.write(json.dumps([host, path, data]) + '\n')
        cookies = self.headers.get('cookie', '')
        right = data.get('email') == 'bob@mail.test' and data.get('pass') == PASSWORD
        inside = ['session=yes']
        stay = f'<script>localStorage.token = "t1"; localStorage.typed = {json.dumps(PASSWORD)}</script>'
        if path == '/account':
            if 'session=yes' not in cookies: return self.reply('', to='/login')
            return self.reply('<h1>Orders of bob</h1><a href="/logout">Log out</a><p id=t></p><script>t.textContent = "token " + localStorage.token</script>')
        if host == 'one.test':
            if path == '/': return self.reply('<h1>Shop</h1><form>Newsletter <input type=email name=news><button>Subscribe</button></form><a href="/login">Sign in</a>')
            if path == '/login' and not data: return self.reply(form('/login', user, word))
            if path == '/login' and right: return self.reply(stay + '<script>location = "/account"</script>', cookies=inside)
            return self.reply('<p role=alert>Wrong email or password</p>' + form('/login', user, word), 401)
        if host == 'two.test':
            if path == '/password' and right: return self.reply('', to='/account', cookies=inside)
            if path == '/next': return self.reply(form('/password', f'<input type=hidden name=email value="{data["email"]}">', word))
            return self.reply(form('/next', user, button='Next'))
        if host == 'code.test':
            if path == '/code' and 'waiting=yes' in cookies:
                if data.get('otp') == '918273': return self.reply('', to='/account', cookies=inside)
                return self.reply('<p>We sent a code to the phone ending in 42.</p>' + form('/code', code, button='Verify'))
            if right: return self.reply('', to='/code', cookies=['waiting=yes'])
            return self.reply(form('/login', user, word))
        if host == 'slow.test':
            if data: time.sleep(8); return self.reply('', to='/account', cookies=inside)
            return self.reply(form('/login', user, word))
        if host == 'get.test':
            if '?' in self.path: return self.reply('<h1>Hello</h1>', cookies=inside)
            return self.reply(form('/login', user, word, method='get'))
        if host == 'away.test': return self.reply('<a href="https://away.test.evil.test/login">Sign in</a>')
        if host == 'jump.test': return self.reply('', to='https://notjump.test/login')
        if host == 'post.test': return self.reply(form('https://evil.test/take', user, word))
        if host == 'person.test': return self.reply(form('/login', user, word) + '<iframe src="https://challenges.cloudflare.com/box" width=300 height=65></iframe>')
        if host == 'rules.test': return self.reply('Use by an unauthorized AI agent violates our terms.')
        return self.reply(form('/login', user, word))
    def do_GET(self): self.handle_any({})
    def do_POST(self): self.handle_any(dict(u.parse_qsl(self.rfile.read(int(self.headers['content-length'])).decode())))
    def log_message(self, *args): pass
server = http.server.ThreadingHTTPServer(('127.0.0.1', 8443), Site)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); context.load_cert_chain('/tmp/cert.pem', '/tmp/key.pem')
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()
`

describe.runIf(enabled)('signing in', () => {
  const home = mkdtempSync(join(tmpdir(), 'dashes-login-docker-'))
  let now = Date.now()
  const logins = new Logins(home, () => now)
  const opened: WorkspaceRun[] = []
  const names = ['one', 'two', 'code', 'slow', 'get', 'away', 'jump', 'post', 'person', 'rules', 'wrong'].map((name) => `${name}.test`)

  beforeAll(() => {
    writeFileSync(
      join(home, 'Dockerfile'),
      `FROM ${base}
USER root
RUN rm /usr/bin/google-chrome-stable && printf '#!/bin/sh\\nexec /opt/google/chrome/google-chrome "--host-resolver-rules=MAP * 127.0.0.1:8443" --ignore-certificate-errors "$@"\\n' > /usr/bin/google-chrome-stable && chmod 755 /usr/bin/google-chrome-stable
USER 1000:1000
`,
    )
    docker('build', '-q', '--label', 'dashes.workspace=true', '-t', image, home)
    for (const name of names) logins.save(name, 'bob@mail.test', PASSWORD)
  }, 120_000)
  afterAll(async () => {
    await Promise.all(opened.map((run) => run.cancel().catch(() => undefined)))
    if (enabled) docker('image', 'rm', '-f', image)
    rmSync(home, { recursive: true, force: true })
  })

  async function start(job: string, grant: LoginGrant = { sites: names, askedAt: 0 }) {
    const { egress: _, ...limits } = browserLimits
    const workspace = new DockerWorkspace({ stateDir: join(home, 'workspaces'), binary, socket, image, memoryMb: 2048, ...limits })
    const run = await workspace.open(job)
    opened.push(run)
    run.serveLogins!(async (line) => logins.answer(job, grant, line))
    const shell = async (command: string) => {
      const { exitCode, stdout, stderr } = await run.execute({ op: 'shell', command })
      return { ok: exitCode === 0, text: stdout + stderr }
    }
    await run.execute({ op: 'write', path: 'site.py', content: SITE })
    const quoted = `'${PASSWORD}'`
    await shell(
      `openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=x -keyout /tmp/key.pem -out /tmp/cert.pem 2>/dev/null; SITE_PASSWORD=${quoted} nohup python3 site.py >/tmp/site.log 2>&1 & sleep 1`,
    )
    /** Which addresses got a password since the last time. */
    const given = async () => {
      const { text } = await shell('cat /tmp/asked.txt; rm -f /tmp/asked.txt')
      return text
        .split('\n')
        .filter((line) => line.startsWith('['))
        .map((line) => JSON.parse(line) as [string, string, Record<string, string>])
        .filter(([, , data]) => data.pass)
        .map(([host, path]) => host + path)
    }
    return { run, shell, given }
  }

  test('one page, then the session is used, kept for the next run and not signed in twice', async () => {
    let { run, shell, given } = await start('one')
    const first = await shell('browse --login one.test')
    expect(first).toMatchObject({ ok: true, text: expect.stringContaining('Signed in to one.test. It opened https://one.test/account') })
    expect(await given()).toEqual(['one.test/login'])
    const orders = await shell('browse --as one.test https://one.test/account')
    expect(orders.text).toContain('Orders of bob')
    expect(orders.text).toContain('token t1')
    // The ordinary browser stays signed out, and the signed-in one stays on its site.
    expect((await shell('browse https://one.test/account')).text).not.toContain('Orders of bob')
    expect(await shell('browse --as one.test https://two.test/')).toMatchObject({ ok: false, text: expect.stringContaining('only for pages of one.test') })
    // The site stored the password itself, and that is left out of what the worker gets.
    const saved = await shell(`rm site.py; grep -rlaF -e 'c0rrect-Horse' /workspace; true`)
    expect(saved.text).toBe('')
    await run.checkpoint()

    ;({ run, shell, given } = await start('one'))
    expect((await shell('browse --login one.test')).text).toContain('Still signed in to one.test')
    expect(await given()).toEqual([])
    const script = `const { open, visit, read } = require('browser'); open({ as: 'one.test' }).then(async ({ browser, page }) => { await visit(page, 'https://one.test/account'); console.log((await read(page)).text); await browser.close() })`
    expect((await shell(`node -e "${script}"`)).text).toContain('token t1')

    // A session that ended is not replaced before the hour is over.
    await shell('rm -r .browser/signed-in')
    expect(await shell('browse --login one.test')).toMatchObject({ ok: false, text: expect.stringContaining('less than an hour ago') })
    expect(await given()).toEqual([])
    now += 61 * 60_000
    expect((await shell('browse --login https://www.one.test/')).ok).toBe(true)
  }, 240_000)

  test('two pages, and a form that puts the password in the address', async () => {
    const { shell, given } = await start('two')
    expect(await shell('browse --login two.test')).toMatchObject({ ok: true })
    expect(await given()).toEqual(['two.test/password'])
    expect((await shell('browse --as two.test https://two.test/account')).text).toContain('Orders of bob')
    const get = await shell('browse --login get.test https://get.test/login; cat .browser/signed-in/get.test/session.json')
    expect(get.ok).toBe(true)
    expect(get.text).not.toContain('Horse')
  }, 180_000)

  test('a code goes to the owner, and theirs is filled in on the page that waited for it', async () => {
    let { run, shell, given } = await start('code')
    const asked = await shell('browse --login code.test')
    expect(asked.ok).toBe(false)
    expect(asked.text).toContain('phone ending in 42')
    expect((await shell('browse --as code.test https://code.test/account')).text).toContain('Not signed in')
    expect((await shell('browse --login code.test')).text).toContain('less than an hour ago')
    expect(await given()).toEqual(['code.test/login'])
    await run.checkpoint()

    logins.giveCode('code.test', '000000')
    ;({ run, shell, given } = await start('code'))
    const wrong = await shell('browse --login code.test')
    expect(wrong).toMatchObject({ ok: false, text: expect.stringContaining('did not take the code') })
    logins.giveCode('code.test', '918 273')
    expect(await shell('browse --login code.test')).toMatchObject({ ok: true })
    // Another password would have made the site send another code.
    expect(await given()).toEqual([])
    expect((await shell('browse --as code.test https://code.test/account')).text).toContain('Orders of bob')
  }, 240_000)

  test('a wrong password is tried once', async () => {
    logins.save('one.test', 'bob@mail.test', 'nope')
    const { shell, given } = await start('wrong')
    const refused = await shell('browse --login one.test')
    expect(refused).toMatchObject({ ok: false, text: expect.stringContaining('did not accept the login. It says: "Wrong email or password"') })
    now += 2 * 60 * 60_000
    expect((await shell('browse --login one.test')).text).toContain('not tried again')
    expect(await given()).toEqual(['one.test/login'])
    logins.save('one.test', 'bob@mail.test', PASSWORD)
  }, 180_000)

  test('nothing is filled in anywhere else, or where a person or no AI agent is wanted', async () => {
    const { shell, given } = await start('elsewhere', { sites: names.filter((name) => name !== 'wrong.test'), askedAt: 0 })
    for (const [args, says] of [
      ['away.test', 'away.test.evil.test, which is not part of away.test'],
      ['jump.test', 'notjump.test, which is not part of jump.test'],
      ['one.test https://evil.test/login', 'evil.test, which is not part of one.test'],
      ['one.test https://one.test.evil.test/login', 'not part of one.test'],
      ['one.test http://one.test/login', ''],
      ['post.test', 'not part of post.test'],
      ['person.test', 'check that a person is there'],
      ['rules.test', 'says AI agents may not use it'],
      ['wrong.test', 'not been given a login for wrong.test'],
    ]) {
      const result = await shell(`browse --login ${args}`)
      expect([args, result.ok], result.text).toEqual([args, false])
      expect(result.text).toContain(says)
    }
    expect((await shell('browse --login rules.test')).text).toContain('says AI agents may not use it')
    expect(await given()).toEqual([])
  }, 400_000)

  test('the worker cannot read the password while it is being filled in', async () => {
    const { shell, given } = await start('spy')
    const { text } = await shell(
      [
        'browse --login slow.test https://slow.test/login > /tmp/out.txt 2>&1 & sign=$!',
        'for i in $(seq 40); do sleep 0.5; grep -q "H[o]rse" /tmp/asked.txt 2>/dev/null && break; done',
        'chrome=$(pgrep -u 1001 -f remote-debugging-pipe | head -1); echo "chrome $chrome"',
        'for p in $(pgrep -u 1001); do for f in environ mem maps fd/0 cwd/key; do head -c 1 /proc/$p/$f >/dev/null 2>&1 && echo "read $p $f"; done; kill -0 $p 2>/dev/null && echo "signal $p"; done',
        // Written so that it does not find itself.
        'cat /proc/[0-9]*/cmdline | tr "\\0" "\\n" | grep -c "H[o]rse"',
        'ls /login 2>/dev/null; cat /login/*/key 2>/dev/null; rm -f /login/ask.sock 2>/dev/null && test ! -S /login/ask.sock && echo removed',
        'grep -rla "H[o]rse" /workspace /tmp /login 2>/dev/null | grep -v -e site.py -e asked.txt',
        // The screen, with the display number from the command line.
        'port=$(awk \'$4 == "0A" && $8 == 1001 { split($2, a, ":"); print a[2] }\' /proc/net/tcp | head -1); echo "screen $port"',
        'echo "display $(DISPLAY=127.0.0.1:$((0x$port - 6000)) timeout 10 google-chrome-stable --no-sandbox --user-data-dir=/tmp/spy about:blank 2>&1 | grep -c "Authorization required")"',
        'wait $sign; cat /tmp/out.txt',
      ].join('\n'),
    )
    expect(text).toMatch(/^chrome \d+\n/)
    expect(text).toContain('Signed in to slow.test')
    expect(text).toMatch(/screen \w{4}\ndisplay [1-9]/)
    expect(text.split('\n').filter((line) => /^(read|signal|removed)/.test(line))).toEqual([])
    expect(text.split('\n')[1]).toBe('0')
    expect(text).not.toContain('Horse')
    expect(await given()).toEqual(['slow.test/login'])
  }, 180_000)
})
