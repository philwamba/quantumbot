import { z } from 'zod'

const UseWorkerSchema = z.object({
    worker: z.enum(['claude', 'codex']),
})

const RepoSetSchema = z.object({
    repoPath: z.string().min(1),
})

const RepoCloneSchema = z.object({
    url: z.string().url(),
})

const TaskSchema = z.object({
    text: z.string().min(3),
})

const ApproveSchema = z.object({
    jobId: z.string().min(3),
    action: z.string().min(2),
})

export function parseUseCommand(payload: string) {
    return UseWorkerSchema.parse({ worker: payload.trim() })
}

export function parseRepoSetCommand(payload: string) {
    return RepoSetSchema.parse({ repoPath: payload.trim() })
}

export function parseRepoCloneCommand(payload: string) {
    return RepoCloneSchema.parse({ url: payload.trim() })
}

export function parseTaskCommand(payload: string) {
    return TaskSchema.parse({ text: payload.trim() })
}

export function parseApproveCommand(payload: string) {
    const [jobId, action] = payload.trim().split(/\s+/, 2)
    return ApproveSchema.parse({ jobId, action })
}
