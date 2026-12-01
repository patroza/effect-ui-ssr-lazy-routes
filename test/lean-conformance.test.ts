import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import * as QueryResult from "../src/design/queryResult.ts"
import * as SchemaForm from "../src/form/SchemaForm.ts"
import * as WarehouseStore from "../src/server/services/WarehouseStore.ts"
import * as Warehouse from "../src/warehouse/domain/Warehouse.ts"
import * as CommandFlow from "../src/workflow/CommandFlow.ts"

const CommandFlowActionSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("openPrompt"), intent: Schema.String, draft: Schema.String }),
  Schema.Struct({ op: Schema.Literal("updateDraft"), draft: Schema.String }),
  Schema.Struct({ op: Schema.Literal("cancelPrompt") }),
  Schema.Struct({ op: Schema.Literal("start"), intent: Schema.String, progress: Schema.NullOr(Schema.String) }),
  Schema.Struct({ op: Schema.Literal("startFromPrompt"), progress: Schema.NullOr(Schema.String) }),
  Schema.Struct({ op: Schema.Literal("progressed"), progress: Schema.String }),
  Schema.Struct({ op: Schema.Literal("succeeded"), intent: Schema.String, result: Schema.String }),
  Schema.Struct({
    op: Schema.Literal("failed"),
    intent: Schema.String,
    error: Schema.String,
    draft: Schema.NullOr(Schema.String)
  }),
  Schema.Struct({ op: Schema.Literal("cancelRunning") }),
  Schema.Struct({ op: Schema.Literal("dismiss") }),
  Schema.Struct({ op: Schema.Literal("restore") })
])

const CommandFlowExpectedSchema = Schema.Union([
  Schema.TaggedStruct("Idle", {}),
  Schema.TaggedStruct("Prompting", { intent: Schema.String, draft: Schema.String }),
  Schema.TaggedStruct("Running", {
    intent: Schema.String,
    attempt: Schema.Finite,
    progress: Schema.NullOr(Schema.String)
  }),
  Schema.TaggedStruct("Succeeded", { intent: Schema.String, result: Schema.String }),
  Schema.TaggedStruct("Failed", {
    intent: Schema.String,
    draft: Schema.NullOr(Schema.String),
    error: Schema.String,
    attempt: Schema.Finite
  })
])

const CommandFlowTraceSchema = Schema.Struct({
  name: Schema.String,
  preservePromptOnRestore: Schema.Boolean,
  steps: Schema.Array(
    Schema.Struct({
      action: CommandFlowActionSchema,
      expected: CommandFlowExpectedSchema,
      isRunning: Schema.Boolean,
      isPrompting: Schema.Boolean
    })
  )
})

const QueryResultVectorSchema = Schema.Struct({
  name: Schema.String,
  input: Schema.Union([
    Schema.TaggedStruct("Initial", { waiting: Schema.Boolean }),
    Schema.TaggedStruct("Success", { value: Schema.String, waiting: Schema.Boolean }),
    Schema.TaggedStruct("Failure", {
      cause: Schema.String,
      waiting: Schema.Boolean,
      previousSuccess: Schema.NullOr(Schema.String)
    })
  ]),
  expected: Schema.Struct({
    _tag: Schema.Literals(["Initial", "Failure", "Ready"]),
    waiting: Schema.Boolean,
    data: Schema.NullOr(Schema.String),
    hasRefreshFailure: Schema.Boolean,
    isInitial: Schema.Boolean,
    isFailure: Schema.Boolean,
    isReady: Schema.Boolean,
    ssrStatus: Schema.Finite
  })
})

const SchemaFormSnapshotSchema = Schema.Struct({
  edited: Schema.Array(Schema.String),
  touched: Schema.Array(Schema.String),
  serverErrors: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      messages: Schema.Array(Schema.String)
    })
  )
})

const SchemaFormOpSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("update"), path: Schema.String }),
  Schema.Struct({ op: Schema.Literal("removeArrayItem"), arrayPath: Schema.String, index: Schema.Finite }),
  Schema.Struct({
    op: Schema.Literal("moveArrayItem"),
    arrayPath: Schema.String,
    fromIndex: Schema.Finite,
    toIndex: Schema.Finite
  })
])

const SchemaFormVectorSchema = Schema.Struct({
  name: Schema.String,
  initial: SchemaFormSnapshotSchema,
  ops: Schema.Array(SchemaFormOpSchema),
  expected: SchemaFormSnapshotSchema
})

const WarehouseCommandSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("unblockCart"),
    cartId: Schema.String,
    simulateConflict: Schema.Boolean,
    simulateExpired: Schema.Boolean
  }),
  Schema.Struct({
    op: Schema.Literal("blockCart"),
    cartId: Schema.String,
    reason: Warehouse.BlockReason,
    note: Schema.String,
    simulateExpired: Schema.Boolean
  }),
  Schema.Struct({
    op: Schema.Literal("preflightReleaseCart"),
    cartId: Schema.String,
    simulateExpired: Schema.Boolean
  }),
  Schema.Struct({
    op: Schema.Literal("releaseCart"),
    cartId: Schema.String,
    simulateExpired: Schema.Boolean
  }),
  Schema.Struct({
    op: Schema.Literal("preflightDispatchCart"),
    cartId: Schema.String,
    simulateConflict: Schema.Boolean,
    simulateExpired: Schema.Boolean
  }),
  Schema.Struct({
    op: Schema.Literal("dispatchCartStep"),
    cartId: Schema.String,
    step: Warehouse.DispatchStepKey,
    auditNote: Schema.String,
    simulateExpired: Schema.Boolean
  })
])

const WarehouseExpectedErrorSchema = Schema.Union([
  Schema.TaggedStruct("SessionExpiredError", { action: Schema.String }),
  Schema.TaggedStruct("ApiError", { message: Schema.String }),
  Schema.TaggedStruct("ResourceCheckoutConflictError", {
    reason: Schema.Literals(["spot-has-cart", "resource-in-use"]),
    resourceType: Schema.Literals(["cart", "packing-station"]),
    resourceName: Schema.String
  }),
  Schema.TaggedStruct("CartInUseError", { cartCode: Schema.String, station: Schema.String })
])

const WarehouseExpectedValueSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("cart"), cart: Warehouse.WarehouseCart }),
  Schema.Struct({
    kind: Schema.Literal("preflightRelease"),
    cartId: Schema.String,
    cartCode: Schema.String,
    pickCount: Schema.Finite
  }),
  Schema.Struct({ kind: Schema.Literal("released"), cart: Warehouse.WarehouseCart, clearedPicks: Schema.Finite }),
  Schema.Struct({
    kind: Schema.Literal("preflightDispatch"),
    cartId: Schema.String,
    cartCode: Schema.String,
    pickCount: Schema.Finite,
    valueCents: Schema.Finite,
    warningCount: Schema.Finite
  }),
  Schema.Struct({
    kind: Schema.Literal("dispatchStep"),
    step: Warehouse.DispatchStepKey,
    completed: Schema.Finite,
    total: Schema.Finite,
    batchId: Schema.NullOr(Schema.String)
  })
])

const WarehouseTraceSchema = Schema.Struct({
  name: Schema.String,
  steps: Schema.Array(
    Schema.Struct({
      command: WarehouseCommandSchema,
      outcome: Schema.Union([
        Schema.Struct({ ok: Schema.Literal(true), value: WarehouseExpectedValueSchema }),
        Schema.Struct({ ok: Schema.Literal(false), error: WarehouseExpectedErrorSchema })
      ])
    })
  ),
  finalCarts: Schema.Array(Warehouse.WarehouseCart)
})

const ConformanceVectorsSchema = Schema.Struct({
  leanToolchain: Schema.String,
  commandFlow: Schema.Array(CommandFlowTraceSchema),
  queryResult: Schema.Array(QueryResultVectorSchema),
  schemaFormPaths: Schema.Array(SchemaFormVectorSchema),
  warehouseStore: Schema.Array(WarehouseTraceSchema)
})

const decodeConformanceVectors = Schema.decodeUnknownSync(Schema.fromJsonString(ConformanceVectorsSchema))

const vectors = decodeConformanceVectors(
  readFileSync(join(process.cwd(), "verification/lean/conformance-vectors.json"), "utf8")
)

const defaultFlow = CommandFlow.makeCommandFlow({
  intent: Schema.String,
  draft: Schema.String,
  progress: Schema.String,
  result: Schema.String,
  error: Schema.String
})

const preservedPromptFlow = CommandFlow.makeCommandFlow({
  intent: Schema.String,
  draft: Schema.String,
  progress: Schema.String,
  result: Schema.String,
  error: Schema.String,
  preservePromptOnRestore: true
})

const FormValuesSchema = Schema.Struct({
  projectCode: Schema.String,
  item: Schema.Struct({ sku: Schema.String }),
  items: Schema.Array(Schema.Struct({ sku: Schema.String, quantity: Schema.Finite }))
})

const testSchemaForm = SchemaForm.make<typeof FormValuesSchema, typeof FormValuesSchema, string>({
  valueSchema: FormValuesSchema,
  formSchema: FormValuesSchema
})

