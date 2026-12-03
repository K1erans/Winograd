------------------------ MODULE StandbyPoolAndEviction ------------------------
EXTENDS Naturals

Envs == {1, 2}
Mirrors == {1, 2, 3}
MirrorEnv(m) == IF m \in {1, 2} THEN 1 ELSE 2

VARIABLES mirror, standby, evictCandidate, revokedEnvs, evictedProtected
vars == <<mirror, standby, evictCandidate, revokedEnvs, evictedProtected>>

EmptyMirror == [
    state |-> "absent", hydratingBackground |-> FALSE, dirty |-> FALSE,
    unwatchedEdit |-> FALSE, pinned |-> FALSE, conflictCount |-> 0,
    leakedFromOtherWt |-> FALSE, claimedWrongEnv |-> FALSE
]
EmptyStandby == [present |-> FALSE, envId |-> 0, verifiedAncestor |-> "none", slotContent |-> "none"]

IsProtected(rec) ==
    \/ rec.state = "active" \/ rec.hydratingBackground \/ rec.dirty
    \/ rec.unwatchedEdit \/ rec.pinned \/ rec.conflictCount > 0

TypeOK ==
    /\ mirror \in [Mirrors -> [
           state: {"absent", "active", "stopped", "recovered"},
           hydratingBackground: BOOLEAN, dirty: BOOLEAN, unwatchedEdit: BOOLEAN,
           pinned: BOOLEAN, conflictCount: {0, 1},
           leakedFromOtherWt: BOOLEAN, claimedWrongEnv: BOOLEAN
       ]]
    /\ standby \in [present: BOOLEAN, envId: {0} \cup Envs,
                    verifiedAncestor: {"none", "base"}, slotContent: {"none", "base", "dirty_leak"}]
    /\ evictCandidate \in {0} \cup Mirrors
    /\ revokedEnvs \subseteq Envs /\ evictedProtected \in BOOLEAN

Init ==
    /\ mirror = [m \in Mirrors |-> EmptyMirror] /\ standby = EmptyStandby
    /\ evictCandidate = 0 /\ revokedEnvs = {} /\ evictedProtected = FALSE

OpenMirror(m) ==
    /\ mirror[m].state = "absent" /\ MirrorEnv(m) \notin revokedEnvs
    /\ mirror' = [mirror EXCEPT ![m] = [EmptyMirror EXCEPT !.state = "active", !.hydratingBackground = TRUE]]
    /\ UNCHANGED <<standby, evictCandidate, revokedEnvs, evictedProtected>>

FinishBackgroundHydration(m) ==
    /\ mirror[m].state = "active" /\ mirror[m].hydratingBackground
    /\ mirror' = [mirror EXCEPT ![m].hydratingBackground = FALSE]
    /\ UNCHANGED <<standby, evictCandidate, revokedEnvs, evictedProtected>>

\* Edits during hydratingBackground still set dirty (Audit 3 C1); stopped edits set unwatchedEdit (Audit 4 H5).
LocalEdit(m) ==
    /\ mirror[m].state \in {"active", "stopped"}
    /\ mirror' = [mirror EXCEPT ![m] =
           IF @.state = "active" THEN [@ EXCEPT !.dirty = TRUE] ELSE [@ EXCEPT !.unwatchedEdit = TRUE]]
    /\ UNCHANGED <<standby, evictCandidate, revokedEnvs, evictedProtected>>

SyncClean(m) ==
    /\ mirror[m].state = "active" /\ ~mirror[m].hydratingBackground
    /\ (mirror[m].dirty \/ mirror[m].unwatchedEdit) /\ mirror[m].conflictCount = 0
    /\ mirror' = [mirror EXCEPT ![m].dirty = FALSE, ![m].unwatchedEdit = FALSE]
    /\ UNCHANGED <<standby, evictCandidate, revokedEnvs, evictedProtected>>

