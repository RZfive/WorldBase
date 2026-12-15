const actions = ['polish', 'expand', 'shorten', 'continue', 'custom'] as const

export type DocumentRewriteRequest = {
  action: typeof actions[number]
  selection: string
  instruction?: string
}

export type DocumentRewriteResult = { ok: true; text: string } | { ok: false; error: string }

type WritingServices = {
  translate: (key: string) => string
  resolveProvider: () => { providerId: string; model: string; apiKey: string } | undefined
  complete: (input: DocumentRewriteRequest & { providerId: string; model: string }) => Promise<{ text?: unknown; error?: unknown }>
}

/** This boundary intentionally accepts no file, project, history or tool context. */
export async function rewriteDocumentText (input: unknown, services: WritingServices): Promise<DocumentRewriteResult> {
  const fail = (key: string): DocumentRewriteResult => ({ ok: false, error: services.translate(key) })
  if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('mainDialog.writeSelection')
  const { action, selection, instruction } = input as Partial<DocumentRewriteRequest>
  if (!action || !actions.includes(action)) return fail('mainDialog.writeAction')
  if (typeof selection !== 'string' || (action !== 'custom' && !selection.trim())) return fail('mainDialog.writeSelection')
  if (selection.length > 12_000) return fail('mainDialog.writeTooLong')
  if (instruction !== undefined && (typeof instruction !== 'string' || instruction.length > 1000)) {
    return fail('mainDialog.writeInstruction')
  }
  if (action === 'custom' && !instruction?.trim()) return fail('mainDialog.writeInstruction')

  try {
    const provider = services.resolveProvider()
    if (!provider?.providerId || !provider.model || !provider.apiKey?.trim()) return fail('mainDialog.writeProvider')
    // Construct the payload explicitly. Neither renderer-supplied fields nor
    // provider credentials belong in a selection rewrite request.
    const result = await services.complete({
      providerId: provider.providerId,
      model: provider.model,
      action,
      selection,
      ...(action === 'custom' ? { instruction: instruction?.trim() } : {})
    })
    if (result.error === 'provider') return fail('mainDialog.writeProvider')
    if (result.error === 'timeout') return fail('mainDialog.writeTimeout')
    if (result.error === 'incomplete') return fail('mainDialog.writeIncomplete')
    if (result.error === 'empty') return fail('mainDialog.writeEmpty')
    if (result.error) return fail('mainDialog.writeFailed')
    if (typeof result.text !== 'string' || !result.text.trim()) return fail('mainDialog.writeEmpty')
    return { ok: true, text: result.text }
  } catch {
    // Raw service errors can echo the user's document text.
    return fail('mainDialog.writeFailed')
  }
}
