import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'

declare module '@deepseek-ai/cordis' {
  interface Context {
    rewindAdmissions: { run<R>(id: SessionId, operation: (executionId: SessionId) => Promise<R>): Promise<R> }
  }
}
export function generationCommand<T extends { readonly sessionId: SessionId }, R>(
  ctx: Context, request: T, run: (request: T) => Promise<R>,
): Promise<R>
