import { describe, expect, it } from "@effect/vitest"
import { Arbitrary, Cause, Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as QueryResult from "../src/design/queryResult.ts"
import * as SchemaForm from "../src/form/SchemaForm.ts"
import * as Order from "../src/order/domain/Order.ts"
import * as CommandFlow from "../src/workflow/CommandFlow.ts"

const ItemSchema = Schema.Struct({
  sku: Schema.String,
  qty: Schema.Finite
})

const TestFormValuesSchema = Schema.Struct({
  title: Schema.String,
  items: Schema.Array(ItemSchema)
})

type TestFormValues = typeof TestFormValuesSchema.Type

const testForm = SchemaForm.make({
  valueSchema: TestFormValuesSchema,
  formSchema: TestFormValuesSchema,
  mode: "onChange"
})

const ItemArb = Arbitrary.schema(
  Schema.Struct({
    sku: Schema.String.pipe(Schema.check(Schema.isMaxLength(12))),
    qty: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 50 })))
  })
)

const SmallTitleArb = Arbitrary.schema(Schema.String.pipe(Schema.check(Schema.isMaxLength(12))))

const NonEmptyMessageArb = Arbitrary.schema(
  Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(24)))
)

const ItemSubFieldArb = Arbitrary.schema(Schema.Literals(["", ".sku", ".qty"]))

const moveElement = <A>(items: ReadonlyArray<A>, fromIndex: number, toIndex: number): Array<A> => {
  const next = [...items]
  const [moved] = next.splice(fromIndex, 1)
  if (moved !== undefined) {
    next.splice(toIndex, 0, moved)
  }
  return next
}

const removeElement = <A>(items: ReadonlyArray<A>, index: number): Array<A> =>
  items.filter((_, currentIndex) => currentIndex !== index)

const parseItemKeyIndex = (path: string): number | undefined => {
  if (!path.startsWith("items.")) return undefined
  const rest = path.slice("items.".length)
  const dot = rest.indexOf(".")
  const segment = dot === -1 ? rest : rest.slice(0, dot)
  return /^\d+$/.test(segment) ? Number(segment) : undefined
}

const makeFormStateWithItemsArb = (minItems: number, maxItems: number) =>
  Arbitrary.all({
    title: SmallTitleArb,
    baselineTitle: SmallTitleArb,
    items: Arbitrary.array(ItemArb, { minLength: minItems, maxLength: maxItems }),
    baselineItems: Arbitrary.array(ItemArb, { minLength: 0, maxLength: 3 }),
    submitted: Arbitrary.schema(Schema.Boolean),
    includeTitleEdited: Arbitrary.schema(Schema.Boolean),
    includeItemsEdited: Arbitrary.schema(Schema.Boolean),
    includeTitleTouched: Arbitrary.schema(Schema.Boolean),
    includeTitleError: Arbitrary.schema(Schema.Boolean)
  }).pipe(
    Arbitrary.flatMap((base) => {
      const maxIndex = base.items.length - 1
      const indexArb = Arbitrary.schema(
        Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: maxIndex })))
      )
      const pathSpecArb = Arbitrary.all({
        index: indexArb,
        sub: ItemSubFieldArb
      })
      const errorSpecArb = Arbitrary.all({
        index: indexArb,
        sub: ItemSubFieldArb,
        message: NonEmptyMessageArb
      })

      return Arbitrary.all({
        fromIndex: indexArb,
        toIndex: indexArb,
        removeIndex: indexArb,
        editedSpecs: Arbitrary.array(pathSpecArb, { maxLength: 6 }),
        touchedSpecs: Arbitrary.array(pathSpecArb, { maxLength: 6 }),
        errorSpecs: Arbitrary.array(errorSpecArb, { maxLength: 6 })
      }).pipe(
        Arbitrary.map((ops) => {
          const editedSet = new Set<string>()
          if (base.includeTitleEdited) editedSet.add("title")
          if (base.includeItemsEdited) editedSet.add("items")
          for (const spec of ops.editedSpecs) {
            editedSet.add(`items.${spec.index}${spec.sub}`)
          }

          const touchedSet = new Set<string>()
          if (base.includeTitleTouched) touchedSet.add("title")
          for (const spec of ops.touchedSpecs) {
            touchedSet.add(`items.${spec.index}${spec.sub}`)
          }

          const serverErrors: Record<string, ReadonlyArray<string>> = {}
          if (base.includeTitleError) {
            serverErrors["title"] = ["Invalid title"]
          }
          for (const spec of ops.errorSpecs) {
            serverErrors[`items.${spec.index}${spec.sub}`] = [spec.message]
          }

          const state: SchemaForm.FormState<TestFormValues> = {
            values: { title: base.title, items: base.items },
            baseline: { title: base.baselineTitle, items: base.baselineItems },
            edited: [...editedSet],
            touched: [...touchedSet],
            submitted: base.submitted,
            serverErrors,
            formServerErrors: []
          }

          return {
            state,
            fromIndex: ops.fromIndex,
            toIndex: ops.toIndex,
            removeIndex: ops.removeIndex
          }
        })
      )
    })
  )