const initialFormValues: typeof FormValuesSchema.Type = {
  projectCode: "init",
  item: { sku: "ITEM-0" },
  items: [
    { sku: "A", quantity: 1 },
    { sku: "B", quantity: 2 },
    { sku: "C", quantity: 3 },
    { sku: "D", quantity: 4 }
  ]
}

const serverErrorsToRecord = (
  entries: ReadonlyArray<{ readonly path: string; readonly messages: ReadonlyArray<string> }>
): Readonly<Record<string, ReadonlyArray<string>>> =>
  Object.fromEntries(entries.map((entry) => [entry.path, [...entry.messages]]))

type WarehouseCommand = typeof WarehouseCommandSchema.Type
type WarehouseValue = typeof WarehouseExpectedValueSchema.Type
type WarehouseExpectedError = typeof WarehouseExpectedErrorSchema.Type

const executeWarehouseCommand = (
  store: typeof WarehouseStore.WarehouseStore.Service,
  command: WarehouseCommand
): Effect.Effect<Exit.Exit<WarehouseValue, Warehouse.WarehouseDomainError>> => {
  switch (command.op) {
    case "unblockCart":
      return Effect.exit(
        store
          .unblockCart(
            {
              cartId: command.cartId,
              simulateConflict: command.simulateConflict,
              simulateExpired: command.simulateExpired
            },
            "en"
          )
          .pipe(Effect.map((cart): WarehouseValue => ({ kind: "cart", cart })))
      )
    case "blockCart":
      return Effect.exit(
        store
          .blockCart(
            {
              cartId: command.cartId,
              reason: command.reason,
              note: command.note,
              simulateExpired: command.simulateExpired
            },
            "en"
          )
          .pipe(Effect.map((cart): WarehouseValue => ({ kind: "cart", cart })))
      )
    case "preflightReleaseCart":
      return Effect.exit(
        store
          .preflightReleaseCart(
            {
              cartId: command.cartId,
              simulateExpired: command.simulateExpired
            },
            "en"
          )
          .pipe(Effect.map((res): WarehouseValue => ({ kind: "preflightRelease", ...res })))
      )
    case "releaseCart":
      return Effect.exit(
        store
          .releaseCart(
            {
              cartId: command.cartId,
              simulateExpired: command.simulateExpired
            },
            "en"
          )
          .pipe(Effect.map((res): WarehouseValue => ({ kind: "released", ...res })))
      )
    case "preflightDispatchCart":
      return Effect.exit(
        store
          .preflightDispatchCart(
            {
              cartId: command.cartId,
              simulateConflict: command.simulateConflict,
              simulateExpired: command.simulateExpired
            },
            "en"
          )
          .pipe(Effect.map((res): WarehouseValue => ({ kind: "preflightDispatch", ...res })))
      )
    case "dispatchCartStep":
      return Effect.exit(
        store
          .dispatchCartStep(
            {
              cartId: command.cartId,
              step: command.step,
              auditNote: command.auditNote,
              simulateExpired: command.simulateExpired
            },
            "en"
          )
          .pipe(Effect.map((res): WarehouseValue => ({ kind: "dispatchStep", ...res })))
      )
  }
}

const assertWarehouseError = (actual: Warehouse.WarehouseDomainError, expected: WarehouseExpectedError): void => {
  expect(actual._tag).toBe(expected._tag)
  switch (expected._tag) {
    case "SessionExpiredError":
      if (actual._tag === "SessionExpiredError") {
        expect(actual.action).toBe(expected.action)
      }
      break
    case "ApiError":
      if (actual._tag === "ApiError") {
        expect(actual.message).toBe(expected.message)
      }
      break
    case "ResourceCheckoutConflictError":
      if (actual._tag === "ResourceCheckoutConflictError") {
        expect(actual.reason).toBe(expected.reason)
        expect(actual.resourceType).toBe(expected.resourceType)
        expect(actual.resourceName).toBe(expected.resourceName)
      }
      break
    case "CartInUseError":
      if (actual._tag === "CartInUseError") {
        expect(actual.cartCode).toBe(expected.cartCode)
        expect(actual.station).toBe(expected.station)
      }
      break
  }
}

