import { describe, expect, it } from "@effect/vitest"
import { Arbitrary, Cause, Exit, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as QueryResult from "../src/design/queryResult.ts"
import * as SchemaForm from "../src/form/SchemaForm.ts"
import * as Order from "../src/order/domain/Order.ts"
import * as Routes from "../src/routes.ts"
import * as Render from "../src/server/render.ts"

// ---------------------------------------------------------------------------
// Module-scoped Schemas & Arbitraries (hoisted per local/no-inline-schema-compile)
// ---------------------------------------------------------------------------

const ScenarioItemSchema = Schema.Struct({
  id: Schema.String,
  sku: Schema.Literals(["MUG-01", "NOTEBOOK-A5", "TOTE-02", "PEN-09"]),
  quantity: Schema.Finite,
  unitPriceDollars: Schema.Finite
})
const ScenarioItemArb = Arbitrary.schema(ScenarioItemSchema)
const ScenarioItemsArb = Arbitrary.array(ScenarioItemArb, { minLength: 1, maxLength: 6 })
const ErrorMessageOrNullArb = Arbitrary.schema(
  Schema.NullOr(Schema.Literals(["Invalid SKU", "Min qty 1", "Stock hold"]))
)

const MoveScenarioArb = Arbitrary.all({
  items: ScenarioItemsArb,
  rawFrom: Arbitrary.schema(Schema.Finite),
  rawTo: Arbitrary.schema(Schema.Finite),
  touchedFlags: Arbitrary.array(Arbitrary.schema(Schema.Boolean), { minLength: 6, maxLength: 6 }),
  editedSkuFlags: Arbitrary.array(Arbitrary.schema(Schema.Boolean), { minLength: 6, maxLength: 6 }),
  errorMessages: Arbitrary.array(ErrorMessageOrNullArb, { minLength: 6, maxLength: 6 }),
  includeItemsEdited: Arbitrary.schema(Schema.Boolean),
  submitted: Arbitrary.schema(Schema.Boolean)
})

const RemoveScenarioArb = Arbitrary.all({
  items: ScenarioItemsArb,
  rawRemove: Arbitrary.schema(Schema.Finite),
  rawFrom: Arbitrary.schema(Schema.Finite),
  rawTo: Arbitrary.schema(Schema.Finite),
  touchedFlags: Arbitrary.array(Arbitrary.schema(Schema.Boolean), { minLength: 6, maxLength: 6 }),
  errorFlags: Arbitrary.array(Arbitrary.schema(Schema.Boolean), { minLength: 6, maxLength: 6 })
})

const PrefixValuesSchema = Schema.Struct({
  item: Schema.String,
  items: Schema.Array(Schema.String),
  itemCount: Schema.Finite
})
const PrefixFormSchema = Schema.Struct({
  item: Schema.String,
  items: Schema.Array(Schema.String),
  itemCount: Schema.Finite
})
const PrefixForm = SchemaForm.make({
  valueSchema: PrefixValuesSchema,
  formSchema: PrefixFormSchema,
  mode: "onChange"
})
const PrefixTargetPathSchema = Schema.Literals(["item", "items", "items.0", "items.1", "items.10", "itemCount"])
const PrefixCaseSchema = Schema.Struct({
  target: PrefixTargetPathSchema,
  itemValue: Schema.String,
  itemCountValue: Schema.Finite
})
const PrefixCaseArb = Arbitrary.schema(PrefixCaseSchema)

const DirtyFormValuesSchema = Schema.Struct({
  projectCode: Schema.Literals(["", "valid-order", "autumn-run", "x"]),
  contactEmail: Schema.Literals(["", "ada@studio.test", "bad-email"]),
  promoCode: Schema.Literals(["", "STUDIO15"]),
  billingTag: Schema.Literals(["Card", "Invoice"]),
  cardholderName: Schema.Literals(["", "Ada Lovelace"]),
  billingZip: Schema.Literals(["", "94107"]),
  companyName: Schema.Literals(["", "Acme Corp"]),
  poNumber: Schema.Literals(["", "PO-9001"]),
  expedited: Schema.Boolean,
  deliveryNote: Schema.Literals(["", "Bay 3", "Deliver to receiving bay 3"]),
  acceptTerms: Schema.Boolean,
  markServerError: Schema.Boolean,
  submitForm: Schema.Boolean
})
const DirtyFormCaseArb = Arbitrary.schema(DirtyFormValuesSchema)

const QueryVariantSchema = Schema.Union([
  Schema.TaggedStruct("Initial", { waiting: Schema.Boolean }),
  Schema.TaggedStruct("Success", { value: Schema.Finite, waiting: Schema.Boolean }),
  Schema.TaggedStruct("FailureFresh", { message: Schema.String, waiting: Schema.Boolean, defect: Schema.Boolean }),
  Schema.TaggedStruct("FailureWithPrev", {
    prevValue: Schema.Finite,
    message: Schema.String,
    waiting: Schema.Boolean,
    defect: Schema.Boolean
  })
])
const QueryVariantArb = Arbitrary.schema(QueryVariantSchema)

const RefreshEventSchema = Schema.Union([
  Schema.TaggedStruct("Wait", {}),
  Schema.TaggedStruct("Ok", { value: Schema.Finite }),
  Schema.TaggedStruct("Err", { error: Schema.String })
])
const RefreshSequenceArb = Arbitrary.array(Arbitrary.schema(RefreshEventSchema), { minLength: 1, maxLength: 16 })

const SafeSegmentSchema = Schema.Literals([
  "",
  "products",
  "analytics",
  "status",
  "order",
  "warehouse",
  "item-42",
  "abc_123"
])
const SafeQueryValueSchema = Schema.Literals(["", "mug", "field+note", "a%20b", "ok", "fail-ssr"])

const SafePathSpecSchema = Schema.Struct({
  s1: SafeSegmentSchema,
  s2: SafeSegmentSchema,
  hasQuery: Schema.Boolean,
  q: SafeQueryValueSchema
})
const SafePathSpecArb = Arbitrary.schema(SafePathSpecSchema)

const MaliciousHostSchema = Schema.Literals(["evil.com", "attacker.example:8443", "127.0.0.1:9000", "user@evil.com"])
const MaliciousRedirectSchema = Schema.Union([
  Schema.TaggedStruct("ProtocolRelative", { host: MaliciousHostSchema, suffix: SafeSegmentSchema }),
  Schema.TaggedStruct("Backslash", { host: MaliciousHostSchema, prefix: SafeSegmentSchema }),
  Schema.TaggedStruct("EncodedDoubleSlash", { host: MaliciousHostSchema, upper: Schema.Boolean }),
  Schema.TaggedStruct("EncodedBackslash", { host: MaliciousHostSchema, upper: Schema.Boolean }),
  Schema.TaggedStruct("ControlChar", { code: Schema.Literals([0, 9, 10, 13, 31, 127]), encoded: Schema.Boolean }),
  Schema.TaggedStruct("AbsoluteScheme", { scheme: Schema.Literals(["http:", "https:", "javascript:", "data:"]) }),
  Schema.TaggedStruct("NoLeadingSlash", { segment: Schema.Literals(["products", "evil.com", ""]) }),
  Schema.TaggedStruct("MalformedPercent", { suffix: Schema.Literals(["/%E0%A4%A", "/%ZZ", "/products/%2"]) })
])
const MaliciousRedirectArb = Arbitrary.schema(MaliciousRedirectSchema)

const AnyStringArb = Arbitrary.schema(Schema.String)

const RouteValueArb = Arbitrary.schema(
  Schema.Struct({
    tag: Schema.Literals([
      "Home",
      "Products",
      "ProductDetail",
      "Analytics",
      "Status",
      "Order",
      "Warehouse",
      "NotFound"
    ]),
    q: Schema.UndefinedOr(Schema.Literals(["", "mug", "field+note", "a b", "äöü"])),
    id: Schema.Literals(["42", "mug-01", "field-notebook", "a b", "plus+1", "slash/ok", "unicode-äöü", "001"]),
    mode: Schema.UndefinedOr(Schema.Literals(["ok", "fail-ssr", "fail-ssr-recover", "fail-refresh"])),
    notFoundPath: Schema.Literals(["missing", "unknown/nested", "docs/v2/guide", "about", "a-b-c", "foo/bar/baz"])
  })
)

const NonCanonicalUrlArb = Arbitrary.schema(
  Schema.Literals([
    "/products/",
    "/products///",
    "/analytics/",
    "/warehouse/",
    "/order/",
    "/status/",
    "/products/42/",
    "/products?q=a&q=b",
    "/status?mode=unknown",
    "/status?mode=ok&mode=fail-ssr",
    "/products/?q=a&q=b"
  ])
)

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const moveArrayElement = <A>(list: ReadonlyArray<A>, fromIndex: number, toIndex: number): Array<A> => {
  const copy = [...list]
  const item = copy[fromIndex]
  if (item === undefined) return copy
  copy.splice(fromIndex, 1)
  copy.splice(toIndex, 0, item)
  return copy
}

const removeArrayElement = <A>(list: ReadonlyArray<A>, index: number): Array<A> => {
  const copy = [...list]
  copy.splice(index, 1)
  return copy
}

const moveOrderItem = (values: Order.OrderFormValues, fromIndex: number, toIndex: number): Order.OrderFormValues => ({
  ...values,
  items: moveArrayElement(values.items, fromIndex, toIndex)
})

const removeOrderItem = (values: Order.OrderFormValues, index: number): Order.OrderFormValues => ({
  ...values,
  items: removeArrayElement(values.items, index)
})

const makeOrderValuesWithItems = (
  items: ReadonlyArray<{
    readonly id: string
    readonly sku: string
    readonly quantity: number
    readonly unitPriceDollars: number
  }>
): Order.OrderFormValues => ({
  ...Order.defaultOrderFormValues,
  items: items.map((item, idx) => ({
    id: item.id === "" ? `row-${idx}` : item.id,
    sku: item.sku,
    quantity: Math.max(1, (Math.round(Math.abs(item.quantity)) % 20) + 1),
    unitPriceDollars: Math.max(1, (Math.round(Math.abs(item.unitPriceDollars)) % 100) + 1)
  }))
})

const hasControlOrBackslash = (text: string): boolean => {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Property Tests
// ---------------------------------------------------------------------------

describe("Formal Property-Based Verification (SchemaForm, QueryResult, Render, Routes)", () => {
  describe("SchemaForm invariants", () => {
    it.prop(
      "moveArrayItem(i -> j) followed by moveArrayItem(j -> i) is an exact state/error/value/derived-field bijection",
      [MoveScenarioArb],
      ([scenario]) => {
        const len = scenario.items.length
        const from = Math.abs(Math.trunc(scenario.rawFrom)) % len
        const to = Math.abs(Math.trunc(scenario.rawTo)) % len
        const values = makeOrderValuesWithItems(scenario.items)
        const base = Order.OrderSchemaForm.init(values)

        const edited: Array<string> = scenario.includeItemsEdited ? ["items"] : []
        const touched: Array<string> = []
        const fieldErrors: Record<string, ReadonlyArray<string>> = {
          projectCode: ["Taken"]
        }

        for (let idx = 0; idx < len; idx++) {
          if (scenario.touchedFlags[idx] === true) touched.push(`items.${idx}.sku`)
          if (scenario.editedSkuFlags[idx] === true) edited.push(`items.${idx}.sku`)
          const errMsg = scenario.errorMessages[idx]
          if (errMsg !== undefined && errMsg !== null) {
            fieldErrors[`items.${idx}.sku`] = [errMsg]
          }
        }

        const startState: SchemaForm.FormState<Order.OrderFormValues> = {
          ...base,
          edited,
          touched,
          submitted: scenario.submitted,
          serverErrors: fieldErrors,
          formServerErrors: []
        }

        const moved = Order.OrderSchemaForm.moveArrayItem(startState, "items", from, to, (v) =>
          moveOrderItem(v, from, to)
        )
        const restored = Order.OrderSchemaForm.moveArrayItem(moved, "items", to, from, (v) =>
          moveOrderItem(v, to, from)
        )

        expect(restored.values).toEqual(startState.values)
        expect(restored.touched).toEqual(startState.touched)
        expect(restored.serverErrors).toEqual(startState.serverErrors)
        if (scenario.includeItemsEdited) {
          expect(restored.edited).toEqual(startState.edited)
        } else {
          expect(new Set(restored.edited)).toEqual(new Set([...startState.edited, "items"]))
        }

        const derivedStart = Order.OrderSchemaForm.derive(startState)
        const derivedRestored = Order.OrderSchemaForm.derive(restored)
        expect(derivedRestored.isValid).toBe(derivedStart.isValid)
        expect(derivedRestored.isDirty).toBe(derivedStart.isDirty)
        expect(derivedRestored.field("items.0.sku").errors).toEqual(derivedStart.field("items.0.sku").errors)
        expect(derivedRestored.field("projectCode").errors).toEqual(derivedStart.field("projectCode").errors)
      },
      { arbitrary: { seed: 101, runs: 200 } }
    )

    it.prop(
      "removeArrayItem and moveArrayItem commute cleanly with item values, touched flags, and serverErrors",
      [RemoveScenarioArb],
      ([scenario]) => {
        const len = scenario.items.length
        const removeIdx = Math.abs(Math.trunc(scenario.rawRemove)) % len
        const values = makeOrderValuesWithItems(scenario.items)
        const base = Order.OrderSchemaForm.init(values)

        const touched: Array<string> = []
        const fieldErrors: Record<string, ReadonlyArray<string>> = {
          "billing.poNumber": ["Hold"]
        }
        for (let idx = 0; idx < len; idx++) {
          if (scenario.touchedFlags[idx] === true) touched.push(`items.${idx}.sku`)
          if (scenario.errorFlags[idx] === true) fieldErrors[`items.${idx}.sku`] = [`Err-${idx}`]
        }

        const beforeState: SchemaForm.FormState<Order.OrderFormValues> = {
          ...base,
          touched,
          serverErrors: fieldErrors,
          submitted: true
        }

        // 1) moveArrayItem commutation with item values, touched flags, and serverErrors
        const from = Math.abs(Math.trunc(scenario.rawFrom)) % len
        const to = Math.abs(Math.trunc(scenario.rawTo)) % len
        const afterMove = Order.OrderSchemaForm.moveArrayItem(beforeState, "items", from, to, (v) =>
          moveOrderItem(v, from, to)
        )
        for (let oldIdx = 0; oldIdx < len; oldIdx++) {
          const movedIdx =
            oldIdx === from
              ? to
              : from < to && oldIdx > from && oldIdx <= to
                ? oldIdx - 1
                : from > to && oldIdx >= to && oldIdx < from
                  ? oldIdx + 1
                  : oldIdx
          expect(afterMove.values.items[movedIdx]).toEqual(beforeState.values.items[oldIdx])
          expect(afterMove.touched.includes(`items.${movedIdx}.sku`)).toBe(
            beforeState.touched.includes(`items.${oldIdx}.sku`)
          )
          expect(afterMove.serverErrors[`items.${movedIdx}.sku`]).toEqual(
            beforeState.serverErrors[`items.${oldIdx}.sku`]
          )
        }

        // 2) removeArrayItem commutation with remaining item values, touched flags, and serverErrors
        const afterRemove = Order.OrderSchemaForm.removeArrayItem(beforeState, "items", removeIdx, (v) =>
          removeOrderItem(v, removeIdx)
        )

        expect(afterRemove.values.items).toHaveLength(len - 1)
        expect(afterRemove.serverErrors["billing.poNumber"]).toEqual(["Hold"])
        expect(afterRemove.edited).toContain("items")

        for (let oldIdx = 0; oldIdx < len; oldIdx++) {
          if (oldIdx === removeIdx) continue
          const newIdx = oldIdx > removeIdx ? oldIdx - 1 : oldIdx
          expect(afterRemove.values.items[newIdx]).toEqual(beforeState.values.items[oldIdx])
          expect(afterRemove.touched.includes(`items.${newIdx}.sku`)).toBe(
            beforeState.touched.includes(`items.${oldIdx}.sku`)
          )
          expect(afterRemove.serverErrors[`items.${newIdx}.sku`]).toEqual(
            beforeState.serverErrors[`items.${oldIdx}.sku`]
          )
        }
      },
      { arbitrary: { seed: 202, runs: 200 } }
    )

    it.prop(
      "update clears exact + descendant serverErrors and formServerErrors while preserving sibling prefixes",
      [PrefixCaseArb],
      ([testCase]) => {
        const initialErrors: Readonly<Record<string, ReadonlyArray<string>>> = {
          item: ["e-item"],
          items: ["e-items"],
          "items.0": ["e-0"],
          "items.1": ["e-1"],
          "items.1.name": ["e-1-name"],
          "items.10": ["e-10"],
          "items.10.name": ["e-10-name"],
          itemCount: ["e-count"]
        }

        const start = PrefixForm.setServerErrors(PrefixForm.init({ item: "a", items: ["x", "y"], itemCount: 2 }), {
          fieldErrors: initialErrors,
          formErrors: ["Global error"]
        })

        const updated = PrefixForm.update(start, testCase.target, (v) => ({
          ...v,
          item: testCase.itemValue,
          itemCount: testCase.itemCountValue
        }))

        expect(updated.formServerErrors).toEqual([])
        const prefix = `${testCase.target}.`

        for (const key of Object.keys(initialErrors)) {
          const shouldBeCleared = key === testCase.target || key.startsWith(prefix)
          if (shouldBeCleared) {
            expect(updated.serverErrors[key]).toBeUndefined()
          } else {
            expect(updated.serverErrors[key]).toEqual(initialErrors[key])
          }
        }
      },
      { arbitrary: { seed: 303, runs: 200 } }
    )

    it.prop(
      "rebase and reset always clear isDirty and transient submission/error metadata",
      [DirtyFormCaseArb],
      ([c]) => {
        const init = Order.OrderSchemaForm.init(Order.defaultOrderFormValues)
        let state = Order.OrderSchemaForm.update(init, "projectCode", (v) => ({
          ...v,
          projectCode: c.projectCode,
          contactEmail: c.contactEmail,
          promoCode: c.promoCode,
          billing:
            c.billingTag === "Card"
              ? { _tag: "Card", cardholderName: c.cardholderName, billingZip: c.billingZip }
              : {
                  _tag: "Invoice",
                  companyName: c.companyName,
                  poNumber: c.poNumber,
                  paymentTermsDays: "30"
                },
          expedited: c.expedited,
          deliveryNote: c.deliveryNote,
          acceptTerms: c.acceptTerms
        }))
        state = Order.OrderSchemaForm.blur(state, "contactEmail")
        if (c.submitForm) state = Order.OrderSchemaForm.submit(state)
        if (c.markServerError) {
          state = Order.OrderSchemaForm.setServerErrors(state, {
            fieldErrors: { projectCode: ["Conflict"] },
            formErrors: ["Retry"]
          })
        }

        const rebased = Order.OrderSchemaForm.rebase(state)
        expect(Order.OrderSchemaForm.isDirty(rebased)).toBe(false)
        expect(rebased.values).toEqual(state.values)
        expect(rebased.baseline).toEqual(state.values)
        expect(rebased.edited).toEqual([])
        expect(rebased.touched).toEqual([])
        expect(rebased.submitted).toBe(false)
        expect(rebased.serverErrors).toEqual({})
        expect(rebased.formServerErrors).toEqual([])

        const resetDefault = Order.OrderSchemaForm.reset(state)
        expect(Order.OrderSchemaForm.isDirty(resetDefault)).toBe(false)
        expect(resetDefault.values).toEqual(state.baseline)
        expect(resetDefault.serverErrors).toEqual({})
      },
      { arbitrary: { seed: 404, runs: 200 } }
    )
  })

  describe("QueryResult.read invariants", () => {
    it.prop(
      "partitions every AsyncResult into exactly one of Initial | Failure | Ready while preserving waiting",
      [QueryVariantArb],
      ([variant]) => {
        const asyncResult: AsyncResult.AsyncResult<number, string> =
          variant._tag === "Initial"
            ? AsyncResult.initial(variant.waiting)
            : variant._tag === "Success"
              ? AsyncResult.success(variant.value, { waiting: variant.waiting })
              : variant._tag === "FailureFresh"
                ? AsyncResult.failure(variant.defect ? Cause.die(variant.message) : Cause.fail(variant.message), {
                    waiting: variant.waiting
                  })
                : AsyncResult.failure(variant.defect ? Cause.die(variant.message) : Cause.fail(variant.message), {
                    waiting: variant.waiting,
                    previousSuccess: Option.some(AsyncResult.success(variant.prevValue))
                  })

        const state = QueryResult.read(asyncResult)
        const tagCount =
          Number(QueryResult.isInitial(state)) +
          Number(QueryResult.isFailure(state)) +
          Number(QueryResult.isReady(state))
        expect(tagCount).toBe(1)
        expect(state.waiting).toBe(variant.waiting)

        if (variant._tag === "Initial") {
          expect(QueryResult.isInitial(state)).toBe(true)
        } else if (variant._tag === "Success") {
          expect(QueryResult.isReady(state)).toBe(true)
          if (QueryResult.isReady(state)) {
            expect(state.data).toBe(variant.value)
            expect(state.refreshFailure).toBeUndefined()
          }
        } else if (variant._tag === "FailureFresh") {
          expect(QueryResult.isFailure(state)).toBe(true)
        } else {
          expect(QueryResult.isReady(state)).toBe(true)
          if (QueryResult.isReady(state)) {
            expect(state.data).toBe(variant.prevValue)
            expect(state.refreshFailure).toBeDefined()
          }
        }
      },
      { arbitrary: { seed: 505, runs: 200 } }
    )

    it.prop(
      "monotonically preserves Ready data across arbitrary sequences of refreshes and refresh failures",
      [Schema.Finite, RefreshSequenceArb],
      ([initialValue, events]) => {
        let lastSuccess = initialValue
        let expectingFailureBanner = false
        let current: AsyncResult.AsyncResult<number, string> = AsyncResult.success(initialValue)

        for (const event of events) {
          if (event._tag === "Wait") {
            current = AsyncResult.waitingFrom(Option.some(current))
          } else if (event._tag === "Ok") {
            current = AsyncResult.fromExitWithPrevious(Exit.succeed(event.value), Option.some(current))
            lastSuccess = event.value
            expectingFailureBanner = false
          } else {
            current = AsyncResult.fromExitWithPrevious(Exit.fail(event.error), Option.some(current))
            expectingFailureBanner = true
          }

          const state = QueryResult.read(current)
          expect(QueryResult.isReady(state)).toBe(true)
          if (QueryResult.isReady(state)) {
            expect(state.data).toBe(lastSuccess)
            expect(state.refreshFailure !== undefined).toBe(expectingFailureBanner)
          }
        }
      },
      { arbitrary: { seed: 606, runs: 200 } }
    )
  })

  describe("Render.isSafeRelativeLocation & Routes.AppRoute invariants", () => {
    it.prop(
      "accepts clean relative paths with safe query params",
      [SafePathSpecArb],
      ([spec]) => {
        const basePath = spec.s1 === "" ? "/" : spec.s2 === "" ? `/${spec.s1}` : `/${spec.s1}/${spec.s2}`
        const location = spec.hasQuery ? `${basePath}?q=${spec.q}` : basePath
        expect(Render.isSafeRelativeLocation(location)).toBe(true)
      },
      { arbitrary: { seed: 707, runs: 200 } }
    )

    it.prop(
      "rejects adversarial open-redirect vectors (//, \\, %2f%2f, control chars, scheme escapes, bad %)",
      [MaliciousRedirectArb],
      ([attack]) => {
        let candidate: string
        switch (attack._tag) {
          case "ProtocolRelative":
            candidate = `//${attack.host}/${attack.suffix}`
            break
          case "Backslash":
            candidate = `/${attack.prefix}\\${attack.host}`
            break
          case "EncodedDoubleSlash": {
            const slash = attack.upper ? "%2F" : "%2f"
            candidate = `/${slash}${attack.host}`
            break
          }
          case "EncodedBackslash": {
            const bslash = attack.upper ? "%5C" : "%5c"
            candidate = `/${bslash}${attack.host}`
            break
          }
          case "ControlChar": {
            const ch = attack.encoded
              ? `%${attack.code.toString(16).padStart(2, "0")}`
              : String.fromCharCode(attack.code)
            candidate = `/warehouse${ch}evil`
            break
          }
          case "AbsoluteScheme":
            candidate = `${attack.scheme}//evil.com/warehouse`
            break
          case "NoLeadingSlash":
            candidate = attack.segment
            break
          case "MalformedPercent":
            candidate = attack.suffix
            break
        }
        expect(Render.isSafeRelativeLocation(candidate)).toBe(false)
      },
      { arbitrary: { seed: 808, runs: 200 } }
    )

    it.prop(
      "upholds soundness for arbitrary unconstrained strings: accepted locations always stay on origin http://localhost",
      [AnyStringArb],
      ([raw]) => {
        if (!Render.isSafeRelativeLocation(raw)) return
        expect(raw.startsWith("/")).toBe(true)
        expect(raw.startsWith("//")).toBe(false)
        expect(hasControlOrBackslash(raw)).toBe(false)
        const decoded = decodeURIComponent(raw)
        expect(decoded.startsWith("//")).toBe(false)
        expect(hasControlOrBackslash(decoded)).toBe(false)
        const parsed = new URL(raw, "http://localhost")
        expect(parsed.origin).toBe("http://localhost")
        expect(parsed.username).toBe("")
        expect(parsed.password).toBe("")
      },
      { arbitrary: { seed: 909, runs: 300 } }
    )

    it.prop(
      "AppRoute resolve(print(route)) is an exact canonical round-trip across all 8 routes",
      [RouteValueArb],
      ([spec]) => {
        let route: Routes.AppRouteValue
        switch (spec.tag) {
          case "Home":
            route = Routes.AppRoute.Home()
            break
          case "Products":
            route = Routes.AppRoute.Products(spec.q === undefined ? {} : { search: { q: spec.q } })
            break
          case "ProductDetail":
            route = Routes.AppRoute.ProductDetail({ params: { id: spec.id } })
            break
          case "Analytics":
            route = Routes.AppRoute.Analytics()
            break
          case "Status":
            route = Routes.AppRoute.Status(spec.mode === undefined ? {} : { search: { mode: spec.mode } })
            break
          case "Order":
            route = Routes.AppRoute.Order()
            break
          case "Warehouse":
            route = Routes.AppRoute.Warehouse()
            break
          case "NotFound":
            route = Routes.AppRoute.NotFound({ params: { "*": spec.notFoundPath } })
            break
        }

        const printed = Routes.AppRoute.print(route)
        expect(Render.isSafeRelativeLocation(printed)).toBe(true)

        const resolved = Routes.AppRoute.resolve(printed)
        expect(Option.isSome(resolved)).toBe(true)
        if (Option.isNone(resolved)) return

        expect(resolved.value.redirected).toBe(false)
        expect(resolved.value.invalid).toEqual([])
        expect(resolved.value.notFound).toBe(spec.tag === "NotFound")
        expect(resolved.value.route).toEqual(route)
        expect(Routes.AppRoute.print(resolved.value.route)).toBe(printed)
      },
      { arbitrary: { seed: 1010, runs: 250 } }
    )

    it.prop(
      "non-canonical URLs converge in a single resolve -> print -> resolve hop",
      [NonCanonicalUrlArb],
      ([url]) => {
        const first = Routes.AppRoute.resolve(url)
        expect(Option.isSome(first)).toBe(true)
        if (Option.isNone(first)) return
        expect(first.value.redirected || first.value.invalid.length > 0).toBe(true)

        const canonicalLocation = Routes.AppRoute.print(first.value.route)
        expect(Render.isSafeRelativeLocation(canonicalLocation)).toBe(true)

        const second = Routes.AppRoute.resolve(canonicalLocation)
        expect(Option.isSome(second)).toBe(true)
        if (Option.isNone(second)) return
        expect(second.value.redirected).toBe(false)
        expect(second.value.invalid).toEqual([])
        expect(second.value.route).toEqual(first.value.route)
      },
      { arbitrary: { seed: 1111, runs: 100 } }
    )
  })
})
