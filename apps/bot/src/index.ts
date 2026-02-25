import path from 'node:path'

import type { PolicyProfile, WorkerType } from '@quantumbot/core'
import { QuantumRunner } from '@quantumbot/runner'
import { redactSecrets } from '@quantumbot/security'
import { logger, nowIso } from '@quantumbot/utils'
import { execa } from 'execa'
import { Telegraf } from 'telegraf'
import { z } from 'zod'

import {
    parseApproveCommand,
    parseRepoCloneCommand,
    parseRepoSetCommand,
    parseTaskCommand,
    parseUseCommand,
} from './commands.js'
import { loadConfig } from './config.js'

function basePolicy(allowlist: string[]): PolicyProfile {
    return {
        commandAllowlist: allowlist,
        blockedPathPatterns: [
            '\\.env',
            '\\.ssh',
            'credentials',
            'id_rsa',
            'id_ed25519',
        ],
        networkEnabled: false,
        allowDependencyInstalls: false,
        maxRuntimeSeconds: 1800,
        maxRetryOnTestFailure: 1,
    }
}

function workerFromSession(useValue: string): WorkerType {
    return useValue === 'claude' ? 'claude-code' : 'codex'
}

type NaturalIntent =
    | { type: 'use'; worker: 'claude' | 'codex' }
    | { type: 'repo_set'; repoPath: string }
    | { type: 'task'; text: string }
    | { type: 'run' }
    | { type: 'status' }
    | { type: 'logs' }
    | { type: 'diff' }

function parseNaturalIntent(input: string): NaturalIntent | null {
    const text = input.trim()
    const normalized = text.toLowerCase()

    if (/(^|\b)(use|switch|set)\b.*\bcodex\b/.test(normalized)) {
        return { type: 'use', worker: 'codex' }
    }
    if (/(^|\b)(use|switch|set)\b.*\bclaude\b/.test(normalized)) {
        return { type: 'use', worker: 'claude' }
    }

    if (
        /(^|\b)(run|execute|start|go ahead|do it)\b/.test(normalized) &&
        !normalized.includes('status')
    ) {
        return { type: 'run' }
    }

    if (/(^|\b)(status|progress|state)\b/.test(normalized)) {
        return { type: 'status' }
    }
    if (/(^|\b)(logs|log output)\b/.test(normalized)) {
        return { type: 'logs' }
    }
    if (/(^|\b)(diff|changes|patch)\b/.test(normalized)) {
        return { type: 'diff' }
    }

    const repoMatch =
        text.match(
            /(?:repo|repository|project)\s*(?:set|is|at|to)?\s*(\/[^\s]+|[A-Za-z]:\\[^\s]+)/i,
        ) ?? text.match(/^(\/[^\s]+|[A-Za-z]:\\[^\s]+)$/)
    if (repoMatch?.[1]) {
        return { type: 'repo_set', repoPath: repoMatch[1] }
    }

    if (/(^|\b)(task|job|please)\b/.test(normalized)) {
        const taskText = text
            .replace(/^(task|job)\s*[:\-]?\s*/i, '')
            .trim()
        if (taskText.length >= 3) {
            return { type: 'task', text: taskText }
        }
    }

    if (text.length >= 3) {
        return { type: 'task', text }
    }

    return null
}

function between(
    text: string,
    startMarker: string,
    endMarker: string,
): string {
    const start = text.indexOf(startMarker)
    if (start === -1) {
        return ''
    }
    const contentStart = start + startMarker.length
    if (!endMarker) {
        return text.slice(contentStart).trim()
    }
    const end = text.indexOf(endMarker, contentStart)
    const contentEnd = end === -1 ? text.length : end
    return text.slice(contentStart, contentEnd).trim()
}

function formatWorkerResponse(rawLogs: string): string {
    const stdout = between(rawLogs, '---stdout---', '---stderr---')
    const stderr = between(rawLogs, '---stderr---', '---commands---')
    const testSummary = between(rawLogs, '---test-summary---', '')

    const parts: string[] = []
    if (testSummary) {
        parts.push(`test_summary: ${testSummary}`)
    }
    if (stdout) {
        parts.push(`stdout:\n${stdout}`)
    }
    if (stderr) {
        parts.push(`stderr:\n${stderr}`)
    }

    if (parts.length === 0) {
        return 'No worker output captured.'
    }

    return parts.join('\n\n')
}