describe("SchemaForm properties", () => {
  it.prop(
    "moveArrayItem(from, to) then moveArrayItem(to, from) is identity on values, edited, touched, and serverErrors",
    [makeFormStateWithItemsArb(1, 6)],
    ([{ state, fromIndex, toIndex }]) => {
      const moved = testForm.moveArrayItem(state, "items", fromIndex, toIndex, (values) => ({
        ...values,
        items: moveElement(values.items, fromIndex, toIndex)
      }))
      const restored = testForm.moveArrayItem(moved, "items", toIndex, fromIndex, (values) => ({
        ...values,
        items: moveElement(values.items, toIndex, fromIndex)
      }))

      const expectedEdited = state.edited.includes("items") ? state.edited : [...state.edited, "items"]

      expect(restored.values).toEqual(state.values)
      expect(restored.edited).toEqual(expectedEdited)
      expect(restored.touched).toEqual(state.touched)
      expect(restored.serverErrors).toEqual(state.serverErrors)
    },
    { arbitrary: { runs: 100, seed: 20260401 } }
  )

  it.prop(
    "removeArrayItem(idx) drops idx, shifts > idx by -1, preserves < idx, and leaves no out-of-bounds keys",
    [makeFormStateWithItemsArb(1, 6)],
    ([{ state, removeIndex }]) => {
      const next = testForm.removeArrayItem(state, "items", removeIndex, (values) => ({
        ...values,
        items: removeElement(values.items, removeIndex)
      }))

      const expectedItems = removeElement(state.values.items, removeIndex)
      expect(next.values.items).toEqual(expectedItems)
      expect(next.values.title).toBe(state.values.title)

      const expectedRemap = (path: string): string | undefined => {
        const idx = parseItemKeyIndex(path)
        if (idx === undefined) return path
        if (idx === removeIndex) return undefined
        if (idx > removeIndex) {
          const rest = path.slice(`items.${idx}`.length)
          return `items.${idx - 1}${rest}`
        }
        return path
      }

      const expectedTouched = state.touched.flatMap((path) => {
        const mapped = expectedRemap(path)
        return mapped === undefined ? [] : [mapped]
      })
      const expectedEditedBase = state.edited.flatMap((path) => {
        const mapped = expectedRemap(path)
        return mapped === undefined ? [] : [mapped]
      })
      const expectedEdited = expectedEditedBase.includes("items")
        ? expectedEditedBase
        : [...expectedEditedBase, "items"]

      const expectedServerErrors: Record<string, ReadonlyArray<string>> = {}
      for (const [key, messages] of Object.entries(state.serverErrors)) {
        const mapped = expectedRemap(key)
        if (mapped !== undefined && mapped !== "items" && messages.length > 0) {
          expectedServerErrors[mapped] = messages
        }
      }

      expect(next.touched).toEqual(expectedTouched)
      expect(next.edited).toEqual(expectedEdited)
      expect(next.serverErrors).toEqual(expectedServerErrors)

      const allKeys = [...next.edited, ...next.touched, ...Object.keys(next.serverErrors)]
      for (const key of allKeys) {
        const idx = parseItemKeyIndex(key)
        if (idx !== undefined) {
          expect(idx).toBeGreaterThanOrEqual(0)
          expect(idx).toBeLessThan(next.values.items.length)
        }
      }
    },
    { arbitrary: { runs: 100, seed: 20260402 } }
  )

  it.prop(
    "rebase and reset always clear isDirty and are idempotent",
    [makeFormStateWithItemsArb(1, 5)],
    ([{ state }]) => {
      const rebased = testForm.rebase(state)
      expect(testForm.isDirty(rebased)).toBe(false)
      expect(testForm.derive(rebased).isDirty).toBe(false)
      expect(testForm.rebase(rebased)).toEqual(rebased)

      const reset = testForm.reset(state)
      expect(testForm.isDirty(reset)).toBe(false)
      expect(testForm.derive(reset).isDirty).toBe(false)
      expect(testForm.reset(reset)).toEqual(reset)
    },
    { arbitrary: { runs: 100, seed: 20260403 } }
  )
})

