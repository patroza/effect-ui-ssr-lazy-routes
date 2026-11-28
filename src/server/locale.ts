import { Effect, Option } from "effect"
import { HttpServerRequest } from "effect/http"
import * as I18n from "../i18n/I18n.ts"

/**
 * Reads an explicit `locale` cookie from the request, returning `undefined`
 * when no `locale` cookie is present.
 */
export const parseRequestCookieLocale = (req: HttpServerRequest.HttpServerRequest): I18n.AppLocale | undefined => {
  const cookieLocale = req.cookies["locale"]
  if (cookieLocale !== undefined && cookieLocale.trim() !== "") {
    return I18n.parseLocale(cookieLocale)
  }
  const cookieHeader = req.headers["cookie"]
  if (cookieHeader === undefined || cookieHeader === "") return undefined
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim()
    if (!trimmed.startsWith("locale=")) continue
    const raw = trimmed.slice("locale=".length).trim()
    if (raw === "") return undefined
    return I18n.parseLocale(raw)
  }
  return undefined
}

const parseQualityValue = (params: ReadonlyArray<string>): number | undefined => {
  for (const param of params) {
    const [key, value] = param.split("=", 2).map((segment) => segment.trim().toLowerCase())
    if (key !== "q") continue
    if (value === undefined || value === "") return undefined
    const parsed = Number(value)
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) return undefined
    return parsed
  }
  return 1
}

/**
 * Parses an RFC 9110 `Accept-Language` header with quality values (`;q=`),
 * returning the highest-priority supported locale (`"en"` or `"de"`).
 */
const parseAcceptLanguage = (raw: string | undefined): I18n.AppLocale | undefined => {
  if (raw === undefined || raw.trim() === "") return undefined
  const candidates: Array<{ readonly locale: I18n.AppLocale; readonly q: number; readonly index: number }> = []
  const ranges = raw.split(",")
  for (let index = 0; index < ranges.length; index++) {
    const entry = ranges[index]?.trim()
    if (entry === undefined || entry === "") continue
    const [tagPart, ...params] = entry.split(";")
    const primary = tagPart?.trim().toLowerCase().split("-")[0]
    if (primary !== "en" && primary !== "de") continue
    const q = parseQualityValue(params)
    if (q === undefined || q <= 0) continue
    candidates.push({ locale: primary, q, index })
  }
  if (candidates.length === 0) return undefined
  candidates.sort((a, b) => (b.q !== a.q ? b.q - a.q : a.index - b.index))
  return candidates[0]?.locale
}

const localeFromRequest = (req: HttpServerRequest.HttpServerRequest): I18n.AppLocale =>
  parseRequestCookieLocale(req) ?? parseAcceptLanguage(req.headers["accept-language"]) ?? "en"

/**
 * Resolves the active locale for an incoming RPC HTTP request:
 * explicit `locale` cookie first (so browser cookie selection always wins over
 * default `Accept-Language`), else RFC 9110 `Accept-Language`, else `"en"`.
 */
export const requestLocale: Effect.Effect<I18n.AppLocale> = Effect.map(
  Effect.serviceOption(HttpServerRequest.HttpServerRequest),
  Option.match({
    onNone: (): I18n.AppLocale => "en",
    onSome: localeFromRequest
  })
)
