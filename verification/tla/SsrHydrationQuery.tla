---- MODULE SsrHydrationQuery ----
EXTENDS Naturals

UrlClasses == {
  "malformed",
  "openRedirect",
  "trailingSlash",
  "invalidSearch",
  "canonicalPage",
  "missingRecord",
  "catchAllNotFound"
}
Locales == {"en", "de"}
OutcomeTags == {"Pending", "BadRequest", "Redirect", "Page"}
HttpStatuses == {0, 200, 301, 302, 400, 404, 503}
SsrAsyncTags == {"None", "Success", "Failure", "NotApplicable"}
ClientAsyncTags == {"Initial", "Success", "Failure"}
DataValues == {"none", "v1", "v2", "missing"}
SerializedStates == {"None", "Valid", "Corrupt"}
BootModes == {"None", "Preloaded", "UnguardedNegativeControl"}

IsBadUrl(u) == u \in {"malformed", "openRedirect"}
NeedsRedirect(u) == u \in {"trailingSlash", "invalidSearch"}
IsSafeCanonicalUrl(u) == u = "canonicalPage"
HasQuery(u) == u \in {"canonicalPage", "missingRecord"}

VARIABLES
  url,
  locale,
  redirectHops,
  outcomeTag,
  httpStatus,
  redirectLocation,
  ssrAsyncTag,
  ssrData,
  ssrPrevSuccess,
  serializedState,
  bootMode,
  routeChunkLoaded,
  localeChunkLoaded,
  hydrated,
  bootFinished,
  domAdopted,
  fallbackFlashed,
  hydrationRefetches,
  clientAsyncTag,
  clientData,
  clientPrevSuccess,
  clientWaiting,
  everHadSuccess,
  refreshCount

ssrVars == <<
  url,
  locale,
  redirectHops,
  outcomeTag,
  httpStatus,
  redirectLocation,
  ssrAsyncTag,
  ssrData,
  ssrPrevSuccess,
  serializedState
>>

bootVars == <<
  bootMode,
  routeChunkLoaded,
  localeChunkLoaded,
  hydrated,
  bootFinished,
  domAdopted,
  fallbackFlashed,
  hydrationRefetches
>>

queryVars == <<
  clientAsyncTag,
  clientData,
  clientPrevSuccess,
  clientWaiting,
  everHadSuccess,
  refreshCount
>>

vars == <<
  url,
  locale,
  redirectHops,
  outcomeTag,
  httpStatus,
  redirectLocation,
  ssrAsyncTag,
  ssrData,
  ssrPrevSuccess,
  serializedState,
  bootMode,
  routeChunkLoaded,
  localeChunkLoaded,
  hydrated,
  bootFinished,
  domAdopted,
  fallbackFlashed,
  hydrationRefetches,
  clientAsyncTag,
  clientData,
  clientPrevSuccess,
  clientWaiting,
  everHadSuccess,
  refreshCount
>>

Init ==
  /\ url \in UrlClasses
  /\ locale \in Locales
  /\ redirectHops = 0
  /\ outcomeTag = "Pending"
  /\ httpStatus = 0
  /\ redirectLocation = "none"
  /\ ssrAsyncTag = "None"
  /\ ssrData = "none"
  /\ ssrPrevSuccess = "none"
  /\ serializedState = "None"
  /\ bootMode = "None"
  /\ routeChunkLoaded = FALSE
  /\ localeChunkLoaded = FALSE
  /\ hydrated = FALSE
  /\ bootFinished = FALSE
  /\ domAdopted = FALSE
  /\ fallbackFlashed = FALSE
  /\ hydrationRefetches = 0
  /\ clientAsyncTag = "Initial"
  /\ clientData = "none"
  /\ clientPrevSuccess = "none"
  /\ clientWaiting = FALSE
  /\ everHadSuccess = FALSE
  /\ refreshCount = 0

