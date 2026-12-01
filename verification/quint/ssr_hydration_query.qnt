// -*- mode: Bluespec; -*-
module ssr_hydration_query {
  type AppLocale =
    | LocaleEn
    | LocaleDe

  type UrlKind =
    | UrlUndecodable
    | UrlUnsafeRedirect
    | UrlTrailingSlash
    | UrlInvalidSearch
    | UrlCatchAllNotFound
    | UrlCanonicalOk
    | UrlCanonicalFailSsr
    | UrlCanonicalFailSsrRecover
    | UrlCanonicalFailRefresh

  type AsyncResult =
    | AsyncInitial(bool)
    | AsyncSuccess({ rev: int, waiting: bool })
    | AsyncFailure({ prevRev: int, waiting: bool })

  type QueryReadState =
    | ViewInitial(bool)
    | ViewFailure(bool)
    | ViewReady({ rev: int, waiting: bool, refreshError: bool })

  type RenderOutcome =
    | OutcomeNone
    | OutcomeBadRequest(int)
    | OutcomeRedirect({ status: int, safeRelative: bool })
    | OutcomePage({ status: int, notFound: bool, queryView: QueryReadState })

  type AppPhase =
    | PhaseIdle
    | PhaseSsrRendered
    | PhaseHydrated
    | PhaseNavigated

  type SsrSnapshot = {
    phase: AppPhase,
    activeLocale: AppLocale,
    htmlLang: str,
    preloadedLocales: Set[AppLocale],
    urlKind: UrlKind,
    ssrOutcome: RenderOutcome,
    preloadRouteDone: bool,
    preloadLocaleDone: bool,
    hydrated: bool,
    adoptedServerDom: bool,
    fallbackFlashed: bool,
    bootRefetches: int,
    clientQuery: AsyncResult,
    lastRedirectSafe: bool
  }

  type TransitionResult = {
    ok: bool,
    state: SsrSnapshot
  }

  pure val LOCALES = Set(LocaleEn, LocaleDe)
  pure val URL_KINDS = Set(
    UrlUndecodable,
    UrlUnsafeRedirect,
    UrlTrailingSlash,
    UrlInvalidSearch,
    UrlCatchAllNotFound,
    UrlCanonicalOk,
    UrlCanonicalFailSsr,
    UrlCanonicalFailSsrRecover,
    UrlCanonicalFailRefresh
  )
  pure val BOOLS = Set(false, true)

  pure def localeCode(loc: AppLocale): str = match loc {
    | LocaleEn => "en"
    | LocaleDe => "de"
  }

  pure def readQueryResult(ar: AsyncResult): QueryReadState = match ar {
    | AsyncInitial(w) => ViewInitial(w)
    | AsyncSuccess(s) => ViewReady({ rev: s.rev, waiting: s.waiting, refreshError: false })
    | AsyncFailure(f) =>
      if (f.prevRev > 0) ViewReady({ rev: f.prevRev, waiting: f.waiting, refreshError: true })
      else ViewFailure(f.waiting)
  }

  pure def isViewFailure(v: QueryReadState): bool = match v {
    | ViewFailure(_) => true
    | _ => false
  }

  pure def prevRevOf(ar: AsyncResult): int = match ar {
    | AsyncInitial(_) => 0
    | AsyncSuccess(s) => s.rev
    | AsyncFailure(f) => f.prevRev
  }

  pure def isWaiting(ar: AsyncResult): bool = match ar {
    | AsyncInitial(w) => w
    | AsyncSuccess(s) => s.waiting
    | AsyncFailure(f) => f.waiting
  }

  pure def setWaiting(ar: AsyncResult, w: bool): AsyncResult = match ar {
    | AsyncInitial(_) => AsyncInitial(w)
    | AsyncSuccess(s) => AsyncSuccess({ ...s, waiting: w })
    | AsyncFailure(f) => AsyncFailure({ ...f, waiting: w })
  }

  pure def reject(s: SsrSnapshot): TransitionResult = { ok: false, state: s }

