import type { Command } from "@effect/ui"

const ZERO_TRACE_ID = "00000000000000000000000000000000"
const ZERO_SPAN_ID = "0000000000000000"

/**
 * Returns `true` when `span` carries real OTel trace & span identifiers,
 * rejecting `null`, `undefined`, empty strings, and `@effect/ui`'s all-zero
 * `noSpan` placeholder emitted outside an active tracer.
 */
export const isValidSpan = (span: Command.SpanContext | null | undefined): span is Command.SpanContext =>
  span !== null &&
  span !== undefined &&
  span.traceId.length > 0 &&
  span.spanId.length > 0 &&
  span.traceId !== ZERO_TRACE_ID &&
  span.spanId !== ZERO_SPAN_ID

/**
 * Normalizes a `Command.SpanContext` to `null` when absent or `@effect/ui`'s
 * all-zero `noSpan`, preventing `Ref 00000000` badges or false trace matches.
 */
export const normalizeSpan = (span: Command.SpanContext | null | undefined): Command.SpanContext | null =>
  isValidSpan(span) ? span : null

/** Returns a short reference token suitable for UI error banners. */
export const shortTraceRef = (span: Command.SpanContext | null | undefined): string | undefined =>
  isValidSpan(span) ? span.traceId.slice(0, 8) : undefined

/** Returns `true` when two valid span contexts belong to the same OTel trace. */
export const sharesTrace = (
  a: Command.SpanContext | null | undefined,
  b: Command.SpanContext | null | undefined
): boolean => isValidSpan(a) && isValidSpan(b) && a.traceId === b.traceId
