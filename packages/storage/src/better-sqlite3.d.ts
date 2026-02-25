declare module 'better-sqlite3' {
    export interface RunResult {
        changes: number
        lastInsertRowid: number | bigint
    }

    export interface Statement<
        BindParameters extends unknown[] = unknown[],
        Result = unknown,
    > {
        run(...params: BindParameters): RunResult
        get(...params: BindParameters): Result | undefined
        all(...params: BindParameters): Result[]
    }

    export interface DatabaseOptions {
        readonly?: boolean
        fileMustExist?: boolean
        timeout?: number
        verbose?: (message?: unknown, ...additionalArgs: unknown[]) => void
    }

    export default class Database {
        constructor(filename: string, options?: DatabaseOptions)
        pragma(source: string): unknown
        exec(source: string): this
        prepare<Result = unknown>(source: string): Statement<unknown[], Result>
        transaction<TArgs extends unknown[], TResult>(
            fn: (...args: TArgs) => TResult,
        ): (...args: TArgs) => TResult
    }
}
