#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'

import type { OnboardConfig } from '@quantumbot/core'
import { ExecutionModeSchema, OnboardConfigSchema, RunModeSchema } from '@quantumbot/core'
import {
    daemonLogPaths,
    daemonStatus,
    detectDaemonTarget,
    installDaemon,
    stopDaemon,
} from '@quantumbot/installer'
import {
    ensureDir,
    quantumbotConfigPath,
    quantumbotDbPath,
    quantumbotLogsDir,
} from '@quantumbot/utils'
import { execa } from 'execa'

import { loadConfig, saveConfig } from './config.js'
import { startBot } from './index.js'

interface DoctorCheck {
    name: string
    ok: boolean
    details: string
}

interface AuthCheck {
    loggedIn: boolean
    details: string
}

const QUANTUMBOT_VERSION = '1.0.0'
const CLI_ART = String.raw`
⚛️  ____                  __                 ____        __
   / __ \__  ______ _____/ /___  ____ ___   / __ )____  / /_
  / / / / / / / __ \`/ __  / __ \/ __ \`__ \ / __  / __ \/ __/
 / /_/ / /_/ / /_/ / /_/ / /_/ / / / / / // /_/ / /_/ / /_
/_____/\__,_/\__,_/\__,_/\____/_/ /_/ /_(_)_____/\____/\__/
`

async function detectCli(bin: string): Promise<string | null> {
    const lookupCommand = process.platform === 'win32' ? 'where' : 'which'
    const result = await execa(lookupCommand, [bin], { reject: false })
    return result.exitCode === 0 ? result.stdout.trim() : null
}

async function runFirstSuccessful(
    bin: string,
    commandVariants: string[][],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
    for (const args of commandVariants) {
        const result = await execa(bin, args, { reject: false })
        if (result.exitCode === 0) {
            return {
                ok: true,
                stdout: result.stdout,
                stderr: result.stderr,
            }
        }
    }

    return { ok: false, stdout: '', stderr: '' }
}

async function detectCodexAuth(codexPath: string | null): Promise<AuthCheck> {
    if (!codexPath) {
        return {
            loggedIn: false,
            details: 'Codex CLI missing. Install it first.',
        }
    }

    const result = await runFirstSuccessful('codex', [
        ['auth', 'status'],
        ['whoami'],
    ])

    if (result.ok) {
        return {
            loggedIn: true,
            details: (result.stdout || result.stderr || 'logged in').trim(),
        }
    }

    return {
        loggedIn: false,
        details: 'Not logged in. Run: codex auth login',
    }
}

async function detectClaudeAuth(claudePath: string | null): Promise<AuthCheck> {
    if (!claudePath) {
        return {
            loggedIn: false,
            details: 'Claude CLI missing. Install it first.',
        }
    }

    const result = await runFirstSuccessful('claude', [
        ['auth', 'status'],
        ['whoami'],
    ])

    if (result.ok) {
        return {
            loggedIn: true,
            details: (result.stdout || result.stderr || 'logged in').trim(),
        }
    }

    return {
        loggedIn: false,
        details: 'Not logged in. Run: claude setup-token (or claude auth login).',
    }
}

function printOnboardRequirements(): void {
    console.log(`\n⚛️ QuantumBot Onboarding Preflight

Requirements:
  1. Telegram bot token from @BotFather
  2. Claude Code CLI installed and logged in
  3. Codex CLI installed and logged in
  4. git and rg installed
  5. Workspace directory path ready
`)
}

async function prompt(question: string, fallback?: string): Promise<string> {
    const rl = readline.createInterface({ input, output })
    const suffix = fallback ? ` (${fallback})` : ''
    const answer = (await rl.question(`${question}${suffix}: `)).trim()
    rl.close()
    return answer || fallback || ''
}

async function confirm(question: string): Promise<boolean> {
    const answer = (await prompt(`${question} [y/N]`)).toLowerCase()
    return answer === 'y' || answer === 'yes'
}

async function promptWithValidation<T>(
    question: string,
    fallback: string,
    schema: { safeParse: (val: string) => { success: boolean; data?: T } },
): Promise<T> {
    while (true) {
        const input = await prompt(question, fallback)
        const result = schema.safeParse(input)
        if (result.success) {
            return result.data as T
        }
        console.log(`Invalid value "${input}". Please try again.`)
    }
}

function parseArgs(args: string[]): {
    installDaemon: boolean
    overwriteConfig: boolean
    foreground: boolean
} {
    return {
        installDaemon: args.includes('--install-daemon'),
        overwriteConfig: args.includes('--overwrite-config'),
        foreground: args.includes('--foreground'),
    }
}

