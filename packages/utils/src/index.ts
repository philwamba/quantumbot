import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import dotenv from 'dotenv'
import pino from 'pino'
import { z } from 'zod'

dotenv.config()

const EnvSchema = z.object({
    TELEGRAM_BOT_TOKEN: z.string().optional(),
    QUANTUMBOT_HOME: z.string().optional(),
    QUANTUMBOT_DB_PATH: z.string().optional(),
})

export const env = EnvSchema.parse(process.env)

export const logger = pino({
    level: process.env.LOG_LEVEL ?? 'info',
    name: 'quantumbot',
})

export function expandHome(inputPath: string): string {
    if (!inputPath.startsWith('~')) {
        return inputPath
    }
    return path.join(os.homedir(), inputPath.slice(1))
}

export function ensureDir(dir: string): void {
    fs.mkdirSync(dir, { recursive: true })
}

export function quantumbotHome(): string {
    return expandHome(env.QUANTUMBOT_HOME ?? '~/.quantumbot')
}

export function quantumbotConfigPath(): string {
    return path.join(quantumbotHome(), 'config.json')
}

export function quantumbotDbPath(): string {
    return expandHome(
        env.QUANTUMBOT_DB_PATH ??
            path.join(quantumbotHome(), 'quantumbot.sqlite'),
    )
}

export function quantumbotLogsDir(): string {
    return path.join(quantumbotHome(), 'logs')
}

export function nowIso(): string {
    return new Date().toISOString()
}

export function sanitizeBranchName(input: string): string {
    return input
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 64)
}

export function splitKeywords(taskText: string): string[] {
    return taskText
        .split(/\s+/)
        .map(word => word.trim().toLowerCase())
        .filter(word => word.length >= 3)
        .slice(0, 15)
}