describe("Lean 4 conformance vectors", () => {
  it("pins the expected Lean toolchain in conformance-vectors.json", () => {
    expect(vectors.leanToolchain).toBe("leanprover/lean4:v4.36.0")
  })

  it.each([...vectors.commandFlow])("CommandFlow matches Lean trace: $name", (trace) => {
    const flow = trace.preservePromptOnRestore ? preservedPromptFlow : defaultFlow
    let state: CommandFlow.CommandFlowState<string, string, string, string, string> = flow.idle

    for (const step of trace.steps) {
      const { action } = step
      switch (action.op) {
        case "openPrompt":
          state = flow.openPrompt(action.intent, action.draft)
          break
        case "updateDraft":
          state = flow.updateDraft(state, () => action.draft)
          break
        case "cancelPrompt":
          state = flow.cancelPrompt(state)
          break
        case "start":
          state = flow.start(state, action.intent, action.progress)
          break
        case "startFromPrompt":
          state = flow.startFromPrompt(state, action.progress)
          break
        case "progressed":
          state = flow.progressed(state, action.progress)
          break
        case "succeeded":
          state = flow.succeeded(action.intent, action.result)
          break
        case "failed":
          state = flow.failed(state, {
            intent: action.intent,
            error: action.error,
            draft: action.draft === null ? undefined : action.draft
          })
          break
        case "cancelRunning":
          state = flow.cancelRunning(state)
          break
        case "dismiss":
          state = flow.dismiss()
          break
        case "restore":
          state = flow.restore(state)
          break
      }

      expect(state).toEqual(step.expected)
      expect(flow.isRunning(state)).toBe(step.isRunning)
      expect(flow.isPrompting(state)).toBe(step.isPrompting)
    }
  })

  it.each([...vectors.queryResult])("QueryResult matches Lean model: $name", ({ input, expected }) => {
    let result: AsyncResult.AsyncResult<string, string>
    switch (input._tag) {
      case "Initial":
        result = AsyncResult.initial<string, string>(input.waiting)
        break
      case "Success":
        result = AsyncResult.success<string, string>(input.value, { waiting: input.waiting })
        break
      case "Failure":
        result = AsyncResult.fail<string, string>(input.cause, {
          waiting: input.waiting,
          previousSuccess:
            input.previousSuccess === null ? Option.none() : Option.some(AsyncResult.success(input.previousSuccess))
        })
        break
    }

    const state = QueryResult.read(result)
    expect(state._tag).toBe(expected._tag)
    expect(state.waiting).toBe(expected.waiting)
    expect(QueryResult.isInitial(state)).toBe(expected.isInitial)
    expect(QueryResult.isFailure(state)).toBe(expected.isFailure)
    expect(QueryResult.isReady(state)).toBe(expected.isReady)
    expect(QueryResult.isFailure(state) ? 503 : 200).toBe(expected.ssrStatus)
    if (QueryResult.isReady(state)) {
      expect(state.data).toBe(expected.data)
      expect(state.refreshFailure !== undefined).toBe(expected.hasRefreshFailure)
    } else {
      expect(expected.data).toBeNull()
      expect(expected.hasRefreshFailure).toBe(false)
    }
  })

  it.each([...vectors.schemaFormPaths])("SchemaForm path reindexing matches Lean model: $name", (vector) => {
    let state: SchemaForm.FormState<typeof FormValuesSchema.Type> = {
      ...testSchemaForm.init(initialFormValues),
      edited: [...vector.initial.edited],
      touched: [...vector.initial.touched],
      serverErrors: serverErrorsToRecord(vector.initial.serverErrors)
    }

    for (const op of vector.ops) {
      switch (op.op) {
        case "update":
          state = testSchemaForm.update(state, op.path, (values) => values)
          break
        case "removeArrayItem":
          state = testSchemaForm.removeArrayItem(state, op.arrayPath, op.index, (values) => values)
          break
        case "moveArrayItem":
          state = testSchemaForm.moveArrayItem(state, op.arrayPath, op.fromIndex, op.toIndex, (values) => values)
          break
      }
    }

    expect(state.edited).toEqual(vector.expected.edited)
    expect(state.touched).toEqual(vector.expected.touched)
    expect(state.serverErrors).toEqual(serverErrorsToRecord(vector.expected.serverErrors))
  })

  it.effect.each(vectors.warehouseStore)("WarehouseStore matches Lean trace: $name", (trace) =>
    Effect.gen(function* () {
      const store = yield* WarehouseStore.WarehouseStore

      for (const step of trace.steps) {
        const exit = yield* executeWarehouseCommand(store, step.command)
        if (step.outcome.ok) {
          expect(Exit.isSuccess(exit)).toBe(true)
          if (Exit.isSuccess(exit)) {
            expect(exit.value).toEqual(step.outcome.value)
          }
        } else {
          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) {
            const reason = exit.cause.reasons[0]
            expect(reason?._tag).toBe("Fail")
            if (reason?._tag === "Fail") {
              assertWarehouseError(reason.error, step.outcome.error)
            }
          }
        }
      }

      const finalCarts = yield* store.listCarts("en")
      expect(finalCarts).toEqual(trace.finalCarts)
    }).pipe(Effect.provide(WarehouseStore.WarehouseStore.layer))
  )
})
