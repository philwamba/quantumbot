import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ensureDir } from '@quantumbot/utils'
import { execa } from 'execa'

export type DaemonTarget = 'systemd-user' | 'launchd' | 'windows-task'

export function renderSystemdService(binPath: string): string {
    const logs = daemonLogPaths()
    return `[Unit]\nDescription=QuantumBot Telegram Relay\nAfter=network.target\n\n[Service]\nType=simple\nExecStart=${binPath} start --foreground\nRestart=on-failure\nRestartSec=5\nEnvironment=NODE_ENV=production\nStandardOutput=append:${logs.stdout}\nStandardError=append:${logs.stderr}\n\n[Install]\nWantedBy=default.target\n`
}

export function renderLaunchdPlist(binPath: string): string {
    return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>com.quantumbot.agent</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>${binPath}</string>\n    <string>start</string>\n    <string>--foreground</string>\n  </array>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n  <key>StandardOutPath</key>\n  <string>${path.join(os.homedir(), '.quantumbot/logs/daemon.out.log')}</string>\n  <key>StandardErrorPath</key>\n  <string>${path.join(os.homedir(), '.quantumbot/logs/daemon.err.log')}</string>\n</dict>\n</plist>\n`
}

export function detectDaemonTarget(): DaemonTarget | null {
    if (process.platform === 'linux') return 'systemd-user'
    if (process.platform === 'darwin') return 'launchd'
    if (process.platform === 'win32') return 'windows-task'
    return null
}

export function daemonLogPaths(): { stdout: string; stderr: string } {
    const logsDir = path.join(os.homedir(), '.quantumbot', 'logs')
    return {
        stdout: path.join(logsDir, 'daemon.out.log'),
        stderr: path.join(logsDir, 'daemon.err.log'),
    }
}

export async function installDaemon(
    target: DaemonTarget,
    binPath: string,
): Promise<string> {
    const logs = daemonLogPaths()
    ensureDir(path.dirname(logs.stdout))

    if (target === 'systemd-user') {
        const serviceDir = path.join(os.homedir(), '.config/systemd/user')
        ensureDir(serviceDir)
        const filePath = path.join(serviceDir, 'quantumbot.service')
        fs.writeFileSync(filePath, renderSystemdService(binPath), 'utf8')
        await execa('systemctl', ['--user', 'daemon-reload'])
        await execa('systemctl', [
            '--user',
            'enable',
            '--now',
            'quantumbot.service',
        ])
        return filePath
    }

    if (target === 'windows-task') {
        const taskName = 'QuantumBot'
        const command = `${binPath} start --foreground`
        await execa(
            'schtasks',
            [
                '/Create',
                '/TN',
                taskName,
                '/TR',
                command,
                '/SC',
                'ONLOGON',
                '/F',
            ],
            { reject: false },
        )
        await execa('schtasks', ['/Run', '/TN', taskName], { reject: false })
        return taskName
    }

    const launchAgentsDir = path.join(os.homedir(), 'Library/LaunchAgents')
    ensureDir(launchAgentsDir)
    const filePath = path.join(launchAgentsDir, 'com.quantumbot.agent.plist')
    fs.writeFileSync(filePath, renderLaunchdPlist(binPath), 'utf8')
    await execa('launchctl', ['unload', filePath], { reject: false })
    await execa('launchctl', ['load', filePath])
    return filePath
}

export async function stopDaemon(target: DaemonTarget): Promise<void> {
    if (target === 'systemd-user') {
        await execa(
            'systemctl',
            ['--user', 'disable', '--now', 'quantumbot.service'],
            {
                reject: false,
            },
        )
        return
    }

    if (target === 'windows-task') {
        const taskName = 'QuantumBot'
        await execa('schtasks', ['/End', '/TN', taskName], { reject: false })
        await execa('schtasks', ['/Delete', '/TN', taskName, '/F'], {
            reject: false,
        })
        return
    }

    const filePath = path.join(
        os.homedir(),
        'Library/LaunchAgents',
        'com.quantumbot.agent.plist',
    )
    await execa('launchctl', ['unload', filePath], { reject: false })
}

export async function daemonStatus(target: DaemonTarget): Promise<string> {
    if (target === 'systemd-user') {
        const result = await execa(
            'systemctl',
            ['--user', 'is-active', 'quantumbot.service'],
            {
                reject: false,
            },
        )
        return result.stdout || result.stderr || `exit=${result.exitCode}`
    }

    if (target === 'windows-task') {
        const result = await execa('schtasks', ['/Query', '/TN', 'QuantumBot'], {
            reject: false,
        })
        return result.exitCode === 0 ? 'active' : 'inactive'
    }

    const result = await execa('launchctl', ['list', 'com.quantumbot.agent'], {
        reject: false,
    })
    return result.exitCode === 0 ? 'active' : 'inactive'
}
