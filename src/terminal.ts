import { randomUUID } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearLine, createInterface, cursorTo, type Interface } from 'node:readline'
import type { Channel, Inbound } from './contracts.js'
import type { Picture } from './picture.js'

export interface TerminalOptions {
  input?: NodeJS.ReadableStream
  output?: NodeJS.WritableStream & { isTTY?: boolean }
}

/**
 * Chat over stdin and stdout. Each message from Dashes has a number, and `>3 what about that?` replies to
 * number 3. `receive` ends when the person presses Ctrl-C or Ctrl-D.
 */
export class TerminalChannel implements Channel {
  // Message IDs must stay unique in the database after a restart, but the numbers shown start at 1.
  private readonly session = randomUUID().slice(0, 8)
  private readonly input: NodeJS.ReadableStream
  private readonly output: NodeJS.WritableStream & { isTTY?: boolean }
  private sent = 0
  /** For pictures and files, which a terminal cannot show. */
  private folder: string | undefined
  private reader: Interface | undefined

  constructor({ input = process.stdin, output = process.stdout }: TerminalOptions = {}) {
    this.input = input
    this.output = output
  }

  async receive(offset: number, accept: (event: Inbound) => Promise<void>, signal: AbortSignal) {
    if (signal.aborted) return
    const terminal = this.output.isTTY === true
    const reader = createInterface({ input: this.input, output: this.output, terminal, prompt: '> ', signal })
    this.reader = reader
    reader.once('close', () => (this.reader = undefined))
    let updateId = offset
    try {
      if (terminal) reader.prompt()
      for await (const line of reader) {
        if (signal.aborted) break
        const event = this.parse(line.trim(), updateId)
        if (event) {
          await accept(event)
          updateId++
        }
        if (terminal && this.reader) reader.prompt()
      }
    } finally {
      reader.close()
    }
  }

  private parse(line: string, updateId: number): Inbound | undefined {
    if (!line) return undefined
    const reply = /^>\s*(\d+)\s+(.+)$/.exec(line)
    const number = Number(reply?.[1])
    if (reply && (number < 1 || number > this.sent)) {
      this.print(`There is no message ${number} in this session.`)
      return undefined
    }
    return {
      updateId,
      messageId: `${this.session}-in-${updateId}`,
      text: reply ? reply[2] : line,
      ...(reply && { replyTo: `${this.session}-${number}` }),
    }
  }

  async send(text: string, _signal?: AbortSignal, picture?: Picture) {
    if (picture) {
      this.folder ??= mkdtempSync(join(tmpdir(), 'dashes-pictures-'))
      const file = join(this.folder, picture.name ? `${this.sent + 1}-${picture.name}` : `${this.sent + 1}.${picture.type.split('/')[1]}`)
      writeFileSync(file, Buffer.from(picture.data, 'base64'), { mode: 0o600 })
      text += `\n${file}`
    }
    const label = `[${++this.sent}] `
    // Model output must not control the terminal.
    const safe = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    this.print(label + safe.replaceAll('\n', '\n' + ' '.repeat(label.length)))
    return { messageId: `${this.session}-${this.sent}` }
  }

  /** Lifts a half-typed line out of the way, prints above it, then puts it back. */
  private print(text: string) {
    const reader = this.output.isTTY && process.env.TERM !== 'dumb' ? this.reader : undefined
    if (!reader) {
      this.output.write(text + '\n')
      return
    }
    const { line, cursor } = reader
    if (line) {
      reader.write(null, { ctrl: true, name: 'e' })
      reader.write(null, { ctrl: true, name: 'u' })
    }
    cursorTo(this.output, 0)
    clearLine(this.output, 0)
    this.output.write(text + '\n')
    reader.prompt()
    if (line) reader.write(line)
    for (let at = line.length; at > cursor; at--) reader.write(null, { name: 'left' })
  }
}
