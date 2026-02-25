import fs from 'node:fs'
import path from 'node:path'

import type { ApprovalRecord, AuditEvent, Job, JobStatus } from '@quantumbot/core'
import { JobSchema } from '@quantumbot/core'
import { ensureDir, quantumbotDbPath } from '@quantumbot/utils'
import Database from 'better-sqlite3'

interface SessionRecord {
    chatId: string
    workerType: 'claude-code' | 'codex'
    repoPath: string
    mode: 'job' | 'session'
    pendingTask: string | null
    sessionName: string | null
    updatedAt: string
}

interface SessionRow {
    chat_id: string
    worker_type: 'claude-code' | 'codex'
    repo_path: string
    mode: 'job' | 'session'
    pending_task: string | null
    session_name: string | null
    updated_at: string
}

interface JobRow {
    id: string
    repo: string
    branch_name: string
    worktree_path: string
    worker_type: string
    prompt_text: string
    policy_profile: string
    artifact_paths: string
    status: string
    created_at: string
    updated_at: string
    started_at: string | null
    finished_at: string | null
}

interface AuditRow {
    id: number
    job_id: string
    timestamp: string
    actor: AuditEvent['actor']
    event_type: string
    details: string
}

interface ApprovalRow {
    id: number
    job_id: string
    action: string
    requested_at: string
    requested_by: 'system'
    status: 'pending' | 'approved' | 'rejected'
    resolved_at: string | null
    resolved_by: 'telegram_user' | null
    resolution_note: string | null
}

export class QuantumStorage {
    readonly db: Database

    constructor(dbPath = quantumbotDbPath()) {
        const resolved = dbPath.startsWith('~')
            ? dbPath.replace('~', process.env.HOME ?? '')
            : dbPath
        ensureDir(path.dirname(resolved))
        fs.closeSync(fs.openSync(resolved, 'a'))
        this.db = new Database(resolved)
        this.db.pragma('journal_mode = WAL')
        this.migrate()
    }