const OrderItemInputArb = Arbitrary.schema(
  Schema.Struct({
    quantity: Schema.NullOr(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: -20, maximum: 200 })))),
    unitPriceDollars: Schema.NullOr(Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: -50, maximum: 2_000 }))))
  })
)

const PositiveLineItemArb = Arbitrary.schema(
  Schema.Struct({
    quantity: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
    unitPriceDollars: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 5_000 })))
  })
)

const DiscountPercentArb = Arbitrary.schema(
  Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: -50, maximum: 150 })))
)

describe("Order.calculateOrderTotals properties", () => {
  it.prop(
    "preserves non-negativity, discount clamping, exact total arithmetic, and +2500 expedited fee delta",
    [Arbitrary.array(OrderItemInputArb, { maxLength: 8 }), Schema.Boolean, DiscountPercentArb],
    ([items, expedited, discountPercent]) => {
      const totals = Order.calculateOrderTotals({ items, expedited }, discountPercent)

      expect(totals.subtotalCents).toBeGreaterThanOrEqual(0)
      expect(totals.discountCents).toBeGreaterThanOrEqual(0)
      expect(totals.expeditedFeeCents).toBeGreaterThanOrEqual(0)
      expect(totals.totalCents).toBeGreaterThanOrEqual(0)

      expect(totals.discountCents).toBeLessThanOrEqual(totals.subtotalCents)
      expect(totals.totalCents).toBe(totals.subtotalCents - totals.discountCents + totals.expeditedFeeCents)

      if (discountPercent < 0) {
        expect(totals).toEqual(Order.calculateOrderTotals({ items, expedited }, 0))
        expect(totals.discountCents).toBe(0)
      }
      if (discountPercent > 100) {
        expect(totals).toEqual(Order.calculateOrderTotals({ items, expedited }, 100))
        expect(totals.discountCents).toBe(totals.subtotalCents)
      }

      const standard = Order.calculateOrderTotals({ items, expedited: false }, discountPercent)
      const rushed = Order.calculateOrderTotals({ items, expedited: true }, discountPercent)
      expect(standard.expeditedFeeCents).toBe(0)
      expect(rushed.expeditedFeeCents).toBe(2_500)
      expect(rushed.totalCents - standard.totalCents).toBe(2_500)
    },
    { arbitrary: { runs: 150, seed: 20260404 } }
  )

  it.prop(
    "is monotonic in subtotalCents, discountCents, and totalCents when appending a positive line item",
    [Arbitrary.array(OrderItemInputArb, { maxLength: 6 }), PositiveLineItemArb, Schema.Boolean, DiscountPercentArb],
    ([items, extraItem, expedited, discountPercent]) => {
      const before = Order.calculateOrderTotals({ items, expedited }, discountPercent)
      const after = Order.calculateOrderTotals({ items: [...items, extraItem], expedited }, discountPercent)

      expect(after.subtotalCents).toBeGreaterThanOrEqual(before.subtotalCents)
      expect(after.discountCents).toBeGreaterThanOrEqual(before.discountCents)
      expect(after.totalCents).toBeGreaterThanOrEqual(before.totalCents)
    },
    { arbitrary: { runs: 150, seed: 20260405 } }
  )
})

const FlowIntentSchema = Schema.TaggedStruct("Dispatch", {
  cartId: Schema.Literals(["cart-101", "cart-102", "cart-204", "cart-309"])
})
const FlowDraftSchema = Schema.Struct({
  note: Schema.String.pipe(Schema.check(Schema.isMaxLength(16)))
})
const FlowResultSchema = Schema.Struct({
  batchId: Schema.String.pipe(Schema.check(Schema.isMaxLength(16)))
})
const FlowErrorSchema = Schema.Struct({
  code: Schema.Literals(["CONFLICT", "EXPIRED", "TIMEOUT"])
})
const FlowProgressSchema = Schema.Struct({
  completed: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 4 }))),
  total: Schema.Literal(4),
  stepKey: Schema.Literals(["validate", "reserve", "print", "erp"])
})