async function runOnboard(opts: {
    installDaemon: boolean
    overwriteConfig: boolean
}): Promise<void> {
    printOnboardRequirements()

    const configPath = quantumbotConfigPath()
    const hasExistingConfig = fs.existsSync(configPath)

    if (hasExistingConfig && !opts.overwriteConfig) {
        const keepExisting = !(await confirm(
            `Config already exists at ${configPath}. Overwrite it?`,
        ))
        if (keepExisting) {
            console.log('Keeping existing config.')
            return
        }
    }

    const token = await prompt('Telegram bot token')
    const claudePath = await detectCli('claude')
    const codexPath = await detectCli('codex')
    const claudeAuth = await detectClaudeAuth(claudePath)
    const codexAuth = await detectCodexAuth(codexPath)

    console.log(`Claude CLI: ${claudePath ?? 'not detected'}`)
    console.log(`Claude auth: ${claudeAuth.loggedIn ? 'OK' : 'MISSING'} - ${claudeAuth.details}`)
    console.log(`Codex CLI: ${codexPath ?? 'not detected'}`)
    console.log(`Codex auth: ${codexAuth.loggedIn ? 'OK' : 'MISSING'} - ${codexAuth.details}`)

    if (!claudeAuth.loggedIn || !codexAuth.loggedIn) {
        const proceed = await confirm(
            'One or more worker CLIs are not logged in. Continue anyway?',
        )
        if (!proceed) {
            console.log('Onboarding cancelled. Complete CLI login and rerun.')
            return
        }
    }

    const workspaceDirectory = path.resolve(
        await prompt('Workspace directory', process.cwd()),
    )
    const allowlistInput = await prompt(
        'Command allowlist (comma-separated prefixes)',
        'claude code,codex exec,git status,git diff,git log,git add,git commit,pnpm test,pnpm run test',
    )
    const mode = await promptWithValidation(
        'Mode (job/session)',
        'job',
        RunModeSchema,
    )
    const executionMode = await promptWithValidation(
        'Execution mode (inplace/isolated)',
        'inplace',
        ExecutionModeSchema,
    )
    const workerInput = await prompt(
        'Default worker (claude-code/codex)',
        claudePath ? 'claude-code' : 'codex',
    )

    const config: OnboardConfig = OnboardConfigSchema.parse({
        telegramBotToken: token,
        defaultWorker: workerInput === 'codex' ? 'codex' : 'claude-code',
        workspaceDirectory,
        commandAllowlist: allowlistInput
            .split(',')
            .map(s => s.trim())
            .filter(Boolean),
        mode,
        executionMode,
        installDaemon: opts.installDaemon,
        claudePath,
        codexPath,
        dbPath: path.join(os.homedir(), '.quantumbot', 'quantumbot.sqlite'),
    })

    ensureDir(path.dirname(configPath))
    ensureDir(workspaceDirectory)
    ensureDir(quantumbotLogsDir())
    saveConfig(config)

    console.log(`⚛️ Saved config to ${configPath}`)
    console.log(`Claude CLI: ${claudePath ?? 'not detected'}`)
    console.log(`Codex CLI: ${codexPath ?? 'not detected'}`)

    if (opts.installDaemon) {
        await runStart({ foreground: false })
    }
}

async function runStart(opts: { foreground: boolean }): Promise<void> {
    const configPath = quantumbotConfigPath()
    if (!fs.existsSync(configPath)) {
        throw new Error(`Config not found at ${configPath}. Run: quantumbot onboard`)
    }

    const config = loadConfig()
    ensureDir(config.workspaceDirectory)
    ensureDir(path.dirname(quantumbotDbPath()))
    ensureDir(quantumbotLogsDir())

    if (opts.foreground) {
        await startBot()
        return
    }

    const target = detectDaemonTarget()
    if (!target) {
        console.log('Daemon mode is unavailable on this platform; starting foreground mode.')
        await startBot()
        return
    }

    const binPath = process.argv[1] || 'quantumbot'
    const servicePath = await installDaemon(target, binPath)
    console.log(`Daemon active via ${target}: ${servicePath}`)
    console.log(`Status: ${await daemonStatus(target)}`)
}

async function runStop(): Promise<void> {
    const target = detectDaemonTarget()
    if (!target) {
        console.log('No daemon target on this platform.')
        return
    }

    await stopDaemon(target)
    console.log(`Stopped ${target} daemon`)
}

