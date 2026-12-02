------------------------- MODULE NativeHelperLifecycle -------------------------
EXTENDS Naturals

CONSTANTS MaxChildren
ChildIds == 1..MaxChildren

VARIABLES
    childId, activeChild, childStatus, intentionalStop, activeWatches, fallbackOnly,
    winWorkerState, winIoState, winBufAllocated, winStopRequested,
    macState, macStopFlag, macRunLoopStopSignal

hostVars == <<childId, activeChild, childStatus, intentionalStop, activeWatches, fallbackOnly>>
winVars  == <<winWorkerState, winIoState, winBufAllocated, winStopRequested>>
macVars  == <<macState, macStopFlag, macRunLoopStopSignal>>
vars     == <<childId, activeChild, childStatus, intentionalStop, activeWatches, fallbackOnly,
              winWorkerState, winIoState, winBufAllocated, winStopRequested,
              macState, macStopFlag, macRunLoopStopSignal>>

TypeOK ==
    /\ {childId, activeChild} \subseteq 0..MaxChildren
    /\ childStatus \in [ChildIds -> {"unborn", "running", "exiting", "closed"}]
    /\ intentionalStop \in [ChildIds -> BOOLEAN]
    /\ activeWatches \in {0, 1} /\ fallbackOnly \in BOOLEAN
    /\ winWorkerState \in {"idle", "running", "cancelling", "exited"}
    /\ winIoState \in {"none", "pending", "cancelled", "drained"}
    /\ {winBufAllocated, winStopRequested, macStopFlag, macRunLoopStopSignal} \subseteq BOOLEAN
    /\ macState \in {"idle", "starting", "in_loop", "exited"}

Init ==
    /\ childId = 0 /\ activeChild = 0 /\ activeWatches = 0 /\ fallbackOnly = FALSE
    /\ childStatus = [c \in ChildIds |-> "unborn"]
    /\ intentionalStop = [c \in ChildIds |-> FALSE]
    /\ winWorkerState = "idle" /\ winIoState = "none"
    /\ winBufAllocated = FALSE /\ winStopRequested = FALSE
    /\ macState = "idle" /\ macStopFlag = FALSE /\ macRunLoopStopSignal = FALSE

\* ---- Host process: per-child intentionalStop & stale-close guard (Audit 4 H3) ----

HostSpawnChild ==
    /\ activeChild = 0 /\ childId < MaxChildren /\ ~fallbackOnly
    /\ LET cid == childId + 1
       IN /\ childId' = cid /\ activeChild' = cid /\ activeWatches' = 1
          /\ childStatus' = [childStatus EXCEPT ![cid] = "running"]
          /\ intentionalStop' = [intentionalStop EXCEPT ![cid] = FALSE]
    /\ UNCHANGED <<fallbackOnly, winVars, macVars>>

HostIntentionalStop ==
    /\ activeChild # 0 /\ childStatus[activeChild] = "running"
    /\ intentionalStop' = [intentionalStop EXCEPT ![activeChild] = TRUE]
    /\ childStatus' = [childStatus EXCEPT ![activeChild] = "exiting"]
    /\ activeChild' = 0 /\ activeWatches' = 0
    /\ UNCHANGED <<childId, fallbackOnly, winVars, macVars>>

ChildCrash(cid) ==
    /\ cid \in ChildIds /\ childStatus[cid] = "running"
    /\ childStatus' = [childStatus EXCEPT ![cid] = "exiting"]
    /\ UNCHANGED <<childId, activeChild, intentionalStop, activeWatches, fallbackOnly, winVars, macVars>>

HostHandleChildClose(cid) ==
    /\ cid \in ChildIds /\ childStatus[cid] = "exiting"
    /\ childStatus' = [childStatus EXCEPT ![cid] = "closed"]
    /\ IF cid # activeChild THEN UNCHANGED <<activeChild, activeWatches, fallbackOnly>>
       ELSE IF intentionalStop[cid] THEN
           /\ activeChild' = 0 /\ activeWatches' = 0 /\ UNCHANGED fallbackOnly
       ELSE
           /\ activeChild' = 0 /\ activeWatches' = 0 /\ fallbackOnly' = TRUE
    /\ UNCHANGED <<childId, intentionalStop, winVars, macVars>>