const DefaultFlow = CommandFlow.makeCommandFlow({
  intent: FlowIntentSchema,
  draft: FlowDraftSchema,
  progress: FlowProgressSchema,
  result: FlowResultSchema,
  error: FlowErrorSchema
})

const PreservedPromptFlow = CommandFlow.makeCommandFlow({
  intent: FlowIntentSchema,
  draft: FlowDraftSchema,
  progress: FlowProgressSchema,
  result: FlowResultSchema,
  error: FlowErrorSchema,
  preservePromptOnRestore: true
})

const FlowActionSchema = Schema.Union([
  Schema.TaggedStruct("OpenPrompt", { intent: FlowIntentSchema, draft: FlowDraftSchema }),
  Schema.TaggedStruct("UpdateDraft", { note: Schema.String.pipe(Schema.check(Schema.isMaxLength(16))) }),
  Schema.TaggedStruct("CancelPrompt", {}),
  Schema.TaggedStruct("Start", { intent: FlowIntentSchema, progress: Schema.NullOr(FlowProgressSchema) }),
  Schema.TaggedStruct("StartFromPrompt", { progress: Schema.NullOr(FlowProgressSchema) }),
  Schema.TaggedStruct("Progressed", { progress: FlowProgressSchema }),
  Schema.TaggedStruct("Succeeded", { intent: FlowIntentSchema, result: FlowResultSchema }),
  Schema.TaggedStruct("Failed", {
    intent: FlowIntentSchema,
    error: FlowErrorSchema,
    draft: Schema.NullOr(FlowDraftSchema)
  }),
  Schema.TaggedStruct("CancelRunning", {}),
  Schema.TaggedStruct("Dismiss", {}),
  Schema.TaggedStruct("Restore", {})
])

type FlowAction = typeof FlowActionSchema.Type

type TestFlowState = CommandFlow.CommandFlowState<
  typeof FlowIntentSchema.Type,
  typeof FlowDraftSchema.Type,
  typeof FlowProgressSchema.Type,
  typeof FlowResultSchema.Type,
  typeof FlowErrorSchema.Type
>

const applyFlowAction = (flow: TestFlowState, action: FlowAction) => {
  switch (action._tag) {
    case "OpenPrompt":
      return DefaultFlow.openPrompt(action.intent, action.draft)
    case "UpdateDraft":
      return DefaultFlow.updateDraft(flow, () => ({ note: action.note }))
    case "CancelPrompt":
      return DefaultFlow.cancelPrompt(flow)
    case "Start":
      return DefaultFlow.start(flow, action.intent, action.progress)
    case "StartFromPrompt":
      return DefaultFlow.startFromPrompt(flow, action.progress)
    case "Progressed":
      return DefaultFlow.progressed(flow, action.progress)
    case "Succeeded":
      return DefaultFlow.succeeded(action.intent, action.result)
    case "Failed":
      return DefaultFlow.failed(flow, {
        intent: action.intent,
        error: action.error,
        draft: action.draft
      })
    case "CancelRunning":
      return DefaultFlow.cancelRunning(flow)
    case "Dismiss":
      return DefaultFlow.dismiss()
    case "Restore":
      return DefaultFlow.restore(flow)
  }
}