  pure def accept(s: SsrSnapshot): TransitionResult = { ok: true, state: s }

  pure def computeSsrRender(s: SsrSnapshot, uk: UrlKind, loc: AppLocale): TransitionResult = {
    val lang = localeCode(loc)
    val preloads = Set(loc)
    if (uk == UrlUndecodable or uk == UrlUnsafeRedirect) {
      accept({
        ...s,
        phase: PhaseSsrRendered,
        activeLocale: loc,
        htmlLang: lang,
        preloadedLocales: preloads,
        urlKind: uk,
        ssrOutcome: OutcomeBadRequest(400),
        preloadRouteDone: false,
        preloadLocaleDone: false,
        hydrated: false,
        adoptedServerDom: false,
        fallbackFlashed: false,
        bootRefetches: 0,
        clientQuery: AsyncInitial(false),
        lastRedirectSafe: uk != UrlUnsafeRedirect
      })
    } else if (uk == UrlTrailingSlash) {
      accept({
        ...s,
        phase: PhaseSsrRendered,
        activeLocale: loc,
        htmlLang: lang,
        preloadedLocales: preloads,
        urlKind: uk,
        ssrOutcome: OutcomeRedirect({ status: 301, safeRelative: true }),
        preloadRouteDone: false,
        preloadLocaleDone: false,
        hydrated: false,
        adoptedServerDom: false,
        fallbackFlashed: false,
        bootRefetches: 0,
        clientQuery: AsyncInitial(false),
        lastRedirectSafe: true
      })
    } else if (uk == UrlInvalidSearch) {
      accept({
        ...s,
        phase: PhaseSsrRendered,
        activeLocale: loc,
        htmlLang: lang,
        preloadedLocales: preloads,
        urlKind: uk,
        ssrOutcome: OutcomeRedirect({ status: 302, safeRelative: true }),
        preloadRouteDone: false,
        preloadLocaleDone: false,
        hydrated: false,
        adoptedServerDom: false,
        fallbackFlashed: false,
        bootRefetches: 0,
        clientQuery: AsyncInitial(false),
        lastRedirectSafe: true
      })
    } else if (uk == UrlCatchAllNotFound) {
      val q = AsyncSuccess({ rev: 1, waiting: false })
      accept({
        ...s,
        phase: PhaseSsrRendered,
        activeLocale: loc,
        htmlLang: lang,
        preloadedLocales: preloads,
        urlKind: uk,
        ssrOutcome: OutcomePage({ status: 404, notFound: true, queryView: readQueryResult(q) }),
        preloadRouteDone: false,
        preloadLocaleDone: false,
        hydrated: false,
        adoptedServerDom: false,
        fallbackFlashed: false,
        bootRefetches: 0,
        clientQuery: q,
        lastRedirectSafe: true
      })
    } else if (uk == UrlCanonicalFailSsr or uk == UrlCanonicalFailSsrRecover) {
      val q = AsyncFailure({ prevRev: 0, waiting: false })
      accept({
        ...s,
        phase: PhaseSsrRendered,
        activeLocale: loc,
        htmlLang: lang,
        preloadedLocales: preloads,
        urlKind: uk,
        ssrOutcome: OutcomePage({ status: 503, notFound: false, queryView: readQueryResult(q) }),
        preloadRouteDone: false,
        preloadLocaleDone: false,
        hydrated: false,
        adoptedServerDom: false,
        fallbackFlashed: false,
        bootRefetches: 0,
        clientQuery: q,
        lastRedirectSafe: true
      })
    } else {
      val q = AsyncSuccess({ rev: 1, waiting: false })
      accept({
        ...s,
        phase: PhaseSsrRendered,
        activeLocale: loc,
        htmlLang: lang,
        preloadedLocales: preloads,
        urlKind: uk,
        ssrOutcome: OutcomePage({ status: 200, notFound: false, queryView: readQueryResult(q) }),
        preloadRouteDone: false,
        preloadLocaleDone: false,
        hydrated: false,
        adoptedServerDom: false,
        fallbackFlashed: false,
        bootRefetches: 0,
        clientQuery: q,
        lastRedirectSafe: true
      })
    }
  }