TypeOK ==
  /\ url \in UrlClasses
  /\ locale \in Locales
  /\ redirectHops \in 0..2
  /\ outcomeTag \in OutcomeTags
  /\ httpStatus \in HttpStatuses
  /\ redirectLocation \in (UrlClasses \cup {"none"})
  /\ ssrAsyncTag \in SsrAsyncTags
  /\ ssrData \in DataValues
  /\ ssrPrevSuccess \in DataValues
  /\ serializedState \in SerializedStates
  /\ bootMode \in BootModes
  /\ routeChunkLoaded \in BOOLEAN
  /\ localeChunkLoaded \in BOOLEAN
  /\ hydrated \in BOOLEAN
  /\ bootFinished \in BOOLEAN
  /\ domAdopted \in BOOLEAN
  /\ fallbackFlashed \in BOOLEAN
  /\ hydrationRefetches \in 0..1
  /\ clientAsyncTag \in ClientAsyncTags
  /\ clientData \in DataValues
  /\ clientPrevSuccess \in DataValues
  /\ clientWaiting \in BOOLEAN
  /\ everHadSuccess \in BOOLEAN
  /\ refreshCount \in 0..2

(* -------------------------------------------------------------------------- *)
(* Server SSR Phase (render.ts + status.ts)                                   *)
(* -------------------------------------------------------------------------- *)

ResolveBadRequest ==
  /\ outcomeTag = "Pending"
  /\ IsBadUrl(url)
  /\ outcomeTag' = "BadRequest"
  /\ httpStatus' = 400
  /\ UNCHANGED <<
      url, locale, redirectHops, redirectLocation, ssrAsyncTag, ssrData, ssrPrevSuccess, serializedState,
      bootVars, queryVars
    >>

ResolveRedirect ==
  /\ outcomeTag = "Pending"
  /\ NeedsRedirect(url)
  /\ outcomeTag' = "Redirect"
  /\ httpStatus' = IF url = "invalidSearch" THEN 302 ELSE 301
  /\ redirectLocation' = "canonicalPage"
  /\ UNCHANGED <<
      url, locale, redirectHops, ssrAsyncTag, ssrData, ssrPrevSuccess, serializedState,
      bootVars, queryVars
    >>

FollowRedirect ==
  /\ outcomeTag = "Redirect"
  /\ redirectHops < 2
  /\ url' = redirectLocation
  /\ redirectHops' = redirectHops + 1
  /\ outcomeTag' = "Pending"
  /\ httpStatus' = 0
  /\ redirectLocation' = "none"
  /\ UNCHANGED <<
      locale, ssrAsyncTag, ssrData, ssrPrevSuccess, serializedState,
      bootVars, queryVars
    >>

RenderStaticNotFound ==
  /\ outcomeTag = "Pending"
  /\ url = "catchAllNotFound"
  /\ outcomeTag' = "Page"
  /\ httpStatus' = 404
  /\ ssrAsyncTag' = "NotApplicable"
  /\ ssrData' = "none"
  /\ ssrPrevSuccess' = "none"
  /\ serializedState' = "Valid"
  /\ UNCHANGED <<url, locale, redirectHops, redirectLocation, bootVars, queryVars>>

RenderQuerySuccess ==
  /\ outcomeTag = "Pending"
  /\ HasQuery(url)
  /\ LET val == IF url = "missingRecord" THEN "missing" ELSE "v1"
     IN \E stateMode \in {"Valid", "Corrupt"} :
          /\ outcomeTag' = "Page"
          /\ httpStatus' = IF url = "missingRecord" THEN 404 ELSE 200
          /\ ssrAsyncTag' = "Success"
          /\ ssrData' = val
          /\ ssrPrevSuccess' = val
          /\ serializedState' = stateMode
  /\ UNCHANGED <<url, locale, redirectHops, redirectLocation, bootVars, queryVars>>

RenderQueryFailure ==
  /\ outcomeTag = "Pending"
  /\ HasQuery(url)
  /\ \E stateMode \in {"Valid", "Corrupt"} :
       /\ outcomeTag' = "Page"
       /\ httpStatus' = 503
       /\ ssrAsyncTag' = "Failure"
       /\ ssrData' = "none"
       /\ ssrPrevSuccess' = "none"
       /\ serializedState' = stateMode
  /\ UNCHANGED <<url, locale, redirectHops, redirectLocation, bootVars, queryVars>>

(* -------------------------------------------------------------------------- *)
(* Browser Boot & Hydration Phase (bootstrap.ts + main.ts)                    *)
(* -------------------------------------------------------------------------- *)

