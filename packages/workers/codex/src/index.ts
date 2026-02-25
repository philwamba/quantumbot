import type {
    WorkerAdapter,
    WorkerResult,
    WorkerRunPlan,
} from '@quantumbot/core'
import { WorkerRunPlanSchema, WorkerResultSchema } from '@quantumbot/core'
import { redactSecrets } from '@quantumbot/security'
import { execa } from 'execa'

const STREAM_DISCONNECT_PATTERN = /stream disconnected before completion|error sending request for url/i
const MAX_WORKER_RETRIES = 3
const RETRY_DELAY_MS = 2000

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms))
}

async function binaryExists(bin: string): Promise<boolean> {
    const lookupCommand = process.platform === 'win32' ? 'where' : 'which'
    const result = await execa(lookupCommand, [bin], { reject: false })
    return result.exitCode === 0
}

async function resolveSandbox(
    workspacePath: string,
    cliPath: string,
    args: string[],
    networkEnabled: boolean,
): Promise<{ cmd: string; args: string[] } | null> {
    if (networkEnabled) {
        return { cmd: cliPath, args }
    }

    if (process.platform === 'linux') {
        if (await binaryExists('firejail')) {
            return {
                cmd: 'firejail',
                args: ['--quiet', '--net=none', '--whitelist=' + workspacePath, cliPath, ...args],
            }
        }
        return null
    }

    if (process.platform === 'darwin') {
        if (await binaryExists('sandbox-exec')) {
            return {
                cmd: 'sandbox-exec',
                args: ['-p', '(version 1) (allow default) (deny network*)', cliPath, ...args],
            }
        }
        return null
    }

    if (process.platform === 'win32') {
        return null
    }

    return null
}

export class CodexWorker implements WorkerAdapter {
    readonly id = 'codex' as const

    constructor(private readonly cliPath = 'codex') {}

    async run(plan: WorkerRunPlan): Promise<WorkerResult> {
        const validatedPlan = WorkerRunPlanSchema.parse(plan)
        const args = ['exec', '--json', validatedPlan.prompt]

        const sandbox = await resolveSandbox(
            validatedPlan.workspacePath,
            this.cliPath,
            args,
            validatedPlan.policy.networkEnabled,
        )

        if (!sandbox) {
            return WorkerResultSchema.parse({
                status: 'needs_review',
                stdout: '',
                stderr: redactSecrets(
                    'Network-disabled policy requires a sandbox tool (firejail on Linux, sandbox-exec on macOS).',
                ),
                commandsExecuted: [],
                testSummary: 'Execution paused for manual approval.',
            })
        }

        let lastResult: WorkerResult | null = null

        for (let attempt = 1; attempt <= MAX_WORKER_RETRIES; attempt++) {
            const { stdout, stderr, exitCode } = await this.executeCodex(
                sandbox,
                validatedPlan.workspacePath,
                validatedPlan.policy.maxRuntimeSeconds,
            )

            const isStreamDisconnect =
                STREAM_DISCONNECT_PATTERN.test(stdout) ||
                STREAM_DISCONNECT_PATTERN.test(stderr)

            lastResult = WorkerResultSchema.parse({
                status: exitCode === 0 ? 'success' : 'failed',
                stdout: redactSecrets(stdout),
                stderr: redactSecrets(stderr),
                commandsExecuted: [`${sandbox.cmd} ${sandbox.args.join(' ')}`],
                testSummary:
                    exitCode === 0
                        ? 'Worker completed without shell-level errors.'
                        : isStreamDisconnect && attempt < MAX_WORKER_RETRIES
                          ? `Stream disconnected, retrying (${attempt}/${MAX_WORKER_RETRIES})...`
                          : 'Worker exited non-zero.',
            })

            if (exitCode === 0 || !isStreamDisconnect) {
                return lastResult
            }

            if (attempt < MAX_WORKER_RETRIES) {
                await sleep(RETRY_DELAY_MS * attempt)
            }
        }

        return lastResult!
    }

    private async executeCodex(
        sandbox: { cmd: string; args: string[] },
        workspacePath: string,
        maxRuntimeSeconds: number,
    ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
        let stdoutBuffer = ''
        let stderrBuffer = ''

        const subprocess = execa(sandbox.cmd, sandbox.args, {
            cwd: workspacePath,
            reject: false,
            timeout: maxRuntimeSeconds * 1000,
            env: {
                NO_COLOR: '1',
            },
        })

        subprocess.stdout?.on('data', (chunk: string | Buffer) => {
            stdoutBuffer += chunk.toString()
        })
        subprocess.stderr?.on('data', (chunk: string | Buffer) => {
            stderrBuffer += chunk.toString()
        })

        const result = await subprocess

        return {
            stdout: stdoutBuffer || result.stdout || '',
            stderr: stderrBuffer || result.stderr || '',
            exitCode: result.exitCode ?? 1,
        }
    }
}
