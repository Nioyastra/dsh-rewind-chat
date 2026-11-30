// Host research fixture. Released DSH does not route public session IDs here.
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { buildForkSeed } from '@deepseek-ai/dsh-session/fork'
import { cleanPrefix } from '../lib/history.js'

// Native live snapshots and JSONL replay can order the same record's fields differently.
function digest(value) {
  const serialized = JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)
  return createHash('sha256').update(serialized).digest('hex')
}
const refusal = code => Object.assign(new Error(code), { code, status: 409 })
const superseded = new Set(['stale-generation', 'stale-revision', 'stale-submission', 'stale-plan', 'session-changed', 'shared-step', 'canceled'])

export function replacementFingerprint(replacement) {
  if (replacement == null) return null
  const { turnId, revision, text } = replacement
  if (typeof turnId !== 'string' || !turnId || !Number.isSafeInteger(revision) || revision < 0 ||
      typeof text !== 'string' || !text.trim()) throw refusal('invalid-replacement')
  return digest([turnId, revision, text])
}

function asReceipt(row) {
  return { publicSessionId: row.public_id, generation: row.generation, executionSessionId: row.execution_id,
    requestId: row.request_id, replacementFingerprint: row.replacement_digest }
}

function assertRequest(id, input) {
  if (typeof id !== 'string' || !id || typeof input.requestId !== 'string' || !input.requestId ||
      !Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 0) throw refusal('invalid-request')
  replacementFingerprint(input.replacement)
}

function planDigest(plan) {
  return digest([{ ...plan.header, delegationDepth: plan.header.delegationDepth ?? 0 }, plan.events])
}

export class GenerationStore {
  constructor(databasePath, persistence) {
    this.persistence = persistence
    this.db = new DatabaseSync(databasePath)
    this.db.exec(`
      PRAGMA busy_timeout = 3000;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS rewind_generation (
        public_id TEXT NOT NULL, generation INTEGER NOT NULL, request_id TEXT NOT NULL,
        expected_revision TEXT, plan_digest TEXT NOT NULL, events_digest TEXT NOT NULL, replacement_digest TEXT,
        target_turn TEXT, target_revision INTEGER, outbox_text TEXT,
        replacement_message TEXT NOT NULL, admission_time INTEGER NOT NULL,
        execution_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL DEFAULT 'prepared',
        PRIMARY KEY (public_id, request_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS rewind_active_generation ON rewind_generation(public_id,generation)
        WHERE state IN ('prepared','committed');`)
  }

  close() { this.db.close() }

  transaction(callback) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = callback()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  resolve(publicSessionId) {
    const row = this.db.prepare(`SELECT generation, execution_id FROM rewind_generation
      WHERE public_id=? AND state='committed' ORDER BY generation DESC LIMIT 1`).get(publicSessionId)
    return { publicSessionId, generation: row?.generation ?? 0, executionSessionId: row?.execution_id ?? publicSessionId }
  }

  readView() {
    const rows = this.db.prepare('SELECT public_id, generation, execution_id, state FROM rewind_generation ORDER BY generation').all()
    const owners = new Map()
    for (const row of rows) {
      if (row.state === 'committed') {
        owners.set(row.public_id, { publicSessionId: row.public_id, generation: row.generation, executionSessionId: row.execution_id })
      } else if (!owners.has(row.public_id)) {
        owners.set(row.public_id, { publicSessionId: row.public_id, generation: 0, executionSessionId: row.public_id })
      }
    }
    return { owners: [...owners.values()], executionSessionIds: rows.map(row => row.execution_id) }
  }

  findRequest(id, requestId) {
    return this.db.prepare('SELECT * FROM rewind_generation WHERE public_id=? AND request_id=?').get(id, requestId)
  }

  receipt(id, requestId) {
    const row = this.findRequest(id, requestId)
    return row?.state === 'committed' ? asReceipt(row) : null
  }

