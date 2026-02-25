const SECRET_PATTERNS: RegExp[] = [
    /(ghp_[A-Za-z0-9]{20,})/g,
    /(sk-[A-Za-z0-9]{20,})/g,
    /(xox[baprs]-[A-Za-z0-9-]{10,})/g,
    /(AIza[0-9A-Za-z\\-_]{20,})/g,
    /([A-Za-z0-9_\\-]{20,}\\.[A-Za-z0-9_\\-]{20,}\\.[A-Za-z0-9_\\-]{20,})/g,
    /(-----BEGIN [A-Z ]+ PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]+ PRIVATE KEY-----)/g,
]

export function redactSecrets(input: string): string {
    return SECRET_PATTERNS.reduce(
        (output, pattern) => output.replace(pattern, '[REDACTED]'),
        input,
    )
}
