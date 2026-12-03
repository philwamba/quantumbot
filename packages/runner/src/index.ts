import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type {
    ApprovalRecord,
    ExecutionMode,
    Job,
    JobStatus,
    PolicyProfile,
    WorkerAdapter,
    WorkerResult,
    WorkerType,
} from '@quantumbot/core'
import type { SessionRecord } from '@quantumbot/storage'
import { buildContextPack } from '@quantumbot/search'
import { isCommandAllowed, isPathAllowed, policySummary } from '@quantumbot/security'
import { QuantumStorage } from '@quantumbot/storage'
import {
    ensureDir,
    logger,
    nowIso,
    sanitizeBranchName,
    splitKeywords,
} from '@quantumbot/utils'
import { ClaudeCodeWorker } from '@quantumbot/worker-claude-code'
import { CodexWorker } from '@quantumbot/worker-codex'
import { execa } from 'execa'
import pty from 'node-pty'
import { simpleGit } from 'simple-git'

export interface JobRequest {
    repoPath: string
    promptText: string
    workerType: WorkerType
    policyProfile: PolicyProfile
    executionMode?: ExecutionMode
}

export interface RunnerArtifacts {
    logsPath: string
    diffPath: string
    contextJsonPath: string
    contextMdPath: string
}

interface RunnerStorage {
    createJobWithAudit(job: Job, event: { jobId: string; timestamp: string; actor: 'system' | 'telegram_user' | 'worker'; eventType: string; details: string }): void
    getJob(jobId: string): Job | null
    updateJobStatus(
        jobId: string,
        status: JobStatus,
        updatedAt: string,
        finishedAt: string | null,
    ): void
    updateJobArtifacts(jobId: string, artifactPaths: string[], updatedAt: string): void
    appendAuditEvent(event: { jobId: string; timestamp: string; actor: 'system' | 'telegram_user' | 'worker'; eventType: string; details: string }): void
    requestApproval(jobId: string, action: string, requestedAt: string): void
    resolveApproval(
        jobId: string,
        action: string,
        status: 'approved' | 'rejected',
        resolvedAt: string,
        resolutionNote: string | null,
    ): void
    getPendingApproval(jobId: string): ApprovalRecord | null
    upsertSession(session: SessionRecord): void
    getSession(chatId: string): SessionRecord | null
    listSessions(): SessionRecord[]
    listJobs(limit?: number): Job[]
}

function isLikelyTestFailure(result: WorkerResult): boolean {
    const corpus = [result.stdout, result.stderr, result.testSummary ?? '']
        .join('\n')
        .toLowerCase()
    const testHint =
        /(test|spec|vitest|jest|mocha|pytest|go test|cargo test)/.test(corpus)
    const failureHint =
        /(failed|failing|assert|expect|non-zero|exit code)/.test(corpus)
    return testHint && failureHint
}

function mergeWorkerResults(
    first: WorkerResult,
    second: WorkerResult,
): WorkerResult {
    return {
        status: second.status,
        stdout: [first.stdout, second.stdout]
            .filter(Boolean)
            .join('\n\n--- retry attempt ---\n\n'),
        stderr: [first.stderr, second.stderr]
            .filter(Boolean)
            .join('\n\n--- retry attempt ---\n\n'),
        commandsExecuted: [
            ...first.commandsExecuted,
            ...second.commandsExecuted,
        ],
        diffPath: second.diffPath ?? first.diffPath,
        testSummary: [first.testSummary, second.testSummary]
            .filter(Boolean)
            .join(' | '),
    }
}

export class QuantumRunner {
    private readonly storage: RunnerStorage
    private readonly workers: Record<WorkerType, WorkerAdapter>

    constructor(
        storage: RunnerStorage = new QuantumStorage(),
        workers?: Partial<Record<WorkerType, WorkerAdapter>>,
    ) {
        this.storage = storage
        this.workers = {
            'claude-code': new ClaudeCodeWorker(),
            codex: new CodexWorker(),
            ...workers,
        }
    }

