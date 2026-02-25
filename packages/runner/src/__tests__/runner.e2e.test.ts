import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { execa } from 'execa'
import { afterEach, describe, expect, test } from 'vitest'

import type {
    ApprovalRecord,
    AuditEvent,
    Job,
    JobStatus,
    WorkerAdapter,
    WorkerResult,
    WorkerRunPlan,
} from '../../../core/src/index.js'
import type { SessionRecord } from '../../../storage/src/index.js'
import { QuantumRunner } from '../index.js'

class StubWorker implements WorkerAdapter {
    readonly id = 'codex' as const
    private calls = 0

    constructor(private readonly results: WorkerResult[]) {}

    async run(plan: WorkerRunPlan): Promise<WorkerResult> {
        void plan
        const result = this.results[Math.min(this.calls, this.results.length - 1)]
        this.calls += 1
        return result
    }
}

class InMemoryStorage {
    private jobs = new Map<string, Job>()
    private sessions = new Map<string, SessionRecord>()
    private audits: AuditEvent[] = []
    private approvals: ApprovalRecord[] = []

    createJobWithAudit(job: Job, event: AuditEvent): void {
        this.jobs.set(job.id, job)
        this.audits.push(event)
    }

    getJob(jobId: string): Job | null {
        return this.jobs.get(jobId) ?? null
    }

    updateJobStatus(
        jobId: string,
        status: JobStatus,
        updatedAt: string,
        finishedAt: string | null,
    ): void {
        const job = this.jobs.get(jobId)
        if (!job) return
        this.jobs.set(jobId, {
            ...job,
            status,
            updatedAt,
            finishedAt: finishedAt ?? job.finishedAt,
        })
    }

    updateJobArtifacts(jobId: string, artifactPaths: string[], updatedAt: string): void {
        const job = this.jobs.get(jobId)
        if (!job) return
        this.jobs.set(jobId, {
            ...job,
            artifactPaths,
            updatedAt,
        })
    }

    appendAuditEvent(event: AuditEvent): void {
        this.audits.push(event)
    }

    requestApproval(jobId: string, action: string, requestedAt: string): void {
        this.approvals.push({
            id: this.approvals.length + 1,
            jobId,
            action,
            requestedAt,
            requestedBy: 'system',
            status: 'pending',
            resolvedAt: null,
            resolvedBy: null,
            resolutionNote: null,
        })
    }

    resolveApproval(
        jobId: string,
        action: string,
        status: 'approved' | 'rejected',
        resolvedAt: string,
        resolutionNote: string | null,
    ): void {
        const pending = [...this.approvals]
            .reverse()
            .find(
                record =>
                    record.jobId === jobId &&
                    record.action === action &&
                    record.status === 'pending',
            )
        if (!pending) return
        pending.status = status
        pending.resolvedAt = resolvedAt
        pending.resolvedBy = 'telegram_user'
        pending.resolutionNote = resolutionNote
    }

    getPendingApproval(jobId: string): ApprovalRecord | null {
        return (
            [...this.approvals]
                .reverse()
                .find(
                    record =>
                        record.jobId === jobId && record.status === 'pending',
                ) ?? null
        )
    }

    upsertSession(session: SessionRecord): void {
        this.sessions.set(session.chatId, session)
    }

    getSession(chatId: string): SessionRecord | null {
        return this.sessions.get(chatId) ?? null
    }

    listSessions(): SessionRecord[] {
        return [...this.sessions.values()]
    }

    listJobs(limit = 20): Job[] {
        return [...this.jobs.values()].slice(0, limit)
    }
}

const tempPaths: string[] = []

async function createGitRepo(): Promise<string> {
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-repo-'))
    tempPaths.push(repoPath)

    await execa('git', ['init'], { cwd: repoPath })
    await execa('git', ['config', 'user.email', 'test@example.com'], {
        cwd: repoPath,
    })
    await execa('git', ['config', 'user.name', 'QuantumBot Test'], {
        cwd: repoPath,
    })

    fs.writeFileSync(path.join(repoPath, 'README.md'), '# test\n', 'utf8')
    await execa('git', ['add', '.'], { cwd: repoPath })
    await execa('git', ['commit', '-m', 'init'], { cwd: repoPath })

    return repoPath
}

afterEach(() => {
    for (const p of tempPaths.splice(0)) {
        fs.rmSync(p, { recursive: true, force: true })
    }
})

describe('QuantumRunner e2e', () => {
    test('retries once on likely test failure', async () => {
        const repoPath = await createGitRepo()
        const storage = new InMemoryStorage()

        const worker = new StubWorker([
            {
                status: 'failed',
                stdout: 'vitest failed: assertion error',
                stderr: 'test failed',
                commandsExecuted: ['codex exec fix tests'],
                testSummary: 'tests failed',
            },
            {
                status: 'success',
                stdout: 'all good',
                stderr: '',
                commandsExecuted: ['codex exec fix tests'],
                testSummary: 'tests passed',
            },
        ])

        const runner = new QuantumRunner(storage, { codex: worker })
        const job = await runner.createJob({
            repoPath,
            promptText: 'fix failing tests in readme',
            workerType: 'codex',
            policyProfile: {
                commandAllowlist: ['codex exec'],
                blockedPathPatterns: [],
                networkEnabled: true,
                allowDependencyInstalls: false,
                maxRuntimeSeconds: 60,
                maxRetryOnTestFailure: 1,
            },
        })

        const completed = await runner.runJob(job.id)
        expect(completed.status).toBe('success')

        const logs = runner.getJobLogs(job.id)
        expect(logs).toContain('attempts=2')
    })

    test('moves to needs_review on disallowed worker command and requests approval', async () => {
        const repoPath = await createGitRepo()
        const storage = new InMemoryStorage()

        const worker = new StubWorker([
            {
                status: 'success',
                stdout: 'done',
                stderr: '',
                commandsExecuted: ['rm -rf /tmp/unsafe'],
                testSummary: 'n/a',
            },
        ])

        const runner = new QuantumRunner(storage, { codex: worker })
        const job = await runner.createJob({
            repoPath,
            promptText: 'run command',
            workerType: 'codex',
            policyProfile: {
                commandAllowlist: ['codex exec'],
                blockedPathPatterns: [],
                networkEnabled: true,
                allowDependencyInstalls: false,
                maxRuntimeSeconds: 60,
                maxRetryOnTestFailure: 1,
            },
        })

        const completed = await runner.runJob(job.id)
        expect(completed.status).toBe('needs_review')
        const pending = runner.getPendingApproval(job.id)
        expect(pending?.status).toBe('pending')
    })
})