  pendingExecutions() {
    const rows = this.db.prepare(`SELECT execution_id FROM rewind_generation AS pending
      WHERE pending.state='committed' AND pending.outbox_text IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM rewind_generation AS newer WHERE newer.public_id=pending.public_id
          AND newer.state='committed' AND newer.generation>pending.generation)`).all()
    return rows.map(row => row.execution_id)
  }

  pendingAdmission(executionId) {
    const row = this.db.prepare(`SELECT * FROM rewind_generation WHERE execution_id=?
      AND state='committed' AND outbox_text IS NOT NULL`).get(executionId)
    if (!row || this.resolve(row.public_id).executionSessionId !== executionId) return null
    return { role: 'user', id: row.replacement_message, source: { kind: 'user', rpcId: row.request_id },
      content: [{ type: 'text', text: row.outbox_text }] }
  }

  admitted(executionId, requestId) {
    this.db.prepare(`UPDATE rewind_generation SET outbox_text=NULL WHERE execution_id=? AND request_id=?
      AND state='committed'`).run(executionId, requestId)
  }

  checkRequest(id, input, plan) {
    const row = this.findRequest(id, input.requestId)
    if (row && ((row.expected_revision != null && input.expectedRevision != null && row.expected_revision !== input.expectedRevision) ||
        row.replacement_digest !== replacementFingerprint(input.replacement) ||
        row.generation !== input.expectedGeneration + 1)) {
      throw refusal('request-id-conflict')
    }
    if (row && input.events && row.events_digest !== digest(input.events)) throw refusal('request-id-conflict')
    if (row && plan && row.plan_digest !== planDigest(plan)) throw refusal('stale-plan')
    if (row?.state === 'abandoned') throw refusal('stale-plan')
    return row?.state === 'committed' ? { ...asReceipt(row), applied: false } : null
  }

  current(id, expectedGeneration) {
    if (this.db.prepare('SELECT 1 FROM rewind_generation WHERE execution_id=?').get(id)) throw refusal('private-execution')
    const head = this.resolve(id)
    if (head.generation !== expectedGeneration) throw refusal('stale-generation')
    return head
  }

  async replaceColdHistory(id, options) {
    const input = structuredClone(options)
    assertRequest(id, input)
    if (typeof input.expectedRevision !== 'string' || !Array.isArray(input.events)) throw refusal('invalid-request')
    const replay = this.checkRequest(id, input)
    if (replay) return replay
    const head = this.current(id, input.expectedGeneration)
    const source = await this.persistence.open(head.executionSessionId, 'write')
    try {
      this.current(id, input.expectedGeneration)
      const snapshot = await this.persistence.stat(source.id)
      if (snapshot?.revision !== input.expectedRevision) throw refusal('stale-revision')
      const { events: original } = await source.read()
      const children = (await this.persistence.list()).some(item => item.header.parentSession === source.id)
      const hasWorker = source.header.origin === 'subagent' || source.header.delegationDepth > 0 || children ||
        original.some(e => e.type.startsWith('subagent/') || e.type.startsWith('agent-team/') ||
          (e.type === 'tool/call' && /^(?:subagent_|send_message$)/.test(e.data.name)))
      if (hasWorker) throw refusal('worker-tree-unfenced')
      if (!input.replacement && isDeepStrictEqual(input.events, original)) return { ...head, applied: false }
      if (input.events.length >= original.length ||
          !isDeepStrictEqual(input.events, cleanPrefix(original, input.events.length))) throw refusal('invalid-retained-prefix')
      return await this.stageAndPublish(id, input, { header: source.header, events: input.events })
    } finally {
      await source.close()
    }
  }