    private async restoreOriginalBranch(job: Job): Promise<void> {
        if (job.executionMode === 'inplace' && job.originalBranch) {
            const git = simpleGit(job.repo)
            await git.checkout(job.originalBranch).catch(err => {
                logger.warn(
                    { jobId: job.id, branch: job.originalBranch, error: err.message },
                    'failed to restore original branch',
                )
            })
        }
    }

    async createJob(request: JobRequest): Promise<Job> {
        const id = crypto.randomUUID()
        const branchSuffix = sanitizeBranchName(request.promptText || id)
        const branchName = `quantumbot/${id.slice(0, 8)}-${branchSuffix || 'task'}`
        const executionMode = request.executionMode ?? 'inplace'
        const worktreePath =
            executionMode === 'inplace'
                ? request.repoPath
                : path.join(request.repoPath, '.quantumbot-worktrees', id)

        if (executionMode === 'isolated') {
            ensureDir(path.dirname(worktreePath))
        }

        const git = simpleGit(request.repoPath)
        await git.fetch().catch(() => undefined)
        const currentBranch = (
            await git.revparse(['--abbrev-ref', 'HEAD'])
        ).trim()
        if (executionMode === 'inplace') {
            await git.checkoutBranch(branchName, currentBranch)
        } else {
            await git.raw([
                'worktree',
                'add',
                '-b',
                branchName,
                worktreePath,
                currentBranch,
            ])
        }

        const now = nowIso()
        const job: Job = {
            id,
            repo: request.repoPath,
            branchName,
            worktreePath,
            workerType: request.workerType,
            promptText: request.promptText,
            policyProfile: request.policyProfile,
            artifactPaths: [],
            status: 'created',
            createdAt: now,
            updatedAt: now,
            startedAt: null,
            finishedAt: null,
            executionMode,
            originalBranch: executionMode === 'inplace' ? currentBranch : undefined,
        }

        this.storage.createJobWithAudit(job, {
            jobId: job.id,
            timestamp: now,
            actor: 'system',
            eventType: 'job.created',
            details: `worker=${job.workerType} repo=${job.repo} branch=${job.branchName}`,
        })

        return job
    }

