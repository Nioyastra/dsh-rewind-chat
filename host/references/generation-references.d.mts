import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionRecord, SessionSurfaceSnapshot } from '@deepseek-ai/dsh-session-query'

interface Ranked { record: SessionRecord; index: number }
interface Labelled extends Ranked { label: string; displayTitle: string }
export function referenceCandidates(ctx: Context, target: SessionId, list: () => Promise<SessionRecord[]>,
  label: (items: Ranked[]) => Labelled[]): Promise<Labelled[]>
export function referenceSnapshots<T extends { sessionId: SessionId }>(ctx: Context, target: SessionId,
  inputs: T[], signal?: AbortSignal): Promise<{ input: T; snapshot: SessionSurfaceSnapshot }[]>