  async replaceLiveHistory(id, options, readAndPlan) {
    const input = structuredClone(options)
    assertRequest(id, input)
    if (!input.replacement || input.expectedRevision !== undefined || typeof readAndPlan !== 'function') throw refusal('invalid-request')
    const replay = this.checkRequest(id, input)
    if (replay) return replay
    const head = this.current(id, input.expectedGeneration)
    const read = () => {
      // The native host owns the current Agent. Planning must read its history
      // synchronously in this process so writes cannot interleave with publish.
      const plan = readAndPlan(head.executionSessionId)
      if (plan?.header?.id !== head.executionSessionId || !Array.isArray(plan.events)) throw refusal('invalid-plan')
      return { header: structuredClone(plan.header), events: structuredClone(plan.events) }
    }
    try {
      return await this.stageAndPublish(id, input, read(), read)
    } catch (error) {
      if (superseded.has(error.code)) {
        this.db.prepare("UPDATE rewind_generation SET state='abandoned', outbox_text=NULL WHERE public_id=? AND request_id=? AND state='prepared'")
          .run(id, input.requestId)
      }
      throw error
    }
  }

  async stageAndPublish(id, input, plan, replan) {
    const fingerprint = planDigest(plan)
    const intent = this.transaction(() => {
      this.current(id, input.expectedGeneration)
      this.checkRequest(id, input, plan)
      // A verified new latest submission supersedes a previous staged edit if
      // the host stopped before it could revalidate that old intent. The old
      // execution remains hidden and its in-flight publisher will be refused.
      if (input.replacement && replan) {
        this.db.prepare(`UPDATE rewind_generation SET state='abandoned', outbox_text=NULL WHERE public_id=? AND generation=?
          AND state='prepared' AND target_turn IS NOT NULL AND (target_turn!=? OR target_revision!=?)`)
          .run(id, input.expectedGeneration + 1, input.replacement.turnId, input.replacement.revision)
      }
      this.db.prepare(`INSERT INTO rewind_generation(public_id,generation,request_id,expected_revision,plan_digest,
        events_digest,replacement_digest,target_turn,target_revision,replacement_message,admission_time,execution_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
        .run(id, input.expectedGeneration + 1, input.requestId, input.expectedRevision ?? null, fingerprint,
          digest(plan.events), replacementFingerprint(input.replacement), input.replacement?.turnId ?? null,
          input.replacement?.revision ?? null, randomUUID(), Date.now(), 'session-' + randomUUID())
      const row = this.findRequest(id, input.requestId)
      if (!row) throw refusal('generation-reserved')
      return row
    })
    const seed = plan.events.length ? buildForkSeed(plan.events, plan.events.length - 1) : []
    const header = { ...plan.header, id: intent.execution_id, isSeeded: plan.events.length > 0,
      delegationDepth: plan.header.delegationDepth ?? 0 }
    await this.prepareExecution(header, plan.events.length, seed)
    return this.transaction(() => {
      const replay = this.checkRequest(id, input, plan)
      if (replay) return replay
      this.current(id, input.expectedGeneration)
      if (replan && planDigest(replan()) !== fingerprint) throw refusal('stale-plan')
      this.db.prepare("UPDATE rewind_generation SET state='committed', outbox_text=? WHERE public_id=? AND request_id=? AND state='prepared'")
        .run(input.replacement?.text ?? null, id, input.requestId)
      // Superseded outboxes must not be delivered during restart recovery.
      this.db.prepare(`UPDATE rewind_generation SET outbox_text=NULL WHERE public_id=? AND generation<?
        AND outbox_text IS NOT NULL`).run(id, intent.generation)
      return { ...asReceipt(intent), applied: true }
    })
  }

  async prepareExecution(header, inheritedEventCount, seed) {
    const existing = await this.persistence.stat(header.id)
    const writer = existing
      ? await this.persistence.open(header.id, 'write')
      : await this.persistence.create(header, { inheritedEventCount })
    try {
      const { events } = await writer.read()
      if (!isDeepStrictEqual(writer.header, header) || writer.inheritedEventCount !== inheritedEventCount ||
          events.length > seed.length || !isDeepStrictEqual(events, seed.slice(0, events.length))) {
        throw refusal('execution-collision')
      }
      await writer.append(seed.slice(events.length))
      await writer.flush()
    } finally {
      await writer.close()
    }
  }
}
