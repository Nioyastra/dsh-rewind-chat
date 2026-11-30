import type { SessionRecord } from '@deepseek-ai/dsh-session-query'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEventsPage, SessionListValue, SessionPageRequest, SessionSearchValue, SessionSummary } from './types.ts'

interface OwnerView {
  readonly owners: readonly { publicSessionId: string; executionSessionId: string; generation: number }[]
  readonly executionSessionIds: readonly string[]
}
interface GenerationReader { readView(): OwnerView }
declare module '@deepseek-ai/cordis' {
  interface Context {
    sessionGenerations: GenerationReader
  }
}
export function nativeList(ctx: Context, read: () => Promise<SessionSummary[]>): Promise<SessionListValue>
export type VisiblePhysicalSessions = (records: readonly SessionRecord[]) => readonly SessionRecord[]
export function nativeSearch(ctx: Context, search: (visible: VisiblePhysicalSessions) => Promise<SessionSearchValue>): Promise<SessionSearchValue>
export function nativeEvents(ctx: Context, request: SessionPageRequest, read: (request: SessionPageRequest) => Promise<SessionEventsPage>, signal: AbortSignal): Promise<SessionEventsPage>