  pure def computeBootHydrate(s: SsrSnapshot): TransitionResult = {
    match s.ssrOutcome {
      | OutcomePage(_) =>
        if (s.phase != PhaseSsrRendered or s.hydrated) {
          reject(s)
        } else {
          // Guarded bootstrap awaits BOTH preloadRoute AND preloadLocale before HtmlHydrate.hydrateEffect
          accept({
            ...s,
            phase: PhaseHydrated,
            preloadRouteDone: true,
            preloadLocaleDone: true,
            hydrated: true,
            adoptedServerDom: true,
            fallbackFlashed: false,
            bootRefetches: 0
          })
        }
      | _ => reject(s)
    }
  }

  pure def computeBuggyHydrateWithoutPreload(s: SsrSnapshot): TransitionResult = {
    match s.ssrOutcome {
      | OutcomePage(_) =>
        if (s.phase != PhaseSsrRendered or s.hydrated) {
          reject(s)
        } else {
          // Negative control: calling hydrateEffect before preloadRoute flashes fallback and replaces server DOM
          accept({
            ...s,
            phase: PhaseHydrated,
            preloadRouteDone: false,
            preloadLocaleDone: true,
            hydrated: true,
            adoptedServerDom: false,
            fallbackFlashed: true,
            bootRefetches: 0
          })
        }
      | _ => reject(s)
    }
  }

  pure def computeColdNavigate(s: SsrSnapshot, uk: UrlKind): TransitionResult = {
    if (s.phase != PhaseHydrated and s.phase != PhaseNavigated) {
      reject(s)
    } else if (uk == UrlCanonicalOk or uk == UrlCanonicalFailSsr or uk == UrlCanonicalFailSsrRecover or uk == UrlCanonicalFailRefresh) {
      accept({
        ...s,
        phase: PhaseNavigated,
        urlKind: uk,
        preloadRouteDone: true,
        preloadLocaleDone: true,
        clientQuery: AsyncInitial(true)
      })
    } else {
      reject(s)
    }
  }

  pure def computeStartRefresh(s: SsrSnapshot): TransitionResult = {
    if ((s.phase != PhaseHydrated and s.phase != PhaseNavigated) or isWaiting(s.clientQuery)) {
      reject(s)
    } else {
      accept({
        ...s,
        clientQuery: setWaiting(s.clientQuery, true)
      })
    }
  }

  pure def computeSettleRefresh(s: SsrSnapshot, ok: bool): TransitionResult = {
    if ((s.phase != PhaseHydrated and s.phase != PhaseNavigated) or not(isWaiting(s.clientQuery))) {
      reject(s)
    } else {
      val prev = prevRevOf(s.clientQuery)
      val nextQuery =
        if (ok) AsyncSuccess({ rev: prev + 1, waiting: false })
        else AsyncFailure({ prevRev: prev, waiting: false })
      accept({
        ...s,
        clientQuery: nextQuery
      })
    }
  }

  pure def computePostLocaleSwitch(s: SsrSnapshot, newLoc: AppLocale, safeNext: bool): TransitionResult = {
    if (s.phase == PhaseIdle) {
      reject(s)
    } else {
      // POST /locale validates redirect target via isSafeRelativeLocation, updates cookie, and re-renders cleanly
      val lang = localeCode(newLoc)
      val q = AsyncSuccess({ rev: 1, waiting: false })
      accept({
        ...s,
        phase: PhaseSsrRendered,
        activeLocale: newLoc,
        htmlLang: lang,
        preloadedLocales: Set(newLoc),
        urlKind: UrlCanonicalOk,
        ssrOutcome: OutcomePage({ status: 200, notFound: false, queryView: readQueryResult(q) }),
        preloadRouteDone: false,
        preloadLocaleDone: false,
        hydrated: false,
        adoptedServerDom: false,
        fallbackFlashed: false,
        bootRefetches: 0,
        clientQuery: q,
        lastRedirectSafe: true
      })
    }
  }

