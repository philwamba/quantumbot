import fs from 'node:fs'
import path from 'node:path'

import type { OnboardConfig } from '@quantumbot/core'
import { OnboardConfigSchema } from '@quantumbot/core'
import { ensureDir, quantumbotConfigPath } from '@quantumbot/utils'

export function loadConfig(configPath = quantumbotConfigPath()): OnboardConfig {
    if (!fs.existsSync(configPath)) {
        throw new Error(
            `Config missing at ${configPath}. Run: quantumbot onboard`,
        )
    }

    const raw = fs.readFileSync(configPath, 'utf8')
    return OnboardConfigSchema.parse(JSON.parse(raw))
}

export function saveConfig(
    config: OnboardConfig,
    configPath = quantumbotConfigPath(),
): void {
    ensureDir(path.dirname(configPath))
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8')
}