export async function startBot(): Promise<void> {
    const config = loadConfig()
    const runner = new QuantumRunner()

    const token = z.string().min(1).parse(config.telegramBotToken)
    const bot = new Telegraf(token)
    const recovered = await runner.recoverInteractiveSessions()
    if (recovered > 0) {
        logger.info({ recovered }, 'recovered session terminals')
    }

    bot.use(async (ctx, next) => {
        const raw =
            ctx.message && 'text' in ctx.message ? ctx.message.text : ''
        const message = typeof raw === 'string' ? raw : ''
        const chatId = ctx.chat ? String(ctx.chat.id) : 'unknown'
        logger.info(
            {
                chatId,
                command: redactSecrets(message).slice(0, 400),
            },
            'telegram command received',
        )
        if (ctx.chat) {
            await ctx.sendChatAction('typing').catch(() => undefined)
        }
        await next()
    })

    bot.start(async ctx => {
        const chatId = String(ctx.chat.id)
        runner.upsertSession({
            chatId,
            workerType: config.defaultWorker,
            repoPath: config.workspaceDirectory,
            mode: config.mode,
            pendingTask: null,
            sessionName: null,
            updatedAt: nowIso(),
        })

        await ctx.reply('QuantumBot ready. Use /help for commands.')
    })

    bot.help(async ctx => {
        await ctx.reply(
            [
                '/start',
                '/help',
                '/use claude|codex',
                '/repo set <path>',
                '/repo clone <url>',
                '/task <text>',
                '/run',
                '/status [job_id]',
                '/diff [job_id]',
                '/logs [job_id]',
                '/approve <job_id> <action>',
                '/cancel <job_id>',
            ].join('\n'),
        )
    })

    bot.command('use', async ctx => {
        try {
            const parsed = parseUseCommand(
                ctx.message.text.replace('/use', '').trim(),
            )
            const chatId = String(ctx.chat.id)
            const session = runner.getSession(chatId)
            if (!session) {
                throw new Error('Session not initialized. Run /start first.')
            }

            runner.upsertSession({
                ...session,
                workerType: workerFromSession(parsed.worker),
                updatedAt: nowIso(),
            })

            await ctx.reply(`Worker set to ${parsed.worker}.`)
        } catch (error) {
            await ctx.reply(
                `Invalid command: ${redactSecrets((error as Error).message)}`,
            )
        }
    })

    bot.command('repo', async ctx => {
        const payload = ctx.message.text.replace('/repo', '').trim()
        const chatId = String(ctx.chat.id)
        const session = runner.getSession(chatId)
        if (!session) {
            await ctx.reply('Run /start first.')
            return
        }

        if (payload.startsWith('set ')) {
            try {
                const parsed = parseRepoSetCommand(payload.slice(4))
                runner.upsertSession({
                    ...session,
                    repoPath: path.resolve(parsed.repoPath),
                    updatedAt: nowIso(),
                })
                await ctx.reply(
                    `Repository set: ${path.resolve(parsed.repoPath)}`,
                )
            } catch (error) {
                await ctx.reply(
                    `Invalid /repo set command: ${redactSecrets((error as Error).message)}`,
                )
            }
            return
        }

        if (payload.startsWith('clone ')) {
            try {
                const parsed = parseRepoCloneCommand(payload.slice(6))
                const repoName =
                    parsed.url
                        .split('/')
                        .pop()
                        ?.replace(/\.git$/, '') || 'repo'
                const target = path.join(config.workspaceDirectory, repoName)
                await execa('git', ['clone', parsed.url, target], {
                    reject: true,
                })
                runner.upsertSession({
                    ...session,
                    repoPath: target,
                    updatedAt: nowIso(),
                })
                await ctx.reply(`Cloned and set repository: ${target}`)
            } catch (error) {
                await ctx.reply(
                    `Clone failed: ${redactSecrets((error as Error).message)}`,
                )
            }
            return
        }

        await ctx.reply('Usage: /repo set <path> | /repo clone <url>')
    })

    bot.command('task', async ctx => {
        try {
            const parsed = parseTaskCommand(
                ctx.message.text.replace('/task', '').trim(),
            )
            const chatId = String(ctx.chat.id)
            const session = runner.getSession(chatId)
            if (!session) {
                throw new Error('Run /start first.')
            }

            runner.upsertSession({
                ...session,
                pendingTask: parsed.text,
                updatedAt: nowIso(),
            })

            await ctx.reply('Task recorded. Use /run to execute.')
        } catch (error) {
            await ctx.reply(
                `Invalid task: ${redactSecrets((error as Error).message)}`,
            )
        }
    })

    bot.command('run', async ctx => {
        const chatId = String(ctx.chat.id)
        const session = runner.getSession(chatId)
        if (!session) {
            await ctx.reply('Run /start first.')
            return
        }

        if (!session.pendingTask) {
            await ctx.reply('No pending task. Use /task <text>.')
            return
        }

        const mode = session.mode
        const policy = basePolicy(config.commandAllowlist)

        if (mode === 'session') {
            await runner.startSessionTerminal(chatId, session.repoPath)
            const output = await runner.runSessionCommand(
                chatId,
                session.workerType,
                session.pendingTask,
                policy,
                session.repoPath,
            )
            runner.upsertSession({
                ...session,
                pendingTask: null,
                updatedAt: nowIso(),
            })
            await ctx.reply(
                `Session command output:\n${redactSecrets(output).slice(0, 3500)}`,
            )
            return
        }

        try {
            const job = await runner.createJob({
                repoPath: session.repoPath,
                promptText: session.pendingTask,
                workerType: session.workerType,
                policyProfile: policy,
                executionMode: config.executionMode,
            })
            await ctx.reply(
                `Job ${job.id} created on ${job.branchName}. Running...`,
            )
            const completed = await runner.runJob(job.id)
            runner.upsertSession({
                ...session,
                pendingTask: null,
                updatedAt: nowIso(),
            })

            await ctx.reply(
                [
                    `Job ${completed.id} status: ${completed.status}`,
                    `Worker: ${completed.workerType}`,
                    `Branch: ${completed.branchName}`,
                    `Worktree: ${completed.worktreePath}`,
                    'Use /logs <job_id> and /diff <job_id> for artifacts.',
                ].join('\n'),
            )
            const logs = runner.getJobLogs(completed.id)
            const workerResponse = formatWorkerResponse(logs)
            await ctx.reply(
                `Worker response:\n${redactSecrets(workerResponse).slice(0, 3500)}`,
            )
        } catch (error) {
            await ctx.reply(
                `Run failed: ${redactSecrets((error as Error).message)}`,
            )
        }
    })

    bot.command('status', async ctx => {
        const payload = ctx.message.text.replace('/status', '').trim()
        if (payload) {
            const job = runner.getJob(payload)
            const pendingApproval = job
                ? runner.getPendingApproval(job.id)
                : null
            await ctx.reply(
                job
                    ? `${job.id}: ${job.status} | branch=${job.branchName}${pendingApproval ? ` | approval=${pendingApproval.action}` : ''}`
                    : 'Job not found.',
            )
            return
        }

        const jobs = runner.listJobs(10)
        if (jobs.length === 0) {
            await ctx.reply('No jobs found.')
            return
        }

        await ctx.reply(
            jobs
                .map(job => `${job.id} | ${job.status} | ${job.workerType}`)
                .join('\n'),
        )
    })

    bot.command('diff', async ctx => {
        const payload = ctx.message.text.replace('/diff', '').trim()
        const jobId = payload || runner.listJobs(1)[0]?.id
        if (!jobId) {
            await ctx.reply('No jobs found.')
            return
        }
        const diff = runner.getJobDiff(jobId)
        await ctx.reply(
            `Diff for ${jobId}:\n${redactSecrets(diff).slice(0, 3500)}`,
        )
    })

    bot.command('logs', async ctx => {
        const payload = ctx.message.text.replace('/logs', '').trim()
        const jobId = payload || runner.listJobs(1)[0]?.id
        if (!jobId) {
            await ctx.reply('No jobs found.')
            return
        }
        const logs = runner.getJobLogs(jobId)
        await ctx.reply(
            `Logs for ${jobId}:\n${redactSecrets(logs).slice(0, 3500)}`,
        )
    })

    bot.command('approve', async ctx => {
        try {
            const payload = ctx.message.text.replace('/approve', '').trim()
            const parsed = parseApproveCommand(payload)
            const job = runner.approveJob(parsed.jobId, parsed.action)
            await ctx.reply(
                job
                    ? `Approval recorded. Job ${job.id} status=${job.status}`
                    : 'Job not found.',
            )
        } catch (error) {
            await ctx.reply(
                `Invalid command: ${redactSecrets((error as Error).message)}`,
            )
        }
    })

    bot.command('cancel', async ctx => {
        const payload = ctx.message.text.replace('/cancel', '').trim()
        if (!payload) {
            await ctx.reply('Usage: /cancel <job_id>')
            return
        }
        const job = runner.cancelJob(payload)
        await ctx.reply(job ? `Canceled ${job.id}` : 'Job not found.')
    })

    bot.on('text', async ctx => {
        const message = ctx.message?.text?.trim() ?? ''
        if (!message || message.startsWith('/')) {
            return
        }

        const intent = parseNaturalIntent(message)
        if (!intent) {
            return
        }

        const chatId = String(ctx.chat.id)
        const session = runner.getSession(chatId)
        if (!session) {
            await ctx.reply('Run /start first.')
            return
        }

        if (intent.type === 'use') {
            runner.upsertSession({
                ...session,
                workerType: workerFromSession(intent.worker),
                updatedAt: nowIso(),
            })
            await ctx.reply(`Worker set to ${intent.worker}.`)
            return
        }

        if (intent.type === 'repo_set') {
            const resolvedPath = path.resolve(intent.repoPath)
            runner.upsertSession({
                ...session,
                repoPath: resolvedPath,
                updatedAt: nowIso(),
            })
            await ctx.reply(`Repository set: ${resolvedPath}`)
            return
        }

        if (intent.type === 'task') {
            runner.upsertSession({
                ...session,
                pendingTask: intent.text,
                updatedAt: nowIso(),
            })
            await ctx.reply('Task recorded. Use /run to execute.')
            return
        }

        if (intent.type === 'run') {
            if (!session.pendingTask) {
                await ctx.reply('No pending task. Tell me the task first.')
                return
            }
            const policy = basePolicy(config.commandAllowlist)
            if (session.mode === 'session') {
                await runner.startSessionTerminal(chatId, session.repoPath)
                const output = await runner.runSessionCommand(
                    chatId,
                    session.workerType,
                    session.pendingTask,
                    policy,
                    session.repoPath,
                )
                runner.upsertSession({
                    ...session,
                    pendingTask: null,
                    updatedAt: nowIso(),
                })
                await ctx.reply(
                    `Session command output:\n${redactSecrets(output).slice(0, 3500)}`,
                )
                return
            }

            try {
                const job = await runner.createJob({
                    repoPath: session.repoPath,
                    promptText: session.pendingTask,
                    workerType: session.workerType,
                    policyProfile: policy,
                    executionMode: config.executionMode,
                })
                await ctx.reply(
                    `Job ${job.id} created on ${job.branchName}. Running...`,
                )
                const completed = await runner.runJob(job.id)
                runner.upsertSession({
                    ...session,
                    pendingTask: null,
                    updatedAt: nowIso(),
                })
                await ctx.reply(
                    [
                        `Job ${completed.id} status: ${completed.status}`,
                        `Worker: ${completed.workerType}`,
                        `Branch: ${completed.branchName}`,
                        `Worktree: ${completed.worktreePath}`,
                        'Use /logs <job_id> and /diff <job_id> for artifacts.',
                    ].join('\n'),
                )
                const logs = runner.getJobLogs(completed.id)
                const workerResponse = formatWorkerResponse(logs)
                await ctx.reply(
                    `Worker response:\n${redactSecrets(workerResponse).slice(0, 3500)}`,
                )
            } catch (error) {
                await ctx.reply(
                    `Run failed: ${redactSecrets((error as Error).message)}`,
                )
            }
            return
        }

        if (intent.type === 'status') {
            const jobs = runner.listJobs(5)
            if (jobs.length === 0) {
                await ctx.reply('No jobs found.')
                return
            }
            await ctx.reply(
                jobs
                    .map(job => `${job.id} | ${job.status} | ${job.workerType}`)
                    .join('\n'),
            )
            return
        }

        if (intent.type === 'logs') {
            const latest = runner.listJobs(1)[0]
            if (!latest) {
                await ctx.reply('No jobs found.')
                return
            }
            const logs = runner.getJobLogs(latest.id)
            await ctx.reply(
                `Logs for ${latest.id}:\n${redactSecrets(logs).slice(0, 3500)}`,
            )
            return
        }

        if (intent.type === 'diff') {
            const latest = runner.listJobs(1)[0]
            if (!latest) {
                await ctx.reply('No jobs found.')
                return
            }
            const diff = runner.getJobDiff(latest.id)
            await ctx.reply(
                `Diff for ${latest.id}:\n${redactSecrets(diff).slice(0, 3500)}`,
            )
        }
    })

    await bot.launch()
    logger.info('QuantumBot started')

    process.on('SIGINT', () => bot.stop('SIGINT'))
    process.on('SIGTERM', () => bot.stop('SIGTERM'))
}