\* ---- Windows watcher stop: CancelIoEx -> GetOverlappedResult -> drop (Audit 4 C1) ----

WinStart ==
    /\ winWorkerState = "idle"
    /\ winWorkerState' = "running" /\ winIoState' = "pending" /\ winBufAllocated' = TRUE
    /\ UNCHANGED <<hostVars, winStopRequested, macVars>>

WinKernelCompleteEarly ==
    /\ winWorkerState = "running" /\ winIoState = "pending"
    /\ winIoState' = "drained"
    /\ UNCHANGED <<hostVars, winWorkerState, winBufAllocated, winStopRequested, macVars>>

WinRequestStopAndCancelIo ==
    /\ winWorkerState = "running" /\ ~winStopRequested
    /\ winStopRequested' = TRUE /\ winWorkerState' = "cancelling"
    /\ winIoState' = IF winIoState = "pending" THEN "cancelled" ELSE winIoState
    /\ UNCHANGED <<hostVars, winBufAllocated, macVars>>

WinGetOverlappedResult ==
    /\ winWorkerState = "cancelling" /\ winIoState \in {"pending", "cancelled"}
    /\ winIoState' = "drained"
    /\ UNCHANGED <<hostVars, winWorkerState, winBufAllocated, winStopRequested, macVars>>

WinDropAndExit ==
    /\ winWorkerState = "cancelling" /\ winIoState = "drained"
    /\ winBufAllocated' = FALSE /\ winWorkerState' = "exited"
    /\ UNCHANGED <<hostVars, winIoState, winStopRequested, macVars>>

\* ---- macOS watcher stop: AtomicBool checked in bounded CFRunLoopRunInMode (Audit 4 H1) ----

MacStart ==
    /\ macState = "idle" /\ macState' = "starting"
    /\ UNCHANGED <<hostVars, winVars, macStopFlag, macRunLoopStopSignal>>

\* CFRunLoopStop is lost if called while worker is still "starting", before entering loop.
MacRequestStop ==
    /\ macState \in {"starting", "in_loop"} /\ ~macStopFlag
    /\ macStopFlag' = TRUE /\ macRunLoopStopSignal' = (macState = "in_loop")
    /\ UNCHANGED <<hostVars, winVars, macState>>

MacEnterRunLoop ==
    /\ macState = "starting" /\ macState' = "in_loop"
    /\ UNCHANGED <<hostVars, winVars, macStopFlag, macRunLoopStopSignal>>

\* Bounded CFRunLoopRunInMode wakes on signal OR timeout and checks AtomicBool macStopFlag.
MacBoundedLoopTick ==
    /\ macState = "in_loop" /\ macStopFlag
    /\ macState' = "exited" /\ macRunLoopStopSignal' = FALSE
    /\ UNCHANGED <<hostVars, winVars, macStopFlag>>

Next ==
    \/ HostSpawnChild \/ HostIntentionalStop
    \/ \E cid \in ChildIds : ChildCrash(cid) \/ HostHandleChildClose(cid)
    \/ WinStart \/ WinKernelCompleteEarly \/ WinRequestStopAndCancelIo
    \/ WinGetOverlappedResult \/ WinDropAndExit
    \/ MacStart \/ MacRequestStop \/ MacEnterRunLoop \/ MacBoundedLoopTick

Spec ==
    /\ Init /\ [][Next]_vars
    /\ WF_vars(WinGetOverlappedResult) /\ WF_vars(WinDropAndExit)
    /\ WF_vars(MacEnterRunLoop) /\ WF_vars(MacBoundedLoopTick)

NoUseAfterFreeOnStop ==
    winIoState \in {"pending", "cancelled"} => winBufAllocated

NoStaleExitKillsNewChild ==
    /\ (activeChild # 0 =>
          childStatus[activeChild] \in {"running", "exiting"} /\ ~fallbackOnly /\ activeWatches = 1)
    /\ (fallbackOnly =>
          activeChild = 0 /\ \E c \in ChildIds : childStatus[c] = "closed" /\ ~intentionalStop[c])

StopAlwaysTerminates ==
    /\ (winStopRequested ~> winWorkerState = "exited")
    /\ (macStopFlag ~> macState = "exited")

================================================================================
