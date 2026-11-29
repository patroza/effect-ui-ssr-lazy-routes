declare module "@tsrx/core" {
  export interface TsrxAnalysisError {
    readonly message?: string
  }

  export interface TsrxAnalysisResult {
    readonly ast: unknown
    readonly errors: ReadonlyArray<TsrxAnalysisError | string>
  }

  export function parseModule(source: string, filename: string): unknown

  export function analyzeTsrx(
    ast: unknown,
    filename: string,
    options?: { readonly collect?: boolean }
  ): TsrxAnalysisResult

  export function isLayoutWhitespace(text: string): boolean
}