    async runJob(jobId: string): Promise<Job> {
        const job = this.storage.getJob(jobId)
        if (!job) {
            throw new Error(`Job not found: ${jobId}`)
        }

        const queuedAt = nowIso()
        this.storage.updateJobStatus(job.id, 'queued', queuedAt, null)
        this.storage.appendAuditEvent({
            jobId: job.id,
            timestamp: queuedAt,
            actor: 'system',
            eventType: 'job.queued',
            details: 'Job entered queue.',
        })

        const startedAt = nowIso()
        this.storage.updateJobStatus(job.id, 'running', startedAt, null)
        this.storage.appendAuditEvent({
            jobId: job.id,
            timestamp: startedAt,
            actor: 'system',
            eventType: 'job.running',
            details: policySummary(job.policyProfile),
        })

        const repoPathCheck = isPathAllowed(job.repo, job.policyProfile)
        const worktreePathCheck = isPathAllowed(job.worktreePath, job.policyProfile)
        if (!repoPathCheck.allowed || !worktreePathCheck.allowed) {
            const pausedAt = nowIso()
            this.storage.updateJobStatus(job.id, 'needs_review', pausedAt, null)
            this.storage.requestApproval(
                job.id,
                'path-access',
                pausedAt,
            )
            this.storage.appendAuditEvent({
                jobId: job.id,
                timestamp: pausedAt,
                actor: 'system',
                eventType: 'policy.violation',
                details:
                    repoPathCheck.reason ??
                    worktreePathCheck.reason ??
                    'Path policy violation',
            })
            await this.restoreOriginalBranch(job)
            return this.storage.getJob(job.id) as Job
        }

        const artifacts = await this.prepareArtifacts(job)
        const worker = this.workers[job.workerType]

        const cmdCheck = isCommandAllowed(
            worker.id === 'codex' ? 'codex exec' : 'claude code',
            job.policyProfile,
        )
        logger.info(
            {
                jobId: job.id,
                worker: worker.id,
                allowed: cmdCheck.allowed,
                reason: cmdCheck.reason ?? null,
            },
            'worker startup command policy decision',
        )
        if (!cmdCheck.allowed) {
            const pausedAt = nowIso()
            this.storage.updateJobStatus(job.id, 'needs_review', pausedAt, null)
            this.storage.requestApproval(job.id, 'worker-start', pausedAt)
            this.storage.appendAuditEvent({
                jobId: job.id,
                timestamp: pausedAt,
                actor: 'system',
                eventType: 'policy.violation',
                details: cmdCheck.reason ?? 'Policy violation',
            })
            await this.restoreOriginalBranch(job)
            return this.storage.getJob(job.id) as Job
        }

        const contextPack = await buildContextPack(
            job.worktreePath,
            splitKeywords(job.promptText),
        )
        fs.writeFileSync(
            artifacts.contextJsonPath,
            contextPack.jsonSummary,
            'utf8',
        )
        fs.writeFileSync(
            artifacts.contextMdPath,
            contextPack.markdownSummary,
            'utf8',
        )

        const runPlan = {
            workspacePath: job.worktreePath,
            contextPack,
            policy: job.policyProfile,
            prompt: job.promptText,
        }

        const initialResult = await worker.run(runPlan)
        let result = initialResult
        let attempts = 1

        if (
            initialResult.status === 'failed' &&
            job.policyProfile.maxRetryOnTestFailure === 1 &&
            isLikelyTestFailure(initialResult)
        ) {
            this.storage.appendAuditEvent({
                jobId: job.id,
                timestamp: nowIso(),
                actor: 'system',
                eventType: 'job.retry',
                details: 'Retrying once after likely test failure.',
            })
            const retryResult = await worker.run(runPlan)
            result = mergeWorkerResults(initialResult, retryResult)
            attempts = 2
        }

        let workerCommandViolation: string | null = null
        for (const command of result.commandsExecuted) {
            const commandCheck = isCommandAllowed(command, job.policyProfile)
            logger.info(
                {
                    jobId: job.id,
                    command,
                    allowed: commandCheck.allowed,
                    reason: commandCheck.reason ?? null,
                },
                'worker command policy decision',
            )
            this.storage.appendAuditEvent({
                jobId: job.id,
                timestamp: nowIso(),
                actor: 'worker',
                eventType: 'worker.command',
                details: `${commandCheck.allowed ? 'allowed' : 'blocked'} ${command}`,
            })
            if (!commandCheck.allowed && !workerCommandViolation) {
                workerCommandViolation =
                    commandCheck.reason ?? `Blocked command: ${command}`
            }
        }

        const logBody = [
            `job_id=${job.id}`,
            `worker=${job.workerType}`,
            `attempts=${attempts}`,
            `status=${result.status}`,
            '---stdout---',
            result.stdout,
            '---stderr---',
            result.stderr,
            '---commands---',
            result.commandsExecuted.join('\n'),
            '---test-summary---',
            result.testSummary ?? '',
        ].join('\n')

        fs.writeFileSync(artifacts.logsPath, logBody, 'utf8')

        const diff = await execa('git', ['diff', '--binary'], {
            cwd: job.worktreePath,
            reject: false,
        })
        fs.writeFileSync(artifacts.diffPath, diff.stdout ?? '', 'utf8')

        const finishedAt = nowIso()
        this.storage.appendAuditEvent({
            jobId: job.id,
            timestamp: finishedAt,
            actor: 'worker',
            eventType: 'worker.completed',
            details: `status=${result.status} commands=${result.commandsExecuted.join(' | ')}`,
        })

        if (result.status === 'needs_review') {
            this.storage.updateJobStatus(job.id, 'needs_review', finishedAt, null)
            this.storage.requestApproval(job.id, 'worker-review', finishedAt)
            this.storage.appendAuditEvent({
                jobId: job.id,
                timestamp: finishedAt,
                actor: 'system',
                eventType: 'approval.requested',
                details: 'Worker requested manual review/approval.',
            })
            await this.restoreOriginalBranch(job)
            return this.storage.getJob(job.id) as Job
        }

        if (workerCommandViolation) {
            this.storage.updateJobStatus(
                job.id,
                'needs_review',
                finishedAt,
                null,
            )
            this.storage.requestApproval(job.id, 'worker-command', finishedAt)
            this.storage.appendAuditEvent({
                jobId: job.id,
                timestamp: finishedAt,
                actor: 'system',
                eventType: 'policy.violation',
                details: workerCommandViolation,
            })
            await this.restoreOriginalBranch(job)
            return this.storage.getJob(job.id) as Job
        }

        this.storage.updateJobStatus(
            job.id,
            result.status === 'success'
                ? 'success'
                : result.status === 'failed'
                  ? 'failed'
                  : 'needs_review',
            finishedAt,
            finishedAt,
        )

        await this.restoreOriginalBranch(job)
        return this.storage.getJob(job.id) as Job
    }

