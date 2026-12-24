import { McpError, type CallOptions, type McpClient } from '../mcp.js'
import { timeline } from './schemas.js'

const PAGE_ITEMS = 50
/** The most T3 returns per item. It may return less, so every read follows `nextTextOffset`. */
const PAGE_CHARS = 20_000
/** Entries T3 can add after the agent's last message. Anything else after it means the agent went on. */
const PASSIVE = new Set([
  'checkpoint',
  'compaction',
  'error',
  'notification',
  'reasoning',
  'run_interrupt_request',
  'run_interrupt_result',
  'system_notice',
])

/**
 * The text of the run's last message, or `''` when the run ended on a tool call or said nothing.
 * Reads the thread backwards, because later runs may already have added entries.
 */
export async function readFinalText(
  mcp: McpClient,
  { threadId, runId }: { threadId: string; runId: string },
  options: CallOptions,
): Promise<string> {
  const blocks: string[] = []
  let beforePosition: number | undefined
  for (;;) {
    const page = await mcp.call(
      timeline,
      't3_thread_read',
      {
        threadId,
        view: 'activity',
        limit: PAGE_ITEMS,
        maxCharsPerItem: 1,
        ...(beforePosition === undefined ? {} : { beforePosition }),
      },
      options,
    )
    for (const item of page.items.toReversed()) {
      if (item.runId !== runId || item.sourceThreadId !== threadId || PASSIVE.has(item.type)) continue
      const belongs = blocks.length === 0 || sameMessage(item.itemId, blocks[0])
      if (item.type !== 'assistant_message' || !belongs) {
        return readBlocks(mcp, threadId, blocks, options)
      }
      blocks.unshift(item.itemId)
    }
    const earlier = page.earlierPosition ?? undefined
    if (earlier === undefined) return readBlocks(mcp, threadId, blocks, options)
    if (beforePosition !== undefined && earlier >= beforePosition) {
      throw new McpError('tool', 'T3 repeated a page of the thread')
    }
    beforePosition = earlier
  }
}

/** Pi can split one message into text blocks. T3 numbers them `<turn>:m<message>:c<block>`. */
function sameMessage(left: string, right: string): boolean {
  const message = (itemId: string) => /^(.*)c\d+$/.exec(itemId)?.[1]
  return message(left) !== undefined && message(left) === message(right)
}

async function readBlocks(
  mcp: McpClient,
  threadId: string,
  itemIds: string[],
  options: CallOptions,
): Promise<string> {
  const blocks: string[] = []
  for (const itemId of itemIds) blocks.push(await readItem(mcp, threadId, itemId, options))
  return blocks.filter((block) => block.trim() !== '').join('\n\n')
}

async function readItem(
  mcp: McpClient,
  threadId: string,
  itemId: string,
  options: CallOptions,
): Promise<string> {
  let text = ''
  let textOffset = 0
  for (;;) {
    const args = { threadId, view: 'activity', itemId, textOffset, maxCharsPerItem: PAGE_CHARS }
    const page = await mcp.call(timeline, 't3_thread_read', args, options)
    const item = page.items.find((candidate) => candidate.itemId === itemId)
    if (item === undefined) throw new McpError('tool', 'T3 no longer has the final message')
    text += item.text ?? ''
    if (!item.textTruncated) return text
    const next = item.nextTextOffset ?? 0
    if (next <= textOffset) throw new McpError('tool', 'T3 cut off the final message')
    textOffset = next
  }
}
