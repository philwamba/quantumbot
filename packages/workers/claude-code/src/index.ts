import type {
    WorkerAdapter,
    WorkerResult,
    WorkerRunPlan,
} from '@quantumbot/core'
import { WorkerRunPlanSchema, WorkerResultSchema } from '@quantumbot/core'
import { redactSecrets } from '@quantumbot/security'
import { execa } from 'execa'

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

export class ClaudeCodeWorker implements WorkerAdapter {
    readonly id = 'claude-code' as const

    constructor(private readonly cliPath = 'claude') {}

    async run(plan: WorkerRunPlan): Promise<WorkerResult> {
        const validatedPlan = WorkerRunPlanSchema.parse(plan)
        const args = [
            'code',
            '--print',
            '--dangerously-skip-permissions',
            validatedPlan.prompt,
        ]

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

        let stdoutBuffer = ''
        let stderrBuffer = ''

        const subprocess = execa(sandbox.cmd, sandbox.args, {
            cwd: validatedPlan.workspacePath,
            reject: false,
            timeout: validatedPlan.policy.maxRuntimeSeconds * 1000,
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

        const parsed = WorkerResultSchema.parse({
            status: result.exitCode === 0 ? 'success' : 'failed',
            stdout: redactSecrets(stdoutBuffer || result.stdout || ''),
            stderr: redactSecrets(stderrBuffer || result.stderr || ''),
            commandsExecuted: [`${sandbox.cmd} ${sandbox.args.join(' ')}`],
            testSummary:
                result.exitCode === 0
                    ? 'Worker completed without shell-level errors.'
                    : 'Worker exited non-zero.',
        })

        return parsed
    }
}
