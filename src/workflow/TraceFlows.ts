import { Command, Component, type Query, type View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"

/**
 * Declarative rule describing one multi-command trace flow managed by {@link withTraceFlows}.
 *
 * - `captureOn`: predicate on an inner message deciding when to capture the emitting Command's
 *   `SpanContext` under `key`.
 * - `continueCommands`: Commands whose issued runs should inherit the captured span as their
 *   `parentSpan` via `Command.withParentSpan`.
 * - `isActive`: predicate on the post-update inner `Model`; once `false`, the hidden span for
 *   `key` is automatically pruned so cancel, close, success, and error paths never leak stale spans.
 */
export interface TraceFlowRule<Model, Msg> {
  readonly key: string
  readonly captureOn: (message: Msg) => boolean
  readonly continueCommands: ReadonlyArray<Command.Definition.Any>
  readonly isActive: (model: Model) => boolean
}

type CapturedMsg<Msg> = {
  readonly _tag: "__TraceFlowCaptured"
  readonly inner: Msg
  readonly span: Command.SpanContext
}

type OuterModelOf<Model> = {
  readonly state: Model
  readonly spans: { readonly [key: string]: Command.SpanContext }
}

type NonSelfSharedRead =
  | Component.Shared.Owner
  | {
      readonly owner: Component.Shared.Owner
      readonly optional?: boolean | undefined
      readonly report?: unknown
      readonly onChange?: unknown
    }

type NonSelfSharedReads = { readonly [name: string]: NonSelfSharedRead }

type QuerySpecMap<Model, Props, Q extends { readonly [name: string]: Query.Query.Any }> = {
  readonly [K in keyof Q]: {
    readonly query: Q[K]
    readonly args: ($: { readonly model: OuterModelOf<Model>; readonly props: Props }) => Query.Query.Args<Q[K]>
  }
}

type QueryEntriesOf<Q extends { readonly [name: string]: Query.Query.Any }> = {
  readonly [K in keyof Q]: Component.QueryOne<Q[K]>
}

type OptionalSharedOf<SR> = {
  readonly [K in keyof SR]: SR[K] extends { readonly owner: infer O; readonly optional: true }
    ? Component.Shared.Of<O>
    : never
}[keyof SR]

interface TraceableSpec<
  Name extends string,
  Props,
  Model,
  Msg,
  Events,
  InnerL,
  InnerSR,
  UI extends Model | Component.InitStep<Model, Msg, Events, unknown>,
  U extends Model | Component.Step<Model, Msg, Events, unknown, InnerL>
> {
  readonly name: Name
  readonly props: Schema.Codec<Props, unknown>
  readonly model: Schema.Codec<Model, unknown>
  readonly message: Schema.Codec<Msg, unknown>
  readonly events: Schema.Codec<Events, unknown>
  readonly restore: false | ((model: Model, props: Props) => Model) | undefined
  readonly make: (options: {
    readonly init: ($: Component.Init<Model, Msg, Events, Props>) => UI
    readonly update: ($: Component.Update<Model, Msg, Events, Props, InnerL, Msg, InnerSR>, msg: Msg) => U
    readonly view: (
      h: Component.ViewHelper<Model, Props, Msg, Html.Elements, InnerL, never, InnerSR>,
      model: Model
    ) => View.Node<Msg>
  }) => Component.Component<
    Name,
    Props,
    Model,
    Msg,
    Events,
    | Exclude<Component.StepRequirements<UI | U>, OptionalSharedOf<InnerSR> | Command.FrameworkService>
    | Component.QueryServices<InnerL>
    | Component.SharedRequirements<InnerSR>,
    Html.Elements,
    InnerL
  >
}

interface OuterSpecLike<
  Name extends string,
  Props,
  Model,
  Msg,
  Events,
  Q extends { readonly [name: string]: Query.Query.Any },
  SR extends NonSelfSharedReads
> {
  readonly make: <
    UI extends OuterModelOf<Model> | Component.InitStep<OuterModelOf<Model>, Msg | CapturedMsg<Msg>, Events, unknown>,
    U extends
      | OuterModelOf<Model>
      | Component.Step<OuterModelOf<Model>, Msg | CapturedMsg<Msg>, Events, unknown, QueryEntriesOf<Q>>,
    UV extends View.Content<Msg | CapturedMsg<Msg>, unknown>
  >(options: {
    readonly init: ($: Component.Init<OuterModelOf<Model>, Msg | CapturedMsg<Msg>, Events, Props>) => UI
    readonly update: (
      $: Component.Update<
        OuterModelOf<Model>,
        Msg | CapturedMsg<Msg>,
        Events,
        Props,
        QueryEntriesOf<Q>,
        Msg | CapturedMsg<Msg>,
        SR
      >,
      msg: Msg | CapturedMsg<Msg>
    ) => U
    readonly view: (
      h: Component.ViewHelper<
        OuterModelOf<Model>,
        Props,
        Msg | CapturedMsg<Msg>,
        Html.Elements,
        QueryEntriesOf<Q>,
        never,
        SR
      >,
      model: OuterModelOf<Model>
    ) => UV
  }) => Component.Component<
    Name,
    Props,
    OuterModelOf<Model>,
    Msg | CapturedMsg<Msg>,
    Events,
    Exclude<
      | Exclude<Component.StepRequirements<UI | U>, OptionalSharedOf<SR>>
      | View.Requirements<UV>
      | Component.QueryServices<QueryEntriesOf<Q>>
      | Component.SharedRequirements<SR>,
      Command.FrameworkService
    >,
    Html.Elements,
    QueryEntriesOf<Q>
  >
}

function makeOuterSpec<
  Name extends string,
  Props,
  Model,
  Msg,
  Events,
  Q extends { readonly [name: string]: Query.Query.Any },
  SR extends NonSelfSharedReads
>(options: {
  readonly name: Name
  readonly props: Schema.Codec<Props, unknown>
  readonly model: Schema.Codec<OuterModelOf<Model>, unknown>
  readonly message: Schema.Codec<Msg | CapturedMsg<Msg>, unknown>
  readonly events: Schema.Codec<Events, unknown>
  readonly reads: SR | undefined
  readonly queries: QuerySpecMap<Model, Props, Q> | undefined
  readonly restore: false | ((model: OuterModelOf<Model>, props: Props) => OuterModelOf<Model>)
}): OuterSpecLike<Name, Props, Model, Msg, Events, Q, SR>
function makeOuterSpec(options: {
  readonly name: string
  readonly props: Schema.Codec<unknown, unknown>
  readonly model: Schema.Codec<OuterModelOf<unknown>, unknown>
  readonly message: Schema.Codec<unknown, unknown>
  readonly events: Schema.Codec<unknown, unknown>
  readonly reads: NonSelfSharedReads | undefined
  readonly queries: QuerySpecMap<unknown, unknown, Record<string, Query.Query.Any>> | undefined
  readonly restore: false | ((model: OuterModelOf<unknown>, props: unknown) => OuterModelOf<unknown>)
}) {
  return Html.component<
    string,
    OuterModelOf<unknown>,
    unknown,
    unknown,
    unknown,
    Record<string, Query.Query.Any>,
    Record<string, unknown>,
    QueryEntriesOf<Record<string, Query.Query.Any>>,
    never,
    never,
    NonSelfSharedReads
  >({
    name: options.name,
    props: options.props,
    model: options.model,
    message: options.message,
    events: options.events,
    ...(options.reads === undefined ? {} : { reads: options.reads }),
    ...(options.queries === undefined ? {} : { queries: options.queries }),
    restore: options.restore
  })
}

const isEffectCommand = <Msg, R>(cmd: Command.Command<Msg, R>): cmd is Command.Issued<Msg, R, unknown, "Effect"> =>
  cmd._tag === "Effect"

const isStreamCommand = <Msg, R>(cmd: Command.Command<Msg, R>): cmd is Command.Issued<Msg, R, unknown, "Stream"> =>
  cmd._tag === "Stream"

const resolveParentSpan = <Model, Msg>(
  commandName: string,
  spans: Readonly<Record<string, Command.SpanContext>>,
  justCapturedKeys: ReadonlyArray<string>,
  flows: ReadonlyArray<TraceFlowRule<Model, Msg>>
): Command.SpanContext | undefined => {
  for (const key of justCapturedKeys) {
    const rule = flows.find((entry) => entry.key === key)
    if (rule === undefined) continue
    if (rule.continueCommands.some((def) => Command.nameOf(def) === commandName)) {
      const span = spans[key]
      if (span !== undefined) return span
    }
  }
  for (const rule of flows) {
    if (rule.continueCommands.some((def) => Command.nameOf(def) === commandName)) {
      const span = spans[rule.key]
      if (span !== undefined) return span
    }
  }
  return undefined
}

type SendMessageOf<O> = unknown extends Component.Shared.Receives<O> ? never : Component.Shared.Receives<O>

interface SendMatcher<O extends Component.Shared.Owner> {
  readonly owner: O
  readonly isMessage: (u: unknown) => u is SendMessageOf<O>
}

const forwardSend = <M, Msg, E, R, L, O extends Component.Shared.Owner>(
  step: Component.Step<M, Msg, E, R, L>,
  send: Component.Send,
  matchers: ReadonlyArray<SendMatcher<O>>
) => {
  for (const matcher of matchers) {
    if (send.owner === matcher.owner && matcher.isMessage(send.message)) {
      return step.send(matcher.owner, send.message)
    }
  }
  return step
}

function compileSendMatcher<O extends Component.Shared.Owner>(owner: O): SendMatcher<O>
function compileSendMatcher(owner: Component.Shared.Owner): {
  readonly owner: Component.Shared.Owner
  readonly isMessage: (u: unknown) => boolean
} {
  const receives = owner.receives
  return {
    owner,
    isMessage: Schema.is(receives)
  }
}

/**
 * Thin MVU component wrapper (Option 4) that hides `Command.SpanContext` capture,
 * `Command.withParentSpan` attachment, and automatic span pruning behind an outer wrapper
 * component so the inner `Model`, `Message`, `update`, and `view` stay 100% span-free.
 *
 * `view` receives live `h.queries` and `h.reads` directly from the outer component, while
 * `init` and `update` delegate to a hidden inner component created via `spec.make` (passing
 * `model`, `props`, and `outer$.reads`).
 */
export const withTraceFlows = <
  Name extends string,
  Props,
  Model,
  Msg,
  Events,
  InnerL,
  InnerSR extends NonSelfSharedReads,
  UI extends Model | Component.InitStep<Model, Msg, Events, unknown>,
  U extends Model | Component.Step<Model, Msg, Events, unknown, InnerL>,
  Q extends { readonly [name: string]: Query.Query.Any } = {},
  SR extends NonSelfSharedReads = {},
  SendOwner extends Component.Shared.Owner = never,
  UV extends View.Content<Msg | CapturedMsg<Msg>, unknown> = View.Node<Msg | CapturedMsg<Msg>>
>(options: {
  readonly spec: TraceableSpec<Name, Props, Model, Msg, Events, InnerL, InnerSR, UI, U>
  readonly init: ($: Component.Init<NoInfer<Model>, NoInfer<Msg>, NoInfer<Events>, NoInfer<Props>>) => UI
  readonly update: (
    $: Component.Update<
      NoInfer<Model>,
      NoInfer<Msg>,
      NoInfer<Events>,
      NoInfer<Props>,
      NoInfer<InnerL>,
      NoInfer<Msg>,
      NoInfer<InnerSR>
    >,
    msg: NoInfer<Msg>
  ) => U
  readonly reads?: SR | undefined
  readonly queries?: QuerySpecMap<NoInfer<Model>, NoInfer<Props>, Q> | undefined
  readonly sends?: ReadonlyArray<SendOwner> | undefined
  readonly flows: ReadonlyArray<TraceFlowRule<NoInfer<Model>, NoInfer<Msg>>>
  readonly view: (
    h: Component.ViewHelper<
      OuterModelOf<NoInfer<Model>>,
      NoInfer<Props>,
      NoInfer<Msg> | CapturedMsg<NoInfer<Msg>>,
      Html.Elements,
      QueryEntriesOf<Q>,
      never,
      SR
    >,
    model: NoInfer<Model>
  ) => UV
}) => {
  const { flows, init, queries, reads, sends, spec, update, view } = options

  const innerComponent = spec.make({
    init,
    update,
    view: (h) => h.text("")
  })

  const sendMatchers: ReadonlyArray<SendMatcher<SendOwner>> = sends?.map(compileSendMatcher) ?? []

  const TraceFlowCaptured = Schema.TaggedStruct("__TraceFlowCaptured", {
    inner: spec.message,
    span: Command.SpanContext
  })
  const isTraceFlowCaptured = Schema.is(TraceFlowCaptured)

  const OuterModel = Schema.Struct({
    state: spec.model,
    spans: Schema.Record(Schema.String, Command.SpanContext)
  })
  const OuterMessage = Schema.Union([spec.message, TraceFlowCaptured])
  type OuterMsg = typeof OuterMessage.Type

  const makeCaptured = (inner: Msg, span: Command.SpanContext): OuterMsg => ({
    _tag: "__TraceFlowCaptured",
    inner,
    span
  })

  const wrapCommand = <R>(
    cmd: Command.Command<Msg | Component.Noop, R>,
    parentSpan: Command.SpanContext | undefined
  ): Command.Command<OuterMsg | Component.Noop, R> => {
    const mapResult = (msg: Msg | Component.Noop, span: Command.SpanContext): OuterMsg | Component.Noop =>
      Component.isNoop(msg) ? msg : makeCaptured(msg, span)

    if (isEffectCommand(cmd)) {
      const withParent = parentSpan === undefined ? cmd : Command.withParentSpan(cmd, parentSpan)
      return Command.map(withParent, mapResult)
    }
    if (isStreamCommand(cmd)) {
      const withParent = parentSpan === undefined ? cmd : Command.withParentSpan(cmd, parentSpan)
      return Command.map(withParent, mapResult)
    }
    return cmd
  }

  const outerRestore =
    spec.restore === false
      ? false
      : (outer: OuterModelOf<Model>, props: Props): OuterModelOf<Model> => ({
          state: typeof spec.restore === "function" ? spec.restore(outer.state, props) : outer.state,
          spans: {}
        })

  const outerSpec = makeOuterSpec<Name, Props, Model, Msg, Events, Q, SR>({
    name: spec.name,
    props: spec.props,
    model: OuterModel,
    message: OuterMessage,
    events: spec.events,
    reads,
    queries,
    restore: outerRestore
  })

  return outerSpec.make({
    init: (outer$) => {
      const next = innerComponent.init(outer$.props)
      const wrapped = next.commands.map((cmd) => wrapCommand(cmd, undefined))
      const base = outer$.set({ state: next.model, spans: {} })
      const withCommands = wrapped.length > 0 ? base.run(...wrapped) : base
      return next.events.length > 0 ? withCommands.emit(...next.events) : withCommands
    },

    update: (outer$, outerMsg) => {
      let inner: Msg
      const workingSpans: Record<string, Command.SpanContext> = { ...outer$.model.spans }
      const justCapturedKeys: Array<string> = []

      if (isTraceFlowCaptured(outerMsg)) {
        inner = outerMsg.inner
        for (const rule of flows) {
          if (rule.captureOn(inner)) {
            workingSpans[rule.key] = outerMsg.span
            justCapturedKeys.push(rule.key)
          }
        }
      } else {
        inner = outerMsg
      }

      const next = innerComponent.update(outer$.model.state, inner, outer$.props, undefined, outer$.reads)

      const wrapped = next.commands.map((cmd) => {
        if (cmd._tag === "Interrupt") return cmd
        const parentSpan = resolveParentSpan(cmd.name, workingSpans, justCapturedKeys, flows)
        return wrapCommand(cmd, parentSpan)
      })

      const nextSpans: Record<string, Command.SpanContext> = {}
      for (const rule of flows) {
        const span = workingSpans[rule.key]
        if (span !== undefined && rule.isActive(next.model)) {
          nextSpans[rule.key] = span
        }
      }

      const base = outer$.set({ state: next.model, spans: nextSpans })
      const withCommands = wrapped.length > 0 ? base.run(...wrapped) : base
      const withEvents = next.events.length > 0 ? withCommands.emit(...next.events) : withCommands
      const withTransition =
        next.viewTransition === undefined ? withEvents : withEvents.viewTransition(next.viewTransition)

      const emittedSends = next.sends
      if (emittedSends === undefined || emittedSends.length === 0 || sendMatchers.length === 0) {
        return withTransition
      }

      const [firstSend, ...restSends] = emittedSends
      if (firstSend === undefined) return withTransition
      let step = forwardSend(withTransition, firstSend, sendMatchers)
      for (const send of restSends) {
        step = forwardSend(step, send, sendMatchers)
      }
      return step
    },

    view: (h, outerModel) => view(h, outerModel.state)
  })
}