describe("CommandFlow.makeCommandFlow properties", () => {
  it.prop(
    "restore is idempotent, never leaves Running, and clears Prompting unless preservePromptOnRestore is true",
    [Arbitrary.schema(DefaultFlow.State)],
    ([state]) => {
      const restoredDefault = DefaultFlow.restore(state)
      expect(DefaultFlow.restore(restoredDefault)).toEqual(restoredDefault)
      expect(DefaultFlow.isRunning(restoredDefault)).toBe(false)
      expect(DefaultFlow.isPrompting(restoredDefault)).toBe(false)
      expect(restoredDefault._tag).not.toBe("Running")
      expect(restoredDefault._tag).not.toBe("Prompting")

      const restoredPreserved = PreservedPromptFlow.restore(state)
      expect(PreservedPromptFlow.restore(restoredPreserved)).toEqual(restoredPreserved)
      expect(PreservedPromptFlow.isRunning(restoredPreserved)).toBe(false)
      if (state._tag === "Prompting") {
        expect(restoredPreserved).toEqual(state)
      }
    },
    { arbitrary: { runs: 150, seed: 20260406 } }
  )

  it.effect.prop(
    "attempt stays >= 1 and monotonically increases on start / preserves on failed across arbitrary transition traces",
    [Arbitrary.array(Arbitrary.schema(FlowActionSchema), { minLength: 1, maxLength: 25 })],
    ([actions]) =>
      Effect.sync(() => {
        let state: TestFlowState = DefaultFlow.idle
        for (const action of actions) {
          const prevAttempt = state._tag === "Running" || state._tag === "Failed" ? state.attempt : 0
          const next = applyFlowAction(state, action)

          if (next._tag === "Running" || next._tag === "Failed") {
            expect(next.attempt).toBeGreaterThanOrEqual(1)
          }
          if (action._tag === "Start" && next._tag === "Running") {
            expect(next.attempt).toBe(prevAttempt + 1)
            expect(next.attempt).toBeGreaterThan(prevAttempt)
          }
          if (action._tag === "Failed" && next._tag === "Failed") {
            expect(next.attempt).toBe(Math.max(1, prevAttempt))
            expect(next.attempt).toBeGreaterThanOrEqual(prevAttempt)
          }

          state = next
        }
      }),
    { arbitrary: { runs: 120, seed: 20260407 } }
  )
})

const AsyncResultSpecSchema = Schema.Union([
  Schema.TaggedStruct("Initial", { waiting: Schema.Boolean }),
  Schema.TaggedStruct("Success", {
    value: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: -1000, maximum: 1000 }))),
    waiting: Schema.Boolean
  }),
  Schema.TaggedStruct("FailureNoPrev", {
    error: Schema.String.pipe(Schema.check(Schema.isMaxLength(20))),
    waiting: Schema.Boolean
  }),
  Schema.TaggedStruct("FailureWithPrev", {
    error: Schema.String.pipe(Schema.check(Schema.isMaxLength(20))),
    prevValue: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: -1000, maximum: 1000 }))),
    waiting: Schema.Boolean
  })
])

describe("QueryResult.read properties", () => {
  it.prop(
    "exhaustively partitions all AsyncResult constructors while preserving waiting and previousSuccess",
    [Arbitrary.schema(AsyncResultSpecSchema)],
    ([spec]) => {
      let result: AsyncResult.AsyncResult<number, string>
      let expectedCause: Cause.Cause<string> | undefined

      switch (spec._tag) {
        case "Initial":
          result = AsyncResult.initial<number, string>(spec.waiting)
          break
        case "Success":
          result = AsyncResult.success<number, string>(spec.value, { waiting: spec.waiting })
          break
        case "FailureNoPrev":
          expectedCause = Cause.fail(spec.error)
          result = AsyncResult.failure<number, string>(expectedCause, {
            waiting: spec.waiting,
            previousSuccess: Option.none()
          })
          break
        case "FailureWithPrev":
          expectedCause = Cause.fail(spec.error)
          result = AsyncResult.failure<number, string>(expectedCause, {
            waiting: spec.waiting,
            previousSuccess: Option.some(AsyncResult.success<number, string>(spec.prevValue))
          })
          break
      }

      const state = QueryResult.read(result)

      const matchedGuards = [
        QueryResult.isInitial(state),
        QueryResult.isFailure(state),
        QueryResult.isReady(state)
      ].filter(Boolean)
      expect(matchedGuards).toHaveLength(1)
      expect(state.waiting).toBe(spec.waiting)

      switch (spec._tag) {
        case "Initial":
          expect(QueryResult.isInitial(state)).toBe(true)
          break
        case "Success":
          expect(QueryResult.isReady(state)).toBe(true)
          if (QueryResult.isReady(state)) {
            expect(state.data).toBe(spec.value)
            expect(state.refreshFailure).toBeUndefined()
          }
          break
        case "FailureNoPrev":
          expect(QueryResult.isFailure(state)).toBe(true)
          if (QueryResult.isFailure(state)) {
            expect(state.cause).toBe(expectedCause)
          }
          break
        case "FailureWithPrev":
          expect(QueryResult.isReady(state)).toBe(true)
          if (QueryResult.isReady(state)) {
            expect(state.data).toBe(spec.prevValue)
            expect(state.refreshFailure).toBe(expectedCause)
          }
          break
      }
    },
    { arbitrary: { runs: 150, seed: 20260408 } }
  )
})
