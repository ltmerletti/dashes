// Finds what a sign-in page asks for.

/** Whether an address is a safe page of a site: encrypted, and on that host or one below it. */
function within(url, site) {
  if (!URL.canParse(url)) return false
  const { protocol, hostname } = new URL(url)
  return protocol === 'https:' && (hostname === site || hostname.endsWith(`.${site}`))
}

/** Runs in the page. Returns the visible fields of a sign-in form, its button, and where it sends them. */
function look() {
  const all = (root) => [...root.querySelectorAll('*')].flatMap((e) => (e.shadowRoot ? [e, ...all(e.shadowRoot)] : [e]))
  const shown = (e) => {
    const { width, height } = e.getBoundingClientRect()
    const { visibility, opacity } = getComputedStyle(e)
    return width > 1 && height > 1 && visibility === 'visible' && opacity !== '0'
  }
  const seen = all(document).filter(shown)
  const words = (e) => (e.innerText || e.value || e.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()
  /** What a field says about itself, as separate words. */
  const about = (e) =>
    [e.name, e.id, e.placeholder, e.getAttribute('aria-label'), ...[...(e.labels ?? [])].map(words)]
      .join(' ')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .toLowerCase()
  const hint = (e) => (e.getAttribute('autocomplete') ?? '').toLowerCase()
  const inputs = seen.filter((e) => e.localName === 'input' && !e.disabled && !e.readOnly)
  const written = inputs.filter((e) => ['text', 'email', 'tel', 'number'].includes(e.type))

  const boxes = inputs.filter((e) => e.maxLength === 1 && (written.includes(e) || e.type === 'password'))
  const isCode = (e) =>
    hint(e).includes('one-time-code') ||
    (/\b(code|otp|totp|2fa|mfa|passcode|one time|verification)\b/.test(about(e)) &&
      !/\b(zip|postal|post|promo|coupon|discount|gift|referral|invite|country|area)\b/.test(about(e)))
  const code = boxes.length >= 4 ? boxes : [...written, ...inputs.filter((e) => e.type === 'password')].filter(isCode).slice(0, 1)

  const passwords = inputs.filter((e) => e.type === 'password' && !hint(e).includes('new-password') && !code.includes(e))
  // Two in one form are for making an account or changing the password.
  const password = passwords.find((e) => passwords.filter(({ form }) => form === e.form).length === 1)
  const isName = (e) =>
    /username|email/.test(hint(e)) || e.type === 'email' || /\b(user|username|login|email|e mail|account|phone|member|id)\b/.test(about(e))
  const names = written.filter((e) => !code.includes(e))
  const before = names.filter((e) => password && e.form === password.form && e.compareDocumentPosition(password) & 4)

  const other = /google|apple|facebook|microsoft|github|passkey|forgot|show|hide|reset|cancel|back|create|sign ?up|register|resend/i
  const go = /^(next|continue|log ?in|log ?on|sign ?in|submit|verify|confirm)\b/i
  const buttons = seen.filter((e) => e.matches('button, input[type=submit], [role=button]') && !e.disabled && !other.test(words(e)))
  const buttonFor = (field) => {
    const near = field.form ? buttons.filter((e) => field.form.contains(e) || e.form === field.form) : buttons
    return near.find((e) => e.type === 'submit' && field.form) ?? near.find((e) => go.test(words(e)))
  }
  // An address field alone may be for a newsletter.
  const signsIn = (e) =>
    hint(e).includes('username') ||
    go.test(words(buttonFor(e) ?? document.createElement('i'))) ||
    /log-?in|sign-?in|auth|session/i.test(location.pathname)
  const username = password ? (before.findLast(isName) ?? before.at(-1)) : names.filter(isName).find(signsIn)

  const field = code[0] ?? password ?? username
  const button = field && buttonFor(field)
  const target = field && (button?.getAttribute('formaction') || field.form?.getAttribute('action'))
  const enter = /^(log|sign)[ -]?(in|on)\b/i
  const link = seen.find((e) => e.matches('a, button, [role=button]') && enter.test(words(e)) && words(e).length < 30 && !/\bwith\b/i.test(words(e)))
  const errors = seen.filter((e) => e.matches('[role=alert], [aria-live=assertive], [class*=error i], [id*=error i]')).map(words)

  // A widget that is satisfied by itself fills in its answer. One that wants a person leaves it empty.
  const widget = seen.some(
    (e) =>
      e.localName === 'iframe' &&
      /recaptcha\/(api2|enterprise)\/(anchor|bframe)|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs|funcaptcha/i.test(e.src) &&
      !/size=invisible/.test(e.src),
  )
  const answers = all(document).filter((e) => /^(g-recaptcha|h-captcha|cf-turnstile)-response$/.test(e.getAttribute('name') ?? ''))
  return {
    code,
    password,
    username,
    button,
    target: target ? new URL(target, location.href).href : location.href,
    link,
    href: link?.href || undefined,
    error: [...new Set(errors.filter(Boolean))].join(' ').slice(0, 300),
    person: widget && !(answers.length && answers.every((e) => e.value)),
  }
}

/** Looks at a page and the parts of it that come from the same site. */
async function find(page, site) {
  let first
  for (const frame of page.frames().filter((frame) => within(frame.url(), site))) {
    const found = await frame.evaluateHandle(look).catch(() => undefined)
    if (!found) continue
    const get = async (name) => (await found.getProperty(name)).asElement() ?? undefined
    const part = {
      frame,
      ...(await found.evaluate(({ target, href, error, person }) => ({ target, href, error, person }))),
      code: (await Promise.all([...(await (await found.getProperty('code')).getProperties()).values()].map((e) => e.asElement()))).filter(Boolean),
      password: await get('password'),
      username: await get('username'),
      button: await get('button'),
      link: await get('link'),
    }
    if (part.code.length || part.password || part.username) return part
    first ??= part
  }
  return first ?? { code: [], error: '' }
}

module.exports = { within, find }
