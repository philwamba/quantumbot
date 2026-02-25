import path from 'node:path'

import type { PolicyProfile } from '@quantumbot/core'

export interface PolicyCheckResult {
    allowed: boolean
    reason?: string
    needsApproval: boolean
}

export function isCommandAllowed(
    command: string,
    policy: PolicyProfile,
): PolicyCheckResult {
    const normalized = command.trim()
    const allowed = policy.commandAllowlist.some(prefix =>
        normalized.startsWith(prefix),
    )

    if (!allowed) {
        return {
            allowed: false,
            reason: `Command not in allowlist: ${command}`,
            needsApproval: true,
        }
    }

    const installRegex =
        /\b(npm|pnpm|yarn|pip|brew|apt|apk)\b.*\b(install|add)\b/i
    if (installRegex.test(normalized) && !policy.allowDependencyInstalls) {
        return {
            allowed: false,
            reason: `Dependency install blocked by policy: ${command}`,
            needsApproval: true,
        }
    }

    return { allowed: true, needsApproval: false }
}

export function isPathAllowed(
    targetPath: string,
    policy: PolicyProfile,
): PolicyCheckResult {
    const normalized = path.normalize(targetPath)
    const forbiddenDefaults = [
        /\.env/i,
        /id_rsa/i,
        /id_ed25519/i,
        /credentials/i,
        /\.ssh/i,
    ]
    const forbidden = [
        ...forbiddenDefaults,
        ...policy.blockedPathPatterns.map(p => new RegExp(p, 'i')),
    ]

    const hit = forbidden.find(regex => regex.test(normalized))
    if (hit) {
        return {
            allowed: false,
            reason: `Forbidden path access: ${targetPath}`,
            needsApproval: true,
        }
    }

    return { allowed: true, needsApproval: false }
}

export function policySummary(policy: PolicyProfile): string {
    return [
        `allowlist=${policy.commandAllowlist.join(',')}`,
        `network=${policy.networkEnabled ? 'enabled' : 'disabled'}`,
        `dependencyInstalls=${policy.allowDependencyInstalls ? 'allowed' : 'blocked'}`,
        `timeout=${policy.maxRuntimeSeconds}s`,
        `testRetry=${policy.maxRetryOnTestFailure}`,
    ].join(' | ')
}
