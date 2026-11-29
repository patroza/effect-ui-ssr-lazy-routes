// Boots the BUILT server (dist/server/serve.js) on a free port, requests a few
// URLs, checks the SSR HTML, <link rel="modulepreload"> tags, redirects, HTTP
// methods, security headers, bad/attack URLs, and live POST /rpc endpoints,
// then shuts the server down. Run after `pnpm build`.
import { spawn } from "node:child_process"
import { request, type IncomingHttpHeaders } from "node:http"
import { fileURLToPath } from "node:url"
import { Effect, Exit, Layer, Option } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { type Rpc, RpcClient, type RpcClientError, type RpcGroup, RpcSerialization } from "effect/rpc"
import * as AnalyticsRpcs from "../src/analytics/domain/AnalyticsRpcs.ts"
import * as OrderRpcs from "../src/order/domain/OrderRpcs.ts"
import * as ProductRpcs from "../src/product/domain/ProductRpcs.ts"
import * as SearchRpcs from "../src/search/domain/SearchRpcs.ts"
import * as StatusRpcs from "../src/status/domain/StatusRpcs.ts"
import * as WarehouseRpcs from "../src/warehouse/domain/WarehouseRpcs.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
const server = spawn("node", ["dist/server/serve.js"], {
  cwd: root,
  env: { ...process.env, PORT: "0" },
  stdio: ["ignore", "pipe", "inherit"]
})

const startupTimeoutMs = 15_000
const base = await new Promise<string>((resolve, reject) => {
  const timer = setTimeout(
    () => reject(new Error(`server did not start listening within ${startupTimeoutMs / 1000}s`)),
    startupTimeoutMs
  )
  server.once("error", reject)
  server.stdout.on("data", (chunk) => {
    const match = /listening on (http:\/\/localhost:\d+)/.exec(String(chunk))
    const url = match?.[1]
    if (url !== undefined) {
      clearTimeout(timer)
      resolve(url)
    }
  })
  server.once("exit", (code) => {
    clearTimeout(timer)
    reject(new Error(`server exited early (${code})`))
  })
}).catch((error: unknown) => {
  server.kill("SIGKILL")
  throw error
})

interface RawReply {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: string
}

/** Sends a raw HTTP request whose path goes on the wire exactly as written. */
const rawReply = (origin: string, path: string, method = "GET"): Promise<RawReply> =>
  new Promise((resolve, reject) => {
    const { hostname, port } = new URL(origin)
    const req = request({ hostname, port, path, method }, (res) => {
      const chunks: Array<Buffer> = []
      res.on("data", (chunk: Buffer) => chunks.push(chunk))
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") })
      )
    })
    req.on("error", reject)
    req.end()
  })

const checks = [
  { path: "/", status: 200, marker: "SENTINEL:home-page", preload: /HomePage-/ },
  { path: "/products?q=mug", status: 200, marker: "SENTINEL:products-page", preload: /ProductsPage-/ },
  { path: "/products/42", status: 200, marker: "SENTINEL:product-detail-page", preload: /ProductDetailPage-/ },
  { path: "/analytics", status: 200, marker: "SENTINEL:analytics-page", preload: /AnalyticsPage-/ },
  { path: "/status", status: 200, marker: "SENTINEL:status-page", preload: /StatusPage-/ },
  { path: "/status?mode=fail-ssr", status: 503, marker: "SENTINEL:status-page", preload: /StatusPage-/ },
  { path: "/status?mode=fail-ssr-recover", status: 503, marker: "SENTINEL:status-page", preload: /StatusPage-/ },
  { path: "/status?mode=fail-refresh", status: 200, marker: "SENTINEL:status-page", preload: /StatusPage-/ },
  { path: "/order", status: 200, marker: "SENTINEL:order-form-page", preload: /OrderFormPage-/ },
  { path: "/warehouse", status: 200, marker: "SENTINEL:warehouse-page", preload: /WarehousePage-/ },
  { path: "/nope", status: 404, marker: "SENTINEL:not-found-page", preload: /NotFoundPage-/ }
]
const otherPages = /(Home|Products|ProductDetail|Analytics|Status|OrderForm|Warehouse|NotFound)Page-/

