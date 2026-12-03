import { z } from 'zod'

export const WorkerTypeSchema = z.enum(['claude-code', 'codex'])
export type WorkerType = z.infer<typeof WorkerTypeSchema>

export const JobStatusSchema = z.enum([
    'created',
    'queued',
    'running',
    'success',
    'failed',
    'needs_review',
    'canceled',
])
export type JobStatus = z.infer<typeof JobStatusSchema>

export const RunModeSchema = z.enum(['job', 'session'])
export type RunMode = z.infer<typeof RunModeSchema>

export const ExecutionModeSchema = z.enum(['isolated', 'inplace'])
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>

export const PolicyProfileSchema = z.object({
    commandAllowlist: z.array(z.string()).min(1),
    blockedPathPatterns: z.array(z.string()).default([]),
    networkEnabled: z.boolean().default(false),
    allowDependencyInstalls: z.boolean().default(false),
    maxRuntimeSeconds: z.number().int().positive().default(1800),
    maxRetryOnTestFailure: z.number().int().min(0).max(1).default(1),
})
export type PolicyProfile = z.infer<typeof PolicyProfileSchema>

export const ContextSearchHitSchema = z.object({
    filePath: z.string(),
    line: z.number().int().positive(),
    lineEnd: z.number().int().positive(),
    snippet: z.string(),
    score: z.number(),
})
export type ContextSearchHit = z.infer<typeof ContextSearchHitSchema>

export const ContextPackSchema = z.object({
    keywords: z.array(z.string()),
    hits: z.array(ContextSearchHitSchema),
    likelyEntryPoints: z.array(z.string()),
    markdownSummary: z.string(),
    jsonSummary: z.string(),
})
export type ContextPack = z.infer<typeof ContextPackSchema>

export const WorkerRunPlanSchema = z.object({
    workspacePath: z.string(),
    contextPack: ContextPackSchema,
    policy: PolicyProfileSchema,
    prompt: z.string().min(1),
})
export type WorkerRunPlan = z.infer<typeof WorkerRunPlanSchema>

export const WorkerResultSchema = z.object({
    status: z.enum(['success', 'failed', 'needs_review']),
    stdout: z.string(),
    stderr: z.string(),
    commandsExecuted: z.array(z.string()),
    diffPath: z.string().optional(),
    testSummary: z.string().optional(),
})
export type WorkerResult = z.infer<typeof WorkerResultSchema>

export const JobSchema = z.object({
    id: z.string(),
    repo: z.string(),
    branchName: z.string(),
    worktreePath: z.string(),
    workerType: WorkerTypeSchema,
    promptText: z.string(),
    policyProfile: PolicyProfileSchema,
    artifactPaths: z.array(z.string()),
    status: JobStatusSchema,
    createdAt: z.string(),
    updatedAt: z.string(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
    executionMode: ExecutionModeSchema.optional(),
    originalBranch: z.string().optional(),
})
export type Job = z.infer<typeof JobSchema>

export interface WorkerAdapter {
    readonly id: WorkerType
    run(plan: WorkerRunPlan): Promise<WorkerResult>
}

export interface AuditEvent {
    id?: number
    jobId: string
    timestamp: string
    actor: 'system' | 'telegram_user' | 'worker'
    eventType: string
    details: string
}

export const ApprovalStatusSchema = z.enum(['pending', 'approved', 'rejected'])
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>

export interface ApprovalRecord {
    id?: number
    jobId: string
    action: string
    requestedAt: string
    requestedBy: 'system'
    status: ApprovalStatus
    resolvedAt: string | null
    resolvedBy: 'telegram_user' | null
    resolutionNote: string | null
}

export const OnboardConfigSchema = z.object({
    telegramBotToken: z.string().min(1),
    defaultWorker: WorkerTypeSchema,
    workspaceDirectory: z.string(),
    commandAllowlist: z.array(z.string()).min(1),
    mode: RunModeSchema,
    executionMode: ExecutionModeSchema.default('inplace'),
    installDaemon: z.boolean().default(false),
    claudePath: z.string().nullable(),
    codexPath: z.string().nullable(),
    dbPath: z.string().default('~/.quantumbot/quantumbot.sqlite'),
})
export type OnboardConfig = z.infer<typeof OnboardConfigSchema>
