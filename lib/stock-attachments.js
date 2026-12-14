import { conflict } from './stock-storage.js'

// Like session/prompt, resolve new uploads against the receiving Agent's
// Session before releasing its writer. Only durable references enter the log.
// https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.1/packages/api/session-controller/src/commands.ts
export async function correctionContent(ctx, agent, point, request, retained) {
  const original = point.attachments ?? []
  const choices = request.attachments ?? original.map((_, index) => ({ original: index }))
  const content = choices.map(choice => {
    if (choice.receiptId) {
      const upload = agent && ctx.fileUploads.resolve(agent, choice.receiptId)
      if (!upload) throw conflict('upload-expired', 'Upload the new attachment again in this chat.')
      return upload
    }
    const part = original[choice.original]
    if (!part) throw conflict('attachment-changed', 'The original attachment list changed.')
    return part.type === 'image' ? { ...part, encodedBytes: part.attachment.bytes } : part
  })
  if (request.text.trim()) {
    const at = point.textIndex >= 0 && point.textIndex < original.length ? point.textIndex : content.length
    content.splice(at, 0, { type: 'text', text: request.text })
  }
  if (!content.length) throw conflict('invalid-replacement', 'Add text or an attachment before sending.')
  if (!choices.length) return content

  if (content.some(part => part.type === 'image')) {
    // Resume selects the model from the retained history, which may predate
    // the first request in this conversation.
    const last = retained.findLast(e => e.type === 'model/selection' || e.type === 'request/header')
    const selected = last?.type === 'request/header' ? last.data.header.config : last?.data
    const route = selected ?? ctx.agentDefaultModel.currentSelection()
    const model = await ctx.llm.resolveModelInfo(route.provider, route.model)
    if (model.inputModalities && !model.inputModalities.includes('image')) {
      throw conflict('image-unsupported', 'The selected model does not accept images.')
    }
  }
  let admitted
  try {
    admitted = await ctx.attachments.admitPromptContent(content)
  } catch (error) {
    if (!ctx.attachments.isAttachmentError(error)) throw error
    throw conflict('attachment-limit', error.message)
  }
  // Stored references can outlive their files. Verify bytes before publishing
  // a shorter journal, streaming large documents without buffering them.
  for (const part of admitted) {
    try {
      if (part.type === 'image') await ctx.attachments.readImage(part.attachment)
      if (part.type === 'file') {
        let bytes = 0
        for await (const chunk of ctx.attachments.readFileStream(part.attachment)) bytes += chunk.byteLength
        if (bytes !== part.attachment.bytes) throw new Error('Incomplete attachment')
      }
    } catch {
      const error = conflict('attachment-missing', 'An attachment is unavailable. Remove or replace it before sending.')
      error.attachmentName = part.attachment.name
      throw error
    }
  }
  return admitted
}
