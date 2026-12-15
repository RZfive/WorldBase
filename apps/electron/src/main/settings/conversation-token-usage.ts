import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

type ConversationTokenUsage = Record<string, { inputTokens: number, outputTokens: number }>

/** Rust records provider-reported token counts per completed model call. Only
 * exact conversation IDs can be attributed back to a desktop conversation. */
export async function readConversationTokenUsage (dataPath: string): Promise<ConversationTokenUsage> {
  const file = path.join(dataPath, 'app.sqlite')
  try {
    if (!(await lstat(file)).isFile()) return {}
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const statement = db.prepare(`
        SELECT conversation_id, SUM(input_tokens) AS inputs, SUM(output_tokens) AS outputs
        FROM usage
        WHERE typeof(conversation_id) = 'text'
          AND typeof(input_tokens) = 'integer' AND input_tokens >= 0
          AND typeof(output_tokens) = 'integer' AND output_tokens >= 0
          AND (input_tokens > 0 OR output_tokens > 0)
        GROUP BY conversation_id
      `)
      statement.setReadBigInts(true)
      const totals = new Map<string, ConversationTokenUsage[string]>()
      for (const row of statement.iterate()) {
        const id = row.conversation_id
        const inputTokens = Number(row.inputs)
        const outputTokens = Number(row.outputs)
        if (typeof id !== 'string' || !id.trim() || !Number.isSafeInteger(inputTokens + outputTokens)) continue
        totals.set(id, { inputTokens, outputTokens })
      }
      return Object.fromEntries(totals)
    } finally {
      db.close()
    }
  } catch {
    // Missing, incompatible or temporarily unavailable Rust history must not
    // prevent the user from inspecting the local files that are still present.
    return {}
  }
}