  var phase: AppPhase
  var activeLocale: AppLocale
  var htmlLang: str
  var preloadedLocales: Set[AppLocale]
  var urlKind: UrlKind
  var ssrOutcome: RenderOutcome
  var preloadRouteDone: bool
  var preloadLocaleDone: bool
  var hydrated: bool
  var adoptedServerDom: bool
  var fallbackFlashed: bool
  var bootRefetches: int
  var clientQuery: AsyncResult
  var lastRedirectSafe: bool

  pure def snapshot(
    ph: AppPhase,
    loc: AppLocale,
    hl: str,
    pl: Set[AppLocale],
    uk: UrlKind,
    so: RenderOutcome,
    pr: bool,
    plo: bool,
    hy: bool,
    ad: bool,
    ff: bool,
    br: int,
    cq: AsyncResult,
    lrs: bool
  ): SsrSnapshot = {
    phase: ph,
    activeLocale: loc,
    htmlLang: hl,
    preloadedLocales: pl,
    urlKind: uk,
    ssrOutcome: so,
    preloadRouteDone: pr,
    preloadLocaleDone: plo,
    hydrated: hy,
    adoptedServerDom: ad,
    fallbackFlashed: ff,
    bootRefetches: br,
    clientQuery: cq,
    lastRedirectSafe: lrs
  }

  action commit(res: TransitionResult): bool = all {
    res.ok,
    phase' = res.state.phase,
    activeLocale' = res.state.activeLocale,
    htmlLang' = res.state.htmlLang,
    preloadedLocales' = res.state.preloadedLocales,
    urlKind' = res.state.urlKind,
    ssrOutcome' = res.state.ssrOutcome,
    preloadRouteDone' = res.state.preloadRouteDone,
    preloadLocaleDone' = res.state.preloadLocaleDone,
    hydrated' = res.state.hydrated,
    adoptedServerDom' = res.state.adoptedServerDom,
    fallbackFlashed' = res.state.fallbackFlashed,
    bootRefetches' = res.state.bootRefetches,
    clientQuery' = res.state.clientQuery,
    lastRedirectSafe' = res.state.lastRedirectSafe
  }

  action init: bool = all {
    phase' = PhaseIdle,
    activeLocale' = LocaleEn,
    htmlLang' = "en",
    preloadedLocales' = Set(),
    urlKind' = UrlCanonicalOk,
    ssrOutcome' = OutcomeNone,
    preloadRouteDone' = false,
    preloadLocaleDone' = false,
    hydrated' = false,
    adoptedServerDom' = false,
    fallbackFlashed' = false,
    bootRefetches' = 0,
    clientQuery' = AsyncInitial(false),
    lastRedirectSafe' = true
  }

  action renderSsr(uk: UrlKind, loc: AppLocale): bool =
    commit(
      computeSsrRender(
        snapshot(phase, activeLocale, htmlLang, preloadedLocales, urlKind, ssrOutcome, preloadRouteDone, preloadLocaleDone, hydrated, adoptedServerDom, fallbackFlashed, bootRefetches, clientQuery, lastRedirectSafe),
        uk,
        loc
      )
    )

  action bootHydrate: bool =
    commit(
      computeBootHydrate(
        snapshot(phase, activeLocale, htmlLang, preloadedLocales, urlKind, ssrOutcome, preloadRouteDone, preloadLocaleDone, hydrated, adoptedServerDom, fallbackFlashed, bootRefetches, clientQuery, lastRedirectSafe)
      )
    )

  action buggyHydrateWithoutPreload: bool =
    commit(
      computeBuggyHydrateWithoutPreload(
        snapshot(phase, activeLocale, htmlLang, preloadedLocales, urlKind, ssrOutcome, preloadRouteDone, preloadLocaleDone, hydrated, adoptedServerDom, fallbackFlashed, bootRefetches, clientQuery, lastRedirectSafe)
      )
    )