    private migrate(): void {
        this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        worker_type TEXT NOT NULL,
        prompt_text TEXT NOT NULL,
        policy_profile TEXT NOT NULL,
        artifact_paths TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        actor TEXT NOT NULL,
        event_type TEXT NOT NULL,
        details TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        chat_id TEXT PRIMARY KEY,
        worker_type TEXT NOT NULL,
        repo_path TEXT NOT NULL,
        mode TEXT NOT NULL,
        pending_task TEXT,
        session_name TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        action TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        requested_by TEXT NOT NULL,
        status TEXT NOT NULL,
        resolved_at TEXT,
        resolved_by TEXT,
        resolution_note TEXT
      );
    `)
    }

    upsertSession(session: SessionRecord): void {
        const stmt = this.db.prepare(`
      INSERT INTO sessions (chat_id, worker_type, repo_path, mode, pending_task, session_name, updated_at)
      VALUES (@chatId, @workerType, @repoPath, @mode, @pendingTask, @sessionName, @updatedAt)
      ON CONFLICT(chat_id) DO UPDATE SET
        worker_type = excluded.worker_type,
        repo_path = excluded.repo_path,
        mode = excluded.mode,
        pending_task = excluded.pending_task,
        session_name = excluded.session_name,
        updated_at = excluded.updated_at
    `)
        stmt.run(session)
    }

    getSession(chatId: string): SessionRecord | null {
        const stmt = this.db.prepare('SELECT * FROM sessions WHERE chat_id = ?')
        const row = stmt.get(chatId) as SessionRow | undefined

        if (!row) {
            return null
        }

        return {
            chatId: row.chat_id,
            workerType: row.worker_type,
            repoPath: row.repo_path,
            mode: row.mode,
            pendingTask: row.pending_task,
            sessionName: row.session_name,
            updatedAt: row.updated_at,
        }
    }

    listSessions(): SessionRecord[] {
        const stmt = this.db.prepare(
            'SELECT chat_id, worker_type, repo_path, mode, pending_task, session_name, updated_at FROM sessions',
        )
        const rows = stmt.all() as SessionRow[]
        return rows.map(row => ({
            chatId: row.chat_id,
            workerType: row.worker_type,
            repoPath: row.repo_path,
            mode: row.mode,
            pendingTask: row.pending_task,
            sessionName: row.session_name,
            updatedAt: row.updated_at,
        }))
    }

    createJob(job: Job): void {
        const insertJob = this.db.prepare(`
      INSERT INTO jobs (
        id, repo, branch_name, worktree_path, worker_type, prompt_text,
        policy_profile, artifact_paths, status, created_at, updated_at, started_at, finished_at
      ) VALUES (
        @id, @repo, @branch_name, @worktree_path, @worker_type, @prompt_text,
        @policy_profile, @artifact_paths, @status, @created_at, @updated_at, @started_at, @finished_at
      )
    `)

        insertJob.run({
            id: job.id,
            repo: job.repo,
            branch_name: job.branchName,
            worktree_path: job.worktreePath,
            worker_type: job.workerType,
            prompt_text: job.promptText,
            policy_profile: JSON.stringify(job.policyProfile),
            artifact_paths: JSON.stringify(job.artifactPaths),
            status: job.status,
            created_at: job.createdAt,
            updated_at: job.updatedAt,
            started_at: job.startedAt,
            finished_at: job.finishedAt,
        })
    }

    createJobWithAudit(job: Job, event: AuditEvent): void {
        const insertJob = this.db.prepare(`
      INSERT INTO jobs (
        id, repo, branch_name, worktree_path, worker_type, prompt_text,
        policy_profile, artifact_paths, status, created_at, updated_at, started_at, finished_at
      ) VALUES (
        @id, @repo, @branch_name, @worktree_path, @worker_type, @prompt_text,
        @policy_profile, @artifact_paths, @status, @created_at, @updated_at, @started_at, @finished_at
      )
    `)
        const insertAudit = this.db.prepare(`
      INSERT INTO audit_events (job_id, timestamp, actor, event_type, details)
      VALUES (@jobId, @timestamp, @actor, @eventType, @details)
    `)
        const tx = this.db.transaction(() => {
            insertJob.run({
                id: job.id,
                repo: job.repo,
                branch_name: job.branchName,
                worktree_path: job.worktreePath,
                worker_type: job.workerType,
                prompt_text: job.promptText,
                policy_profile: JSON.stringify(job.policyProfile),
                artifact_paths: JSON.stringify(job.artifactPaths),
                status: job.status,
                created_at: job.createdAt,
                updated_at: job.updatedAt,
                started_at: job.startedAt,
                finished_at: job.finishedAt,
            })
            insertAudit.run(event)
        })
        tx()
    }

    updateJobStatus(
        jobId: string,
        status: JobStatus,
        updatedAt: string,
        finishedAt: string | null,
    ): void {
        const stmt = this.db.prepare(`
      UPDATE jobs
      SET status = ?, updated_at = ?, finished_at = COALESCE(?, finished_at)
      WHERE id = ?
    `)
        stmt.run(status, updatedAt, finishedAt, jobId)
    }

    updateJobArtifacts(jobId: string, artifactPaths: string[], updatedAt: string): void {
        const stmt = this.db.prepare(
            'UPDATE jobs SET artifact_paths = ?, updated_at = ? WHERE id = ?',
        )
        stmt.run(JSON.stringify(artifactPaths), updatedAt, jobId)
    }

    listJobs(limit = 20): Job[] {
        const stmt = this.db.prepare(`
      SELECT * FROM jobs
      ORDER BY created_at DESC
      LIMIT ?
    `)
        const rows = stmt.all(limit) as JobRow[]
        return rows.map(row =>
            JobSchema.parse({
                id: row.id,
                repo: row.repo,
                branchName: row.branch_name,
                worktreePath: row.worktree_path,
                workerType: row.worker_type,
                promptText: row.prompt_text,
                policyProfile: JSON.parse(String(row.policy_profile)),
                artifactPaths: JSON.parse(String(row.artifact_paths)),
                status: row.status,
                createdAt: row.created_at,
                updatedAt: row.updated_at,
                startedAt: row.started_at,
                finishedAt: row.finished_at,
            }),
        )
    }

    getJob(jobId: string): Job | null {
        const stmt = this.db.prepare('SELECT * FROM jobs WHERE id = ?')
        const row = stmt.get(jobId) as JobRow | undefined
        if (!row) {
            return null
        }

        return JobSchema.parse({
            id: row.id,
            repo: row.repo,
            branchName: row.branch_name,
            worktreePath: row.worktree_path,
            workerType: row.worker_type,
            promptText: row.prompt_text,
            policyProfile: JSON.parse(String(row.policy_profile)),
            artifactPaths: JSON.parse(String(row.artifact_paths)),
            status: row.status,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            startedAt: row.started_at,
            finishedAt: row.finished_at,
        })
    }

    appendAuditEvent(event: AuditEvent): void {
        const stmt = this.db.prepare(`
      INSERT INTO audit_events (job_id, timestamp, actor, event_type, details)
      VALUES (@jobId, @timestamp, @actor, @eventType, @details)
    `)
        stmt.run(event)
    }

    getAuditEvents(jobId: string): AuditEvent[] {
        const stmt = this.db.prepare(`
      SELECT id, job_id, timestamp, actor, event_type, details
      FROM audit_events
      WHERE job_id = ?
      ORDER BY id ASC
    `)
        const rows = stmt.all(jobId) as AuditRow[]
        return rows.map(row => ({
            id: row.id,
            jobId: row.job_id,
            timestamp: row.timestamp,
            actor: row.actor,
            eventType: row.event_type,
            details: row.details,
        }))
    }

    requestApproval(jobId: string, action: string, requestedAt: string): void {
        const stmt = this.db.prepare(`
      INSERT INTO approvals (
        job_id, action, requested_at, requested_by, status, resolved_at, resolved_by, resolution_note
      ) VALUES (?, ?, ?, 'system', 'pending', NULL, NULL, NULL)
    `)
        stmt.run(jobId, action, requestedAt)
    }

    resolveApproval(
        jobId: string,
        action: string,
        status: 'approved' | 'rejected',
        resolvedAt: string,
        resolutionNote: string | null,
    ): void {
        const stmt = this.db.prepare(`
      UPDATE approvals
      SET status = ?, resolved_at = ?, resolved_by = 'telegram_user', resolution_note = ?
      WHERE id = (
        SELECT id FROM approvals
        WHERE job_id = ? AND action = ? AND status = 'pending'
        ORDER BY id DESC
        LIMIT 1
      )
    `)
        stmt.run(status, resolvedAt, resolutionNote, jobId, action)
    }

    listApprovals(jobId: string): ApprovalRecord[] {
        const stmt = this.db.prepare(`
      SELECT id, job_id, action, requested_at, requested_by, status, resolved_at, resolved_by, resolution_note
      FROM approvals
      WHERE job_id = ?
      ORDER BY id DESC
    `)
        const rows = stmt.all(jobId) as ApprovalRow[]
        return rows.map(row => ({
            id: row.id,
            jobId: row.job_id,
            action: row.action,
            requestedAt: row.requested_at,
            requestedBy: row.requested_by,
            status: row.status,
            resolvedAt: row.resolved_at,
            resolvedBy: row.resolved_by,
            resolutionNote: row.resolution_note,
        }))
    }

    getPendingApproval(jobId: string): ApprovalRecord | null {
        const stmt = this.db.prepare(`
      SELECT id, job_id, action, requested_at, requested_by, status, resolved_at, resolved_by, resolution_note
      FROM approvals
      WHERE job_id = ? AND status = 'pending'
      ORDER BY id DESC
      LIMIT 1
    `)
        const row = stmt.get(jobId) as ApprovalRow | undefined
        if (!row) {
            return null
        }
        return {
            id: row.id,
            jobId: row.job_id,
            action: row.action,
            requestedAt: row.requested_at,
            requestedBy: row.requested_by,
            status: row.status,
            resolvedAt: row.resolved_at,
            resolvedBy: row.resolved_by,
            resolutionNote: row.resolution_note,
        }
    }
}

export type { SessionRecord }