let failed = false
const report = (ok: boolean, label: string, detail: string): void => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  ${detail}`)
  failed ||= !ok
}

const runRpc = <Rpcs extends Rpc.Any, A, E>(
  group: RpcGroup.RpcGroup<Rpcs>,
  path: string,
  fn: (client: RpcClient.RpcClient<Rpcs, RpcClientError.RpcClientError>) => Effect.Effect<A, E>,
  headers?: Readonly<Record<string, string>>
) =>
  Effect.gen(function* () {
    const client = yield* RpcClient.make(group)
    return yield* fn(client)
  }).pipe(
    Effect.scoped,
    Effect.provide(
      RpcClient.layerProtocolHttp({ url: `${base}${path}` }).pipe(
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(
          headers === undefined
            ? FetchHttpClient.layer
            : Layer.effect(
                HttpClient.HttpClient,
                Effect.map(HttpClient.HttpClient, HttpClient.mapRequest(HttpClientRequest.setHeaders(headers)))
              ).pipe(Layer.provide(FetchHttpClient.layer))
        )
      )
    ),
    Effect.runPromise
  )

try {
  for (const check of checks) {
    const response = await fetch(base + check.path)
    const html = await response.text()
    const preloads = [...html.matchAll(/<link rel="modulepreload"[^>]*href="([^"]+)"/g)].map((m) => m[1] ?? "")
    const own = preloads.filter((href) => otherPages.test(href))
    const problems: Array<string> = []
    if (response.status !== check.status) problems.push(`status ${response.status}`)
    const csp = response.headers.get("content-security-policy") ?? ""
    if (!csp.includes("default-src 'self'") || !csp.includes("frame-ancestors 'none'"))
      problems.push(`missing/weak CSP: ${csp || "(none)"}`)
    if (!html.includes(`data-page-chunk="${check.marker}"`)) problems.push("page not server-rendered")
    if (!html.includes('id="state"')) problems.push("no serialized state")
    if (!own.some((href) => check.preload.test(href)) || own.length !== 1)
      problems.push(`page preloads: ${own.join(", ")}`)
    // Tailwind's stylesheet is global; the Analytics page's own stylesheet loads on /analytics only.
    const headEnd = html.indexOf("</head>")
    const sheets = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1] ?? "")
    if (!sheets.some((href) => /\/main-.*\.css$/.test(href))) problems.push("no global stylesheet")
    const pageSheet = sheets.some((href) => /AnalyticsPage-.*\.css$/.test(href))
    if (pageSheet !== (check.path === "/analytics"))
      problems.push(`Analytics stylesheet ${pageSheet ? "present" : "missing"}`)
    for (const href of sheets) {
      const tagPos = html.indexOf(href)
      if (tagPos === -1 || headEnd === -1 || tagPos >= headEnd) {
        problems.push(`${href} not in <head> before </head>`)
      }
      const sheetRes = await fetch(base + href)
      const cssBody = await sheetRes.text()
      if (sheetRes.status !== 200) problems.push(`${href} -> ${sheetRes.status}`)
      else if (!(sheetRes.headers.get("content-type") ?? "").startsWith("text/css"))
        problems.push(`${href} content-type ${sheetRes.headers.get("content-type")}`)
      else if (!(sheetRes.headers.get("cache-control") ?? "").includes("immutable"))
        problems.push(`${href} not immutable`)
      else if (/\/main-.*\.css$/.test(href) && !cssBody.includes("bg-neutral-900"))
        problems.push(`${href} missing Tailwind utilities`)
      else if (/AnalyticsPage-.*\.css$/.test(href) && !cssBody.includes("analytics-chart"))
        problems.push(`${href} missing .analytics-chart`)
    }
    // Every modulepreload must actually load: a JS module, cacheable forever.
    for (const href of preloads) {
      const asset = await fetch(base + href)
      await asset.arrayBuffer()
      if (asset.status !== 200) problems.push(`${href} -> ${asset.status}`)
      else if (!(asset.headers.get("content-type") ?? "").startsWith("text/javascript"))
        problems.push(`${href} content-type ${asset.headers.get("content-type")}`)
      else if (!(asset.headers.get("cache-control") ?? "").includes("immutable")) problems.push(`${href} not immutable`)
    }
    report(
      problems.length === 0,
      check.path,
      `${response.status}  preloads: ${preloads.map((h) => h.split("/").pop() ?? h).join(", ")}  css: ${sheets.map((h) => h.split("/").pop() ?? h).join(", ")}${problems.length ? "  ✗ " + problems.join("; ") : ""}`
    )
  }

  // Canonical redirects (301/302).
  for (const redirect of [
    { path: "/products/", status: 301, location: "/products" },
    { path: "/products?q=a&q=b", status: 302, location: "/products" }
  ]) {
    const reply = await rawReply(base, redirect.path)
    const ok = reply.status === redirect.status && reply.headers.location === redirect.location
    report(ok, redirect.path, `${reply.status} -> ${reply.headers.location ?? "(none)"}`)
  }

  // HTTP methods: 405 on POST, HEAD carries GET's real content-length and no body.
  const post = await rawReply(base, "/", "POST")
  report(post.status === 405 && post.headers.allow === "GET, HEAD", "POST /", `${post.status}`)
  const getProducts = await rawReply(base, "/products", "GET")
  const headProducts = await rawReply(base, "/products", "HEAD")
  const headOk =
    headProducts.status === 200 &&
    headProducts.body === "" &&
    headProducts.headers["content-length"] === String(Buffer.byteLength(getProducts.body))
  report(headOk, "HEAD /products", `${headProducts.status} content-length=${headProducts.headers["content-length"]}`)

  // Nothing outside the client's public files is served, and bad/open-redirect URLs never redirect off-site or crash.
  for (const attack of [
    { path: "/.vite/manifest.json", statuses: [404] },
    { path: "/.VITE/manifest.json", statuses: [404] },
    { path: "/%E0%A4%A", statuses: [400] },
    { path: "/products/%E0%A4%A", statuses: [400] },
    { path: "/../package.json", statuses: [400, 404] },
    { path: "//evil.com/", statuses: [400, 404] },
    { path: "/%2F%2Fevil.com/", statuses: [400, 404] },
    { path: "/.//evil.com/", statuses: [400, 404] },
    { path: "/a/..//evil.com/", statuses: [400, 404] }
  ]) {
    const reply = await rawReply(base, attack.path)
    const ok =
      attack.statuses.includes(reply.status) && reply.headers.location === undefined && !reply.body.includes('"file"')
    report(ok, attack.path, `${reply.status}${reply.headers.location ? ` location=${reply.headers.location}` : ""}`)
  }

  // Live Effect RPC over HTTP (`POST /rpc/{search,product,analytics}`).
  const searched = await runRpc(SearchRpcs.SearchRpcs, "/rpc/search", (client) => client.searchProducts({ q: "mug" }))
  report(
    searched.length === 1 && searched[0]?.name === "Enamel camp mug",
    "POST /rpc/search searchProducts",
    `${searched.length} match (${searched[0]?.name ?? "none"})`
  )

  const productBefore = await runRpc(ProductRpcs.ProductRpcs, "/rpc/product", (client) =>
    client.getProduct({ id: "42" })
  )
  report(
    Option.isSome(productBefore) && productBefore.value.name === "Field notebook" && !productBefore.value.bookmarked,
    "POST /rpc/product getProduct",
    Option.isSome(productBefore) ? `${productBefore.value.name} bookmarked=${productBefore.value.bookmarked}` : "none"
  )

  await runRpc(ProductRpcs.ProductRpcs, "/rpc/product", (client) => client.bookmarkProduct({ id: "42" }))
  const productAfter = await runRpc(ProductRpcs.ProductRpcs, "/rpc/product", (client) =>
    client.getProduct({ id: "42" })
  )
  report(
    Option.isSome(productAfter) && productAfter.value.bookmarked,
    "POST /rpc/product bookmarkProduct",
    Option.isSome(productAfter) ? `bookmarked=${productAfter.value.bookmarked}` : "none"
  )

  const missingBookmark = await runRpc(ProductRpcs.ProductRpcs, "/rpc/product", (client) =>
    Effect.exit(client.bookmarkProduct({ id: "999" }))
  )
  report(
    Exit.isFailure(missingBookmark) && String(missingBookmark.cause).includes('Product "999" not found'),
    "POST /rpc/product bookmarkProduct (ApiError)",
    Exit.isFailure(missingBookmark) ? "ApiError" : "unexpected success"
  )

  const orders = await runRpc(AnalyticsRpcs.AnalyticsRpcs, "/rpc/analytics", (client) =>
    client.getAnalytics({ metric: "orders" })
  )
  const ordersTotal = orders.reduce((sum, point) => sum + point.value, 0)
  report(
    orders.length === 12 && ordersTotal === 5664,
    "POST /rpc/analytics getAnalytics",
    `12 months total=${ordersTotal}`
  )

  const statusOk = await runRpc(StatusRpcs.StatusRpcs, "/rpc/status", (client) => client.getStatus({ mode: "ok" }))
  report(
    statusOk.mode === "ok" && statusOk.revision > 0 && statusOk.services.length > 0,
    "POST /rpc/status getStatus",
    `revision=${statusOk.revision} services=${statusOk.services.length}`
  )

  const statusRecoverEn = await runRpc(StatusRpcs.StatusRpcs, "/rpc/status", (client) =>
    client.getStatus({ mode: "fail-ssr-recover" })
  )
  report(
    statusRecoverEn.mode === "fail-ssr-recover" &&
      statusRecoverEn.revision > 0 &&
      statusRecoverEn.note === "Recovered in browser after SSR failure",
    "POST /rpc/status getStatus (fail-ssr-recover en)",
    `revision=${statusRecoverEn.revision} note="${statusRecoverEn.note}"`
  )

  const statusRecoverDe = await runRpc(
    StatusRpcs.StatusRpcs,
    "/rpc/status",
    (client) => client.getStatus({ mode: "fail-ssr-recover" }),
    { "accept-language": "de-DE", "x-app-locale": "de" }
  )
  report(
    statusRecoverDe.mode === "fail-ssr-recover" &&
      statusRecoverDe.revision > statusRecoverEn.revision &&
      statusRecoverDe.note === "Nach SSR-Fehler im Browser wiederhergestellt",
    "POST /rpc/status getStatus (fail-ssr-recover de)",
    `revision=${statusRecoverDe.revision} note="${statusRecoverDe.note}"`
  )

  // Reloading /status?mode=fail-ssr-recover after CSR recovery must STILL return HTTP 503.
  const reloadFailSsrRecover = await fetch(`${base}/status?mode=fail-ssr-recover`)
  const reloadFailSsrRecoverHtml = await reloadFailSsrRecover.text()
  report(
    reloadFailSsrRecover.status === 503 &&
      reloadFailSsrRecoverHtml.includes("Status backend unavailable during SSR; retry in browser to recover"),
    "GET /status?mode=fail-ssr-recover (reload after CSR recovery)",
    `status=${reloadFailSsrRecover.status}`
  )

  const takenOrderCode = await runRpc(OrderRpcs.OrderRpcs, "/rpc/order", (client) =>
    client.checkOrderCode({ code: "taken-code" })
  )
  report(
    !takenOrderCode.available && takenOrderCode.suggestion === "taken-code-2",
    "POST /rpc/order checkOrderCode (taken)",
    `available=${takenOrderCode.available} suggestion=${takenOrderCode.suggestion ?? "none"}`
  )

  const freeOrderCode = await runRpc(OrderRpcs.OrderRpcs, "/rpc/order", (client) =>
    client.checkOrderCode({ code: "smoke-order" })
  )
  report(freeOrderCode.available, "POST /rpc/order checkOrderCode (available)", `available=${freeOrderCode.available}`)

  const promoCheck = await runRpc(OrderRpcs.OrderRpcs, "/rpc/order", (client) =>
    client.validatePromoCode({ code: "STUDIO15" })
  )
  report(
    promoCheck.valid && promoCheck.discountPercent === 15,
    "POST /rpc/order validatePromoCode",
    `valid=${promoCheck.valid} discount=${promoCheck.discountPercent}%`
  )

  const orderReceipt = await runRpc(OrderRpcs.OrderRpcs, "/rpc/order", (client) =>
    client.submitOrder({
      order: {
        projectCode: "smoke-order",
        contactEmail: "smoke@studio.test",
        promoCode: "STUDIO15",
        billing: { _tag: "Card", cardholderName: "Smoke Tester", billingZip: "94107" },
        items: [{ id: "line-1", sku: "NOTEBOOK-A5", quantity: 2, unitPriceDollars: 24 }],
        expedited: false,
        deliveryNote: "",
        acceptTerms: true
      }
    })
  )
  report(
    orderReceipt.orderId === "ORD-0001" && orderReceipt.totalCents === 4080,
    "POST /rpc/order submitOrder",
    `${orderReceipt.orderId} total=${orderReceipt.totalCents}`
  )

  const conflictOrder = await runRpc(OrderRpcs.OrderRpcs, "/rpc/order", (client) =>
    Effect.exit(
      client.submitOrder({
        order: {
          projectCode: "race-conflict",
          contactEmail: "smoke@studio.test",
          promoCode: "",
          billing: { _tag: "Card", cardholderName: "Smoke Tester", billingZip: "94107" },
          items: [{ id: "line-1", sku: "NOTEBOOK-A5", quantity: 1, unitPriceDollars: 24 }],
          expedited: false,
          deliveryNote: "",
          acceptTerms: true
        }
      })
    )
  )
  report(
    Exit.isFailure(conflictOrder) && String(conflictOrder.cause).includes("OrderValidationError"),
    "POST /rpc/order submitOrder (OrderValidationError)",
    Exit.isFailure(conflictOrder) ? "OrderValidationError" : "unexpected success"
  )

  // Progressive-enhancement POST /locale switcher + German SSR & chunk isolation.
  const localeSwitch = await fetch(`${base}/locale`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "locale=de&next=/warehouse",
    redirect: "manual"
  })
  report(
    localeSwitch.status === 303 &&
      localeSwitch.headers.get("location") === "/warehouse" &&
      (localeSwitch.headers.get("set-cookie") ?? "").includes("locale=de"),
    "POST /locale (de)",
    `${localeSwitch.status} location=${localeSwitch.headers.get("location") ?? "(none)"}`
  )

  const evilLocaleRedirect = await fetch(`${base}/locale`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "locale=de&next=//evil.com/",
    redirect: "manual"
  })
  report(
    evilLocaleRedirect.status === 303 && evilLocaleRedirect.headers.get("location") === "/",
    "POST /locale open-redirect guard",
    `${evilLocaleRedirect.status} location=${evilLocaleRedirect.headers.get("location") ?? "(none)"}`
  )

  for (const deCheck of [
    { path: "/", status: 200, snippet: "Produkte durchsuchen", secondary: "Analysen ansehen" },
    { path: "/products", status: 200, snippet: "Feldnotizbuch", secondary: "Emaille-Campingbecher" },
    { path: "/products/42", status: 200, snippet: "Feldnotizbuch", secondary: "Frage stellen" },
    { path: "/analytics", status: 200, snippet: "Umsatz (EUR) gesamt: 237.500", secondary: "Über diese Daten" },
    { path: "/status", status: 200, snippet: "Alle Dienste betriebsbereit", secondary: "Katalog-RPC" },
    {
      path: "/status?mode=fail-ssr",
      status: 503,
      snippet: "Systemstatus konnte nicht geladen werden",
      secondary: "Status-Backend während SSR nicht verfügbar"
    },
    {
      path: "/status?mode=fail-ssr-recover",
      status: 503,
      snippet: "Systemstatus konnte nicht geladen werden",
      secondary: "Status-Backend während SSR nicht verfügbar; im Browser erneut versuchen zum Wiederherstellen"
    },
    { path: "/order", status: 200, snippet: "Individuelle Studiobestellung", secondary: "Erika Mustermann" },
    { path: "/warehouse", status: 200, snippet: "Lager-Command-Konsole", secondary: "Rollenprüfung" },
    { path: "/nope", status: 404, snippet: "Seite nicht gefunden", secondary: "Zurück zur Startseite" }
  ]) {
    const res = await fetch(`${base}${deCheck.path}`, { headers: { cookie: "locale=de" } })
    const html = await res.text()
    const preloads = [...html.matchAll(/<link rel="modulepreload"[^>]*href="([^"]+)"/g)].map((m) => m[1] ?? "")
    const ok =
      res.status === deCheck.status &&
      html.includes('lang="de"') &&
      html.includes('data-i18n-chunk="SENTINEL:i18n-de"') &&
      html.includes(deCheck.snippet) &&
      html.includes(deCheck.secondary) &&
      preloads.some((href) => /\/de-.*\.js$/.test(href)) &&
      !preloads.some((href) => /\/en-.*\.js$/.test(href))
    report(ok, `GET ${deCheck.path} (Cookie: locale=de)`, `status=${res.status} lang=de`)
  }

  // Reverse state: switch DE -> EN via POST /locale and verify English SSR is restored.
  const localeSwitchEn = await fetch(`${base}/locale`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "locale=en&next=/warehouse",
    redirect: "manual"
  })
  report(
    localeSwitchEn.status === 303 &&
      localeSwitchEn.headers.get("location") === "/warehouse" &&
      (localeSwitchEn.headers.get("set-cookie") ?? "").includes("locale=en"),
    "POST /locale (en)",
    `${localeSwitchEn.status} location=${localeSwitchEn.headers.get("location") ?? "(none)"}`
  )

  const warehouseEnRes = await fetch(`${base}/warehouse`, {
    headers: { cookie: "locale=en" }
  })
  const warehouseEnHtml = await warehouseEnRes.text()
  const enPreloads = [...warehouseEnHtml.matchAll(/<link rel="modulepreload"[^>]*href="([^"]+)"/g)].map(
    (m) => m[1] ?? ""
  )
  const warehouseEnOk =
    warehouseEnRes.status === 200 &&
    warehouseEnHtml.includes('lang="en"') &&
    warehouseEnHtml.includes('data-i18n-chunk="SENTINEL:i18n-en"') &&
    warehouseEnHtml.includes("Warehouse Command Console") &&
    warehouseEnHtml.includes("Caster inspection") &&
    enPreloads.some((href) => /\/en-.*\.js$/.test(href)) &&
    !enPreloads.some((href) => /\/de-.*\.js$/.test(href))
  report(warehouseEnOk, "GET /warehouse (Cookie: locale=en)", `status=${warehouseEnRes.status} lang=en`)

  // Live Effect RPC over HTTP (`POST /rpc/warehouse`).
  const carts = await runRpc(WarehouseRpcs.WarehouseRpcs, "/rpc/warehouse", (client) => client.getWarehouseCarts())
  report(carts.length === 4, "POST /rpc/warehouse getWarehouseCarts", `${carts.length} carts`)

  const dispatchPreflight = await runRpc(WarehouseRpcs.WarehouseRpcs, "/rpc/warehouse", (client) =>
    client.preflightDispatchCart({ cartId: "cart-101", simulateConflict: false, simulateExpired: false })
  )
  report(
    dispatchPreflight.cartCode === "CART-101" && dispatchPreflight.warningCount === 0,
    "POST /rpc/warehouse preflightDispatchCart",
    `${dispatchPreflight.cartCode} picks=${dispatchPreflight.pickCount}`
  )

  const inUseExit = await runRpc(WarehouseRpcs.WarehouseRpcs, "/rpc/warehouse", (client) =>
    Effect.exit(client.preflightReleaseCart({ cartId: "cart-204", simulateExpired: false }))
  )
  report(
    Exit.isFailure(inUseExit) && String(inUseExit.cause).includes("CartInUseError"),
    "POST /rpc/warehouse preflightReleaseCart (CartInUseError)",
    Exit.isFailure(inUseExit) ? "CartInUseError" : "unexpected success"
  )
} finally {
  if (server.exitCode === null && server.signalCode === null) {
    server.kill("SIGTERM")
    await new Promise<void>((resolve) => server.once("exit", () => resolve()))
  }
}
process.exit(failed ? 1 : 0)