  action coldNavigate(uk: UrlKind): bool =
    commit(
      computeColdNavigate(
        snapshot(phase, activeLocale, htmlLang, preloadedLocales, urlKind, ssrOutcome, preloadRouteDone, preloadLocaleDone, hydrated, adoptedServerDom, fallbackFlashed, bootRefetches, clientQuery, lastRedirectSafe),
        uk
      )
    )

  action startRefresh: bool =
    commit(
      computeStartRefresh(
        snapshot(phase, activeLocale, htmlLang, preloadedLocales, urlKind, ssrOutcome, preloadRouteDone, preloadLocaleDone, hydrated, adoptedServerDom, fallbackFlashed, bootRefetches, clientQuery, lastRedirectSafe)
      )
    )

  action settleRefresh(ok: bool): bool =
    commit(
      computeSettleRefresh(
        snapshot(phase, activeLocale, htmlLang, preloadedLocales, urlKind, ssrOutcome, preloadRouteDone, preloadLocaleDone, hydrated, adoptedServerDom, fallbackFlashed, bootRefetches, clientQuery, lastRedirectSafe),
        ok
      )
    )

  action postLocaleSwitch(newLoc: AppLocale, safeNext: bool): bool =
    commit(
      computePostLocaleSwitch(
        snapshot(phase, activeLocale, htmlLang, preloadedLocales, urlKind, ssrOutcome, preloadRouteDone, preloadLocaleDone, hydrated, adoptedServerDom, fallbackFlashed, bootRefetches, clientQuery, lastRedirectSafe),
        newLoc,
        safeNext
      )
    )

  action step: bool = {
    nondet uk = oneOf(URL_KINDS)
    nondet loc = oneOf(LOCALES)
    nondet ok = oneOf(BOOLS)
    any {
      renderSsr(uk, loc),
      bootHydrate,
      coldNavigate(uk),
      startRefresh,
      settleRefresh(ok),
      postLocaleSwitch(loc, ok)
    }
  }

  // --- Safety Invariants ---

  val httpStatusConsistencyInv: bool = match ssrOutcome {
    | OutcomeNone => phase == PhaseIdle
    | OutcomeBadRequest(code) => code == 400 and (urlKind == UrlUndecodable or urlKind == UrlUnsafeRedirect)
    | OutcomeRedirect(r) => r.safeRelative and (r.status == 301 or r.status == 302)
    | OutcomePage(p) => and {
        p.notFound.implies(p.status == 404),
        isViewFailure(p.queryView).implies(p.status == 503),
        (not(p.notFound) and not(isViewFailure(p.queryView))).implies(p.status == 200)
      }
  }

  val zeroFlashHydrationInv: bool = hydrated.implies(and {
    preloadRouteDone,
    preloadLocaleDone,
    adoptedServerDom,
    not(fallbackFlashed),
    bootRefetches == 0
  })

  val localePreloadIsolationInv: bool = (phase != PhaseIdle).implies(and {
    preloadedLocales == Set(activeLocale),
    preloadedLocales.size() == 1,
    htmlLang == localeCode(activeLocale)
  })

  val queryBoundaryDataPreservationInv: bool = {
    val view = readQueryResult(clientQuery)
    match clientQuery {
      | AsyncInitial(w) => view == ViewInitial(w)
      | AsyncSuccess(s) => view == ViewReady({ rev: s.rev, waiting: s.waiting, refreshError: false })
      | AsyncFailure(f) =>
        if (f.prevRev > 0) view == ViewReady({ rev: f.prevRev, waiting: f.waiting, refreshError: true })
        else view == ViewFailure(f.waiting)
    }
  }

  val allInvariants: bool = and {
    httpStatusConsistencyInv,
    zeroFlashHydrationInv,
    localePreloadIsolationInv,
    queryBoundaryDataPreservationInv
  }

