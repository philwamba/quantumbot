import fs from 'node:fs'
import path from 'node:path'

import type { ContextPack, ContextSearchHit } from '@quantumbot/core'
import { execa } from 'execa'

function scoreHit(filePath: string, snippet: string, keyword: string): number {
    let score = 0
    if (/test|spec/i.test(filePath)) score += 1
    if (/src|app|api|route|controller/i.test(filePath)) score += 2
    if (snippet.toLowerCase().includes(keyword.toLowerCase())) score += 2
    return score
}

function inferEntryPoints(hits: ContextSearchHit[]): string[] {
    const entryRegex =
        /(index\.|main\.|app\.|server\.|route|controller|handler|test|spec)/i
    const ranked = [...hits]
        .filter(hit => entryRegex.test(hit.filePath))
        .sort((a, b) => b.score - a.score)
        .map(hit => hit.filePath)
    return [...new Set(ranked)].slice(0, 8)
}

export async function buildContextPack(
    workspacePath: string,
    keywords: string[],
): Promise<ContextPack> {
    const hits: ContextSearchHit[] = []

    for (const keyword of keywords) {
        const result = await execa(
            'rg',
            [
                '--line-number',
                '--color',
                'never',
                '--max-count',
                '25',
                keyword,
                '.',
            ],
            {
                cwd: workspacePath,
                reject: false,
            },
        )

        if (!result.stdout) {
            continue
        }

        for (const line of result.stdout.split('\n')) {
            const [rawPath, rawLine, ...rest] = line.split(':')
            if (!rawPath || !rawLine || rest.length === 0) continue
            const filePath = path.join(workspacePath, rawPath)
            if (!fs.existsSync(filePath)) continue

            const snippet = rest.join(':').trim()
            const score = scoreHit(rawPath, snippet, keyword)
            hits.push({
                filePath: rawPath,
                line: Number(rawLine),
                lineEnd: Number(rawLine),
                snippet,
                score,
            })
        }
    }

    const rankedHits = hits.sort((a, b) => b.score - a.score).slice(0, 40)
    const likelyEntryPoints = inferEntryPoints(rankedHits)

    const markdownSummary = rankedHits
        .slice(0, 20)
        .map(
            hit =>
                `- ${hit.filePath}:${hit.line}-${hit.lineEnd} (score ${hit.score})\\n  - ${hit.snippet}`,
        )
        .join('\n')

    const jsonSummary = JSON.stringify(
        {
            keywords,
            hits: rankedHits,
            likelyEntryPoints,
        },
        null,
        2,
    )

    return {
        keywords,
        hits: rankedHits,
        likelyEntryPoints,
        markdownSummary,
        jsonSummary,
    }
}