async function runStatus(): Promise<void> {
    const target = detectDaemonTarget()
    if (!target) {
        console.log('Daemon status unavailable on this platform.')
        return
    }

    const status = await daemonStatus(target)
    console.log(`daemon=${status.trim()}`)
}

function readLogTail(filePath: string, maxBytes = 16384): string {
    if (!fs.existsSync(filePath)) {
        return `${filePath}: not found`
    }

    const stat = fs.statSync(filePath)
    const start = Math.max(0, stat.size - maxBytes)
    const fd = fs.openSync(filePath, 'r')
    try {
        const buffer = Buffer.alloc(stat.size - start)
        fs.readSync(fd, buffer, 0, buffer.length, start)
        return buffer.toString('utf8')
    } finally {
        fs.closeSync(fd)
    }
}

async function runLogs(): Promise<void> {
    const logs = daemonLogPaths()
    console.log('--- daemon stdout ---')
    console.log(readLogTail(logs.stdout))
    console.log('--- daemon stderr ---')
    console.log(readLogTail(logs.stderr))
}

async function runDoctor(): Promise<void> {
    const checks: DoctorCheck[] = []
    const configPath = quantumbotConfigPath()

    checks.push({
        name: 'config.file',
        ok: fs.existsSync(configPath),
        details: configPath,
    })

    let config: OnboardConfig | null = null
    try {
        config = loadConfig()
        checks.push({
            name: 'config.valid',
            ok: true,
            details: 'zod validation passed',
        })
    } catch (error) {
        checks.push({
            name: 'config.valid',
            ok: false,
            details: (error as Error).message,
        })
    }

    const git = await detectCli('git')
    const rg = await detectCli('rg')
    const claude = await detectCli('claude')
    const codex = await detectCli('codex')

    checks.push({ name: 'binary.git', ok: Boolean(git), details: git ?? 'missing' })
    checks.push({ name: 'binary.rg', ok: Boolean(rg), details: rg ?? 'missing' })
    checks.push({ name: 'binary.claude', ok: Boolean(claude), details: claude ?? 'missing' })
    checks.push({ name: 'binary.codex', ok: Boolean(codex), details: codex ?? 'missing' })

    const dbDir = path.dirname(quantumbotDbPath())
    ensureDir(dbDir)
    checks.push({
        name: 'path.dbDir',
        ok: fs.existsSync(dbDir),
        details: dbDir,
    })

    const logsDir = quantumbotLogsDir()
    ensureDir(logsDir)
    checks.push({ name: 'path.logsDir', ok: fs.existsSync(logsDir), details: logsDir })

    const daemonTarget = detectDaemonTarget()
    if (daemonTarget) {
        const status = await daemonStatus(daemonTarget)
        checks.push({
            name: 'daemon.status',
            ok: status.trim().length > 0,
            details: `${daemonTarget}:${status.trim()}`,
        })
    } else {
        checks.push({
            name: 'daemon.status',
            ok: true,
            details: 'not-supported-on-platform',
        })
    }

    if (config) {
        ensureDir(config.workspaceDirectory)
        checks.push({
            name: 'path.workspace',
            ok: fs.existsSync(config.workspaceDirectory),
            details: config.workspaceDirectory,
        })
    }

    for (const check of checks) {
        console.log(`${check.ok ? 'PASS' : 'FAIL'} ${check.name} ${check.details}`)
    }

    const failed = checks.some(check => !check.ok)
    if (failed) {
        process.exitCode = 1
    }
}

function printHelp(): void {
    console.log(`${CLI_ART}
⚛️ QuantumBot CLI v${QUANTUMBOT_VERSION}

Commands:
  quantumbot onboard [--install-daemon] [--overwrite-config]
  quantumbot start [--foreground]
  quantumbot stop
  quantumbot status
  quantumbot logs
  quantumbot doctor
  quantumbot help
`)
}

async function main(): Promise<void> {
    const [, , command = 'help', ...args] = process.argv
    const parsed = parseArgs(args)

    if (command === '--version' || command === '-v' || command === 'version') {
        console.log(QUANTUMBOT_VERSION)
        return
    }

    if (command === 'onboard') {
        await runOnboard({
            installDaemon: parsed.installDaemon,
            overwriteConfig: parsed.overwriteConfig,
        })
        return
    }

    if (command === 'start') {
        await runStart({ foreground: parsed.foreground })
        return
    }

    if (command === 'stop') {
        await runStop()
        return
    }

    if (command === 'status') {
        await runStatus()
        return
    }

    if (command === 'logs') {
        await runLogs()
        return
    }

    if (command === 'doctor') {
        await runDoctor()
        return
    }

    printHelp()
}

void main()