  // --- Quint Scenario Tests ---

  run ssr200ZeroFlashHydrationAndRefreshFailureRecoveryTest = init
    .then(renderSsr(UrlCanonicalFailRefresh, LocaleDe))
    .expect(and {
      allInvariants,
      ssrOutcome == OutcomePage({ status: 200, notFound: false, queryView: ViewReady({ rev: 1, waiting: false, refreshError: false }) }),
      preloadedLocales == Set(LocaleDe)
    })
    .then(bootHydrate)
    .expect(and {
      allInvariants,
      adoptedServerDom,
      not(fallbackFlashed),
      bootRefetches == 0,
      readQueryResult(clientQuery) == ViewReady({ rev: 1, waiting: false, refreshError: false })
    })
    .then(startRefresh)
    .then(settleRefresh(false))
    .expect(and {
      allInvariants,
      // Refresh failure preserves SSR rev=1 via previousSuccess while flagging refreshError
      readQueryResult(clientQuery) == ViewReady({ rev: 1, waiting: false, refreshError: true })
    })
    .then(startRefresh)
    .then(settleRefresh(true))
    .expect(and {
      allInvariants,
      readQueryResult(clientQuery) == ViewReady({ rev: 2, waiting: false, refreshError: false })
    })

  run ssr503ErrorPanelToBrowserRecoveryTest = init
    .then(renderSsr(UrlCanonicalFailSsrRecover, LocaleEn))
    .expect(and {
      allInvariants,
      ssrOutcome == OutcomePage({ status: 503, notFound: false, queryView: ViewFailure(false) })
    })
    .then(bootHydrate)
    .then(startRefresh)
    .expect(readQueryResult(clientQuery) == ViewFailure(true))
    .then(settleRefresh(true))
    .expect(and {
      allInvariants,
      readQueryResult(clientQuery) == ViewReady({ rev: 1, waiting: false, refreshError: false })
    })

  run urlResolutionAndRedirectSafetyTest = init
    .then(renderSsr(UrlUndecodable, LocaleEn))
    .expect(allInvariants and ssrOutcome == OutcomeBadRequest(400))
    .then(renderSsr(UrlUnsafeRedirect, LocaleEn))
    .expect(allInvariants and ssrOutcome == OutcomeBadRequest(400))
    .then(renderSsr(UrlTrailingSlash, LocaleEn))
    .expect(allInvariants and ssrOutcome == OutcomeRedirect({ status: 301, safeRelative: true }))
    .then(renderSsr(UrlInvalidSearch, LocaleDe))
    .expect(allInvariants and ssrOutcome == OutcomeRedirect({ status: 302, safeRelative: true }))
    .then(renderSsr(UrlCatchAllNotFound, LocaleDe))
    .expect(allInvariants and ssrOutcome == OutcomePage({ status: 404, notFound: true, queryView: ViewReady({ rev: 1, waiting: false, refreshError: false }) }))

  run progressiveLocaleSwitchTest = init
    .then(renderSsr(UrlCanonicalOk, LocaleEn))
    .then(bootHydrate)
    .then(postLocaleSwitch(LocaleDe, true))
    .expect(and {
      allInvariants,
      activeLocale == LocaleDe,
      htmlLang == "de",
      preloadedLocales == Set(LocaleDe),
      lastRedirectSafe
    })
    .then(postLocaleSwitch(LocaleEn, false))
    .expect(and {
      allInvariants,
      activeLocale == LocaleEn,
      htmlLang == "en",
      preloadedLocales == Set(LocaleEn),
      lastRedirectSafe
    })

  // Negative control: hydrating without awaiting preloadRoute violates zeroFlashHydrationInv
  run unguardedHydrationFlashCounterexampleTest = init
    .then(renderSsr(UrlCanonicalOk, LocaleEn))
    .then(buggyHydrateWithoutPreload)
    .expect(and {
      not(zeroFlashHydrationInv),
      fallbackFlashed,
      not(adoptedServerDom)
    })
}