PreloadChunks ==
  /\ outcomeTag = "Page"
  /\ bootMode = "None"
  /\ bootMode' = "Preloaded"
  /\ routeChunkLoaded' = TRUE
  /\ localeChunkLoaded' = TRUE
  /\ UNCHANGED <<
      ssrVars, hydrated, bootFinished, domAdopted, fallbackFlashed, hydrationRefetches, queryVars
    >>

HydrateOrMountPreloaded ==
  /\ outcomeTag = "Page"
  /\ bootMode = "Preloaded"
  /\ routeChunkLoaded
  /\ localeChunkLoaded
  /\ ~bootFinished
  /\ bootFinished' = TRUE
  /\ IF serializedState = "Valid"
     THEN /\ hydrated' = TRUE
          /\ domAdopted' = TRUE
          /\ fallbackFlashed' = FALSE
          /\ hydrationRefetches' = 0
          /\ IF ssrAsyncTag = "Success"
             THEN /\ clientAsyncTag' = "Success"
                  /\ clientData' = ssrData
                  /\ clientPrevSuccess' = ssrData
                  /\ everHadSuccess' = TRUE
                  /\ UNCHANGED <<clientWaiting, refreshCount>>
             ELSE IF ssrAsyncTag = "Failure"
                  THEN /\ clientAsyncTag' = "Failure"
                       /\ clientData' = "none"
                       /\ clientPrevSuccess' = "none"
                       /\ UNCHANGED <<clientWaiting, everHadSuccess, refreshCount>>
                  ELSE UNCHANGED queryVars
     ELSE /\ hydrated' = FALSE
          /\ domAdopted' = FALSE
          /\ fallbackFlashed' = FALSE
          /\ hydrationRefetches' = 0
          /\ UNCHANGED queryVars
  /\ UNCHANGED <<ssrVars, bootMode, routeChunkLoaded, localeChunkLoaded>>

HydrateUnguardedNegativeControl ==
  /\ outcomeTag = "Page"
  /\ bootMode = "None"
  /\ bootMode' = "UnguardedNegativeControl"
  /\ hydrated' = TRUE
  /\ bootFinished' = FALSE
  /\ domAdopted' = FALSE
  /\ fallbackFlashed' = TRUE
  /\ hydrationRefetches' = IF serializedState = "Valid" /\ ssrAsyncTag = "Success" THEN 0 ELSE 1
  /\ IF serializedState = "Valid" /\ ssrAsyncTag = "Success"
     THEN /\ clientAsyncTag' = "Success"
          /\ clientData' = ssrData
          /\ clientPrevSuccess' = ssrData
          /\ everHadSuccess' = TRUE
          /\ UNCHANGED <<clientWaiting, refreshCount>>
     ELSE IF serializedState = "Valid" /\ ssrAsyncTag = "Failure"
          THEN /\ clientAsyncTag' = "Failure"
               /\ clientData' = "none"
               /\ clientPrevSuccess' = "none"
               /\ UNCHANGED <<clientWaiting, everHadSuccess, refreshCount>>
          ELSE UNCHANGED queryVars
  /\ UNCHANGED <<ssrVars, routeChunkLoaded, localeChunkLoaded>>

FinishUnguardedChunkLoad ==
  /\ outcomeTag = "Page"
  /\ bootMode = "UnguardedNegativeControl"
  /\ ~bootFinished
  /\ routeChunkLoaded' = TRUE
  /\ localeChunkLoaded' = TRUE
  /\ bootFinished' = TRUE
  /\ UNCHANGED <<
      ssrVars, bootMode, hydrated, domAdopted, fallbackFlashed, hydrationRefetches, queryVars
    >>

(* -------------------------------------------------------------------------- *)
(* Client QueryResult.read Lifecycle (queryResult.ts)                         *)
(* -------------------------------------------------------------------------- *)

StartClientRefresh ==
  /\ outcomeTag = "Page"
  /\ HasQuery(url)
  /\ bootFinished
  /\ ~clientWaiting
  /\ refreshCount < 2
  /\ refreshCount' = refreshCount + 1
  /\ clientWaiting' = TRUE
  /\ UNCHANGED <<ssrVars, bootVars, clientAsyncTag, clientData, clientPrevSuccess, everHadSuccess>>