    listJobs(limit = 10): Job[] {
        return this.storage.listJobs(limit)
    }

    getJob(jobId: string): Job | null {
        return this.storage.getJob(jobId)
    }

    getPendingApproval(jobId: string): ApprovalRecord | null {
        return this.storage.getPendingApproval(jobId)
    }

    getJobLogs(jobId: string): string {
        const logsPath = this.getArtifactPath(jobId, 'logs.txt')
        return fs.existsSync(logsPath)
            ? fs.readFileSync(logsPath, 'utf8')
            : 'No logs found.'
    }

    getJobDiff(jobId: string): string {
        const diffPath = this.getArtifactPath(jobId, 'changes.diff')
        return fs.existsSync(diffPath)
            ? fs.readFileSync(diffPath, 'utf8')
            : 'No diff found.'
    }

    cancelJob(jobId: string): Job | null {
        const job = this.storage.getJob(jobId)
        if (!job) return null

        const now = nowIso()
        this.storage.updateJobStatus(jobId, 'canceled', now, now)
        this.storage.appendAuditEvent({
            jobId,
            timestamp: now,
            actor: 'telegram_user',
            eventType: 'job.canceled',
            details: 'Canceled via command.',
        })

        return this.storage.getJob(jobId)
    }

    approveJob(jobId: string, action: string): Job | null {
        const job = this.storage.getJob(jobId)
        if (!job) return null

        const now = nowIso()
        const pendingApproval = this.storage.getPendingApproval(jobId)
        if (pendingApproval) {
            const approved = action === 'resume'
            this.storage.resolveApproval(
                jobId,
                pendingApproval.action,
                approved ? 'approved' : 'rejected',
                now,
                `action=${action}`,
            )
            if (approved) {
                this.storage.updateJobStatus(jobId, 'queued', now, null)
            }
        }

        this.storage.appendAuditEvent({
            jobId,
            timestamp: now,
            actor: 'telegram_user',
            eventType: 'job.approval',
            details: `action=${action}`,
        })

        return this.storage.getJob(jobId)
    }

    upsertSession(session: SessionRecord): void {
        this.storage.upsertSession(session)
    }

    getSession(chatId: string): SessionRecord | null {
        return this.storage.getSession(chatId)
    }

    async recoverInteractiveSessions(): Promise<number> {
        const sessions = this.storage
            .listSessions()
            .filter(session => session.mode === 'session')
        let recovered = 0
        for (const session of sessions) {
            await this.startSessionTerminal(session.chatId, session.repoPath)
            recovered += 1
        }
        return recovered
    }

    async startSessionTerminal(chatId: string, cwd: string): Promise<string> {
        const sessionName = `qb-${chatId}`
        const shell = process.env.SHELL || '/bin/bash'

        try {
            await execa('tmux', ['has-session', '-t', sessionName], {
                reject: true,
            })
            const existing = this.getSession(chatId)
            if (existing) {
                this.storage.upsertSession({
                    ...existing,
                    sessionName,
                    updatedAt: nowIso(),
                })
            }
            return sessionName
        } catch {
            // fall through
        }

        try {
            await execa(
                'tmux',
                ['new-session', '-d', '-s', sessionName, '-c', cwd, shell],
                {
                    reject: true,
                },
            )
            const existing = this.getSession(chatId)
            if (existing) {
                this.storage.upsertSession({
                    ...existing,
                    sessionName,
                    updatedAt: nowIso(),
                })
            }
            return sessionName
        } catch {
            logger.warn('tmux unavailable, using node-pty fallback')
            const terminal = pty.spawn(shell, [], { cwd, cols: 120, rows: 30 })
            terminal.write('echo "QuantumBot session started"\r')
            const existing = this.getSession(chatId)
            if (existing) {
                this.storage.upsertSession({
                    ...existing,
                    sessionName: `pty-${chatId}`,
                    updatedAt: nowIso(),
                })
            }
            return `pty-${chatId}`
        }
    }