TogglePin(m) ==
    /\ mirror[m].state \in {"active", "stopped"}
    /\ mirror' = [mirror EXCEPT ![m].pinned = ~@]
    /\ UNCHANGED <<standby, evictCandidate, revokedEnvs, evictedProtected>>

ToggleConflict(m) ==
    /\ mirror[m].state = "active"
    /\ mirror' = [mirror EXCEPT ![m].conflictCount = IF @ = 0 THEN 1 ELSE 0]
    /\ UNCHANGED <<standby, evictCandidate, revokedEnvs, evictedProtected>>

StopMirror(m) ==
    /\ mirror[m].state = "active" /\ ~mirror[m].hydratingBackground
    /\ mirror' = [mirror EXCEPT ![m].state = "stopped"]
    /\ UNCHANGED <<standby, evictCandidate, revokedEnvs, evictedProtected>>

ReopenMirror(m) ==
    /\ mirror[m].state = "stopped" /\ MirrorEnv(m) \notin revokedEnvs
    /\ mirror' = [mirror EXCEPT ![m].state = "active"]
    /\ UNCHANGED <<standby, evictCandidate, revokedEnvs, evictedProtected>>

\* Warm standby CoW slot only from a verified-clean, non-hydrating mirror (Audit 3 C1).
WarmStandbyFromMirror(m) ==
    /\ ~standby.present /\ mirror[m].state \in {"active", "stopped"} /\ MirrorEnv(m) \notin revokedEnvs
    /\ ~mirror[m].hydratingBackground /\ ~mirror[m].dirty /\ ~mirror[m].unwatchedEdit /\ mirror[m].conflictCount = 0
    /\ standby' = [
           present |-> TRUE, envId |-> MirrorEnv(m), verifiedAncestor |-> "base",
           slotContent |-> IF mirror[m].dirty \/ mirror[m].unwatchedEdit \/ mirror[m].hydratingBackground
                           THEN "dirty_leak" ELSE "base"
       ]
    /\ UNCHANGED <<mirror, evictCandidate, revokedEnvs, evictedProtected>>

\* Claim requires matching envId (Audit 4 H6) and verified clean ancestor (Audit 3 C1/M9).
ClaimStandby(m) ==
    /\ mirror[m].state = "absent" /\ MirrorEnv(m) \notin revokedEnvs /\ standby.present
    /\ standby.envId # 0 /\ standby.envId = MirrorEnv(m)
    /\ standby.verifiedAncestor # "none" /\ standby.slotContent = standby.verifiedAncestor
    /\ mirror' = [mirror EXCEPT ![m] = [
           EmptyMirror EXCEPT !.state = "active",
               !.leakedFromOtherWt = (standby.slotContent # standby.verifiedAncestor),
               !.claimedWrongEnv   = (standby.envId # MirrorEnv(m))
       ]]
    /\ standby' = EmptyStandby
    /\ UNCHANGED <<evictCandidate, revokedEnvs, evictedProtected>>