ResolveClientRefreshOk ==
  /\ clientWaiting
  /\ \E nextVal \in {"v1", "v2"} :
       LET effectiveVal == IF url = "missingRecord" THEN "missing" ELSE nextVal
       IN /\ clientAsyncTag' = "Success"
          /\ clientData' = effectiveVal
          /\ clientPrevSuccess' = effectiveVal
          /\ clientWaiting' = FALSE
          /\ everHadSuccess' = TRUE
  /\ UNCHANGED <<ssrVars, bootVars, refreshCount>>

ResolveClientRefreshFail ==
  /\ clientWaiting
  /\ clientAsyncTag' = "Failure"
  /\ clientData' = "none"
  /\ clientWaiting' = FALSE
  /\ UNCHANGED <<ssrVars, bootVars, clientPrevSuccess, everHadSuccess, refreshCount>>

Quiescent ==
  /\ outcomeTag \in {"BadRequest", "Page"}
  /\ (outcomeTag = "Page") => (bootFinished /\ ~clientWaiting)
  /\ UNCHANGED vars

Next ==
  \/ ResolveBadRequest
  \/ ResolveRedirect
  \/ FollowRedirect
  \/ RenderStaticNotFound
  \/ RenderQuerySuccess
  \/ RenderQueryFailure
  \/ PreloadChunks
  \/ HydrateOrMountPreloaded
  \/ HydrateUnguardedNegativeControl
  \/ FinishUnguardedChunkLoad
  \/ StartClientRefresh
  \/ ResolveClientRefreshOk
  \/ ResolveClientRefreshFail
  \/ Quiescent

FairLifecycleStep ==
  \/ ResolveBadRequest
  \/ ResolveRedirect
  \/ FollowRedirect
  \/ RenderStaticNotFound
  \/ RenderQuerySuccess
  \/ RenderQueryFailure
  \/ PreloadChunks
  \/ HydrateOrMountPreloaded
  \/ FinishUnguardedChunkLoad
  \/ ResolveClientRefreshOk
  \/ ResolveClientRefreshFail

Spec == Init /\ [][Next]_vars /\ WF_vars(FairLifecycleStep)

(* -------------------------------------------------------------------------- *)
(* QueryResult.read Projection (mirrors src/design/queryResult.ts)            *)
(* -------------------------------------------------------------------------- *)

QueryReadTag ==
  IF clientAsyncTag = "Initial" THEN "Initial"
  ELSE IF clientAsyncTag = "Success" THEN "Ready"
  ELSE IF clientPrevSuccess # "none" THEN "Ready"
  ELSE "Failure"

QueryReadData ==
  IF clientAsyncTag = "Success" THEN clientData
  ELSE IF clientAsyncTag = "Failure" /\ clientPrevSuccess # "none" THEN clientPrevSuccess
  ELSE "none"

QueryHasRefreshErrorBanner ==
  /\ QueryReadTag = "Ready"
  /\ clientAsyncTag = "Failure"

(* -------------------------------------------------------------------------- *)
(* Safety Invariants                                                          *)
(* -------------------------------------------------------------------------- *)

ZeroFlashWhenPreloaded ==
  (bootMode = "Preloaded" /\ serializedState = "Valid") =>
    /\ ~fallbackFlashed
    /\ hydrated => (routeChunkLoaded /\ localeChunkLoaded /\ domAdopted /\ hydrationRefetches = 0)

Http503IffUnrecoveredInitialFailure ==
  (outcomeTag = "Page") =>
    ((httpStatus = 503) <=> (ssrAsyncTag = "Failure" /\ ssrPrevSuccess = "none"))

ReadyNeverDropsPreviousSuccess ==
  everHadSuccess =>
    /\ QueryReadTag = "Ready"
    /\ QueryReadData # "none"
    /\ (clientAsyncTag = "Failure") => QueryHasRefreshErrorBanner

RedirectCanonicalIdempotence ==
  /\ (outcomeTag = "Redirect") =>
       (httpStatus \in {301, 302} /\ IsSafeCanonicalUrl(redirectLocation) /\ ~NeedsRedirect(redirectLocation))
  /\ redirectHops <= 1

(* -------------------------------------------------------------------------- *)
(* Temporal Liveness Property                                                 *)
(* -------------------------------------------------------------------------- *)

EventualLifecycleSettle ==
  <>[](\/ outcomeTag = "BadRequest"
       \/ (outcomeTag = "Page" /\ bootFinished /\ ~clientWaiting))
====