    async runSessionCommand(
        chatId: string,
        workerType: WorkerType,
        prompt: string,
        policy: PolicyProfile,
        cwd: string,
    ): Promise<string> {
        const pathCheck = isPathAllowed(cwd, policy)
        if (!pathCheck.allowed) {
            this.storage.appendAuditEvent({
                jobId: chatId,
                timestamp: nowIso(),
                actor: 'system',
                eventType: 'policy.violation',
                details: pathCheck.reason ?? `Blocked session path: ${cwd}`,
            })
            return `Command blocked: ${pathCheck.reason}`
        }

        const startupCommand =
            workerType === 'codex' ? 'codex exec' : 'claude code'
        const policyCheck = isCommandAllowed(startupCommand, policy)
        logger.info(
            {
                jobId: chatId,
                workerType,
                command: startupCommand,
                allowed: policyCheck.allowed,
                reason: policyCheck.reason ?? null,
            },
            'session command policy decision',
        )
        if (!policyCheck.allowed) {
            this.storage.appendAuditEvent({
                jobId: chatId,
                timestamp: nowIso(),
                actor: 'system',
                eventType: 'policy.violation',
                details:
                    policyCheck.reason ??
                    `Blocked session worker command: ${startupCommand}`,
            })
            return `Command blocked: ${policyCheck.reason}`
        }

        this.storage.appendAuditEvent({
            jobId: chatId,
            timestamp: nowIso(),
            actor: 'telegram_user',
            eventType: 'session.command',
            details: `worker=${workerType} prompt=${prompt}`,
        })

        const worker = this.workers[workerType]
        const contextPack = await buildContextPack(cwd, splitKeywords(prompt))
        const result = await worker.run({
            workspacePath: cwd,
            contextPack,
            policy,
            prompt,
        })

        logger.info(
            {
                jobId: chatId,
                workerType,
                status: result.status,
            },
            'session worker run executed',
        )

        for (const workerCommand of result.commandsExecuted) {
            this.storage.appendAuditEvent({
                jobId: chatId,
                timestamp: nowIso(),
                actor: 'worker',
                eventType: 'worker.command',
                details: workerCommand,
            })
        }

        const output = [result.stdout, result.stderr].filter(Boolean).join('\n')
        return output.slice(0, 7000)
    }

    private getArtifactsRoot(job: Job): string {
        if (job.executionMode === 'inplace') {
            return path.join(os.homedir(), '.quantumbot', 'artifacts', job.id)
        }
        return path.join(job.worktreePath, '.quantumbot', job.id)
    }

    private async prepareArtifacts(job: Job): Promise<RunnerArtifacts> {
        const artifactsRoot = this.getArtifactsRoot(job)
        ensureDir(artifactsRoot)

        const logsPath = path.join(artifactsRoot, 'logs.txt')
        const diffPath = path.join(artifactsRoot, 'changes.diff')
        const contextJsonPath = path.join(artifactsRoot, 'context-pack.json')
        const contextMdPath = path.join(artifactsRoot, 'context-pack.md')

        const artifacts = [logsPath, diffPath, contextJsonPath, contextMdPath]
        this.storage.updateJobArtifacts(job.id, artifacts, nowIso())

        return { logsPath, diffPath, contextJsonPath, contextMdPath }
    }

    private getArtifactPath(jobId: string, artifactName: string): string {
        const job = this.storage.getJob(jobId)
        if (!job) return ''
        const artifactsRoot = this.getArtifactsRoot(job)
        return path.join(artifactsRoot, artifactName)
    }
}