\* Sibling clone: the engine's clean check lags queued edits, so s may be dirty. The clone is hash-verified
\* against s's ancestor; on mismatch m falls back to pack hydration instead of keeping the clone.
CloneFromSibling(m, s) ==
    /\ m # s /\ mirror[m].state = "absent" /\ MirrorEnv(m) \notin revokedEnvs
    /\ mirror[s].state = "active" /\ MirrorEnv(s) = MirrorEnv(m) /\ ~mirror[s].hydratingBackground
    /\ mirror[s].conflictCount = 0
    /\ LET cloned == IF mirror[s].dirty \/ mirror[s].unwatchedEdit THEN "dirty_leak" ELSE "base"
           kept == cloned = "base"
       IN mirror' = [mirror EXCEPT ![m] = [EmptyMirror EXCEPT !.state = "active",
              !.hydratingBackground = ~kept, !.leakedFromOtherWt = (kept /\ cloned # "base")]]
    /\ UNCHANGED <<standby, evictCandidate, revokedEnvs, evictedProtected>>

\* Two-phase Tight/Fast-Sweep eviction: select candidate, then re-verify all flags incl. unwatchedEdit (Audit 4 H5/M3).
SelectEvictionCandidate(m) ==
    /\ evictCandidate = 0 /\ mirror[m].state = "stopped"
    /\ ~mirror[m].dirty /\ ~mirror[m].pinned /\ mirror[m].conflictCount = 0
    /\ evictCandidate' = m
    /\ UNCHANGED <<mirror, standby, revokedEnvs, evictedProtected>>

ExecuteEviction ==
    /\ evictCandidate # 0
    /\ LET m == evictCandidate
           rec == mirror[m]
       IN IF rec.state # "stopped" \/ IsProtected(rec) THEN
              /\ evictCandidate' = 0 /\ UNCHANGED <<mirror, standby, revokedEnvs, evictedProtected>>
          ELSE
              /\ evictedProtected' = (evictedProtected \/ IsProtected(rec))
              /\ mirror' = [mirror EXCEPT ![m] = EmptyMirror] /\ evictCandidate' = 0
              /\ UNCHANGED <<standby, revokedEnvs>>

\* Revocation clears env standby slots & clean mirrors, keeping dirty/conflicted in recovery (Audit 4 H6).
RevokeEnv(e) ==
    /\ e \in Envs \ revokedEnvs
    /\ revokedEnvs' = revokedEnvs \cup {e}
    /\ standby' = IF standby.present /\ standby.envId = e THEN EmptyStandby ELSE standby
    /\ mirror' = [m \in Mirrors |->
           IF MirrorEnv(m) # e THEN mirror[m]
           ELSE IF mirror[m].state = "absent" THEN EmptyMirror
           ELSE IF mirror[m].dirty \/ mirror[m].unwatchedEdit \/ mirror[m].conflictCount > 0 THEN
               [mirror[m] EXCEPT !.state = "recovered", !.hydratingBackground = FALSE]
           ELSE EmptyMirror]
    /\ evictCandidate' = IF evictCandidate # 0 /\ MirrorEnv(evictCandidate) = e THEN 0 ELSE evictCandidate
    /\ UNCHANGED evictedProtected

Next ==
    \/ \E m \in Mirrors :
        \/ OpenMirror(m) \/ FinishBackgroundHydration(m) \/ LocalEdit(m) \/ SyncClean(m)
        \/ TogglePin(m) \/ ToggleConflict(m) \/ StopMirror(m) \/ ReopenMirror(m)
        \/ WarmStandbyFromMirror(m) \/ ClaimStandby(m) \/ SelectEvictionCandidate(m)
        \/ \E s \in Mirrors : CloneFromSibling(m, s)
    \/ ExecuteEviction
    \/ \E e \in Envs : RevokeEnv(e)

Spec == Init /\ [][Next]_vars

NoCrossWorktreeLeak ==
    /\ (standby.present => standby.slotContent = standby.verifiedAncestor)
    /\ \A m \in Mirrors : ~mirror[m].leakedFromOtherWt

NoCrossEnvStandbyClaim ==
    /\ (standby.present => standby.envId \in Envs)
    /\ \A m \in Mirrors : ~mirror[m].claimedWrongEnv

ProtectedMirrorNeverEvicted == ~evictedProtected

RevocationClearsEnvStandbyAndClean ==
    \A e \in revokedEnvs :
        /\ ~(standby.present /\ standby.envId = e)
        /\ \A m \in Mirrors : MirrorEnv(m) = e =>
              /\ mirror[m].state \in {"absent", "recovered"}
              /\ (mirror[m].state = "recovered" =>
                    (mirror[m].dirty \/ mirror[m].unwatchedEdit \/ mirror[m].conflictCount > 0))

================================================================================
