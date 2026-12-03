------------------------- MODULE PackCacheAndHydration -------------------------
EXTENDS Naturals

CONSTANTS MaxWrites, MaxRebuilds

Paths == {1, 2}
Shards == {0, 1}
Val == 0..(MaxWrites + 1)
MaxRev == 1 + MaxWrites + MaxRebuilds

\* Deterministic path-hash sharding independent of content/dedup groups (Audit 2 H1).
ShardOf(p) == p - 1

VARIABLES
    disk, writeCount, rebuildCount, rev, prevRev, warmBase, warmRev, overlay,
    rebuilding, rebuildReadDone, rebuildBuf, rebuildSnapSeq, scanFrom,
    clientPhase, clientPinnedWarmRev, fetchedShards, clientAppliedOverlay,
    clientDisk, hydratedSnapshot

packVars    == <<disk, writeCount, rebuildCount, rev, prevRev, warmBase, warmRev, overlay>>
rebuildVars == <<rebuilding, rebuildReadDone, rebuildBuf, rebuildSnapSeq, scanFrom>>
clientVars  == <<clientPhase, clientPinnedWarmRev, fetchedShards, clientAppliedOverlay,
                 clientDisk, hydratedSnapshot>>
vars        == <<disk, writeCount, rebuildCount, rev, prevRev, warmBase, warmRev, overlay,
                 rebuilding, rebuildReadDone, rebuildBuf, rebuildSnapSeq, scanFrom,
                 clientPhase, clientPinnedWarmRev, fetchedShards, clientAppliedOverlay,
                 clientDisk, hydratedSnapshot>>

TypeOK ==
    /\ disk \in [Paths -> Val] /\ warmBase \in [Paths -> Val]
    /\ writeCount \in 0..MaxWrites /\ rebuildCount \in 0..MaxRebuilds
    /\ {rev, prevRev, warmRev} \subseteq 1..MaxRev
    /\ overlay \in [Paths -> [kind: {"none", "modified", "deleted"}, seq: 0..MaxWrites]]
    /\ rebuilding \in BOOLEAN /\ rebuildReadDone \subseteq Paths
    /\ rebuildBuf \in [Paths -> Val] /\ rebuildSnapSeq \in [Paths -> 0..MaxWrites]
    /\ scanFrom \in 0..MaxWrites
    /\ clientPhase \in {"idle", "fetching_shards", "hydrated"}
    /\ clientPinnedWarmRev \in 0..MaxRev /\ fetchedShards \subseteq Shards
    /\ clientAppliedOverlay \in BOOLEAN
    /\ clientDisk \in [Paths -> Val] /\ hydratedSnapshot \in [Paths -> Val]

Init ==
    /\ disk = [p \in Paths |-> 1] /\ warmBase = [p \in Paths |-> 1]
    /\ writeCount = 0 /\ rebuildCount = 0 /\ rev = 1 /\ prevRev = 1 /\ warmRev = 1
    /\ overlay = [p \in Paths |-> [kind |-> "none", seq |-> 0]]
    /\ rebuilding = FALSE /\ rebuildReadDone = {}
    /\ rebuildBuf = [p \in Paths |-> 1] /\ rebuildSnapSeq = [p \in Paths |-> 0] /\ scanFrom = 0
    /\ clientPhase = "idle" /\ clientPinnedWarmRev = 0
    /\ fetchedShards = {} /\ clientAppliedOverlay = FALSE
    /\ clientDisk = [p \in Paths |-> 0] /\ hydratedSnapshot = [p \in Paths |-> 0]

ServerWrite(p) ==
    /\ writeCount < MaxWrites
    /\ \E newVal \in {0, writeCount + 2} :
        /\ newVal # disk[p]
        /\ disk' = [disk EXCEPT ![p] = newVal]
        /\ overlay' = [overlay EXCEPT ![p] = [
               kind |-> IF newVal = 0 THEN "deleted" ELSE "modified",
               seq  |-> @.seq + 1
           ]]
    /\ writeCount' = writeCount + 1 /\ prevRev' = rev /\ rev' = rev + 1
    /\ UNCHANGED <<rebuildCount, warmBase, warmRev, rebuildVars, clientVars>>

\* Snapshot per-path overlay seq BEFORE reading disk so concurrent edits survive rebuild (Audit 2 H4).
\* A rebuild may join an in-flight scan only if no write landed since that scan began.
RebuildStart ==
    /\ ~rebuilding /\ rebuildCount < MaxRebuilds
    /\ \E p \in Paths : overlay[p].kind # "none"
    /\ rebuilding' = TRUE
    /\ rebuildReadDone' = IF scanFrom = writeCount THEN rebuildReadDone ELSE {}
    /\ rebuildSnapSeq' = [p \in Paths |-> overlay[p].seq]
    /\ UNCHANGED <<packVars, rebuildBuf, scanFrom, clientVars>>

\* Reads also run outside a rebuild, modelling a cold/warm request scan a later rebuild may join.
ScanReadPath(p) ==
    /\ p \notin rebuildReadDone
    /\ rebuildBuf' = [rebuildBuf EXCEPT ![p] = disk[p]]
    /\ rebuildReadDone' = rebuildReadDone \cup {p}
    /\ scanFrom' = IF rebuildReadDone = {} THEN writeCount ELSE scanFrom
    /\ UNCHANGED <<packVars, rebuilding, rebuildSnapSeq, clientVars>>

Folded == {p \in Paths : overlay[p].kind # "none" /\ overlay[p].seq = rebuildSnapSeq[p]}

\* Seq-guarded overlay clear (Audit 2 H4). Rev only moves when the commit folds overlay paths a
\* pinned hydration may have suppressed, so a no-op rebuild keeps pinned shard fetches valid.
RebuildCommit ==
    /\ rebuilding /\ rebuildReadDone = Paths
    /\ warmBase' = rebuildBuf /\ prevRev' = rev
    /\ rev' = (IF Folded # {} THEN rev + 1 ELSE rev) /\ warmRev' = rev'
    /\ rebuildCount' = rebuildCount + 1
    /\ overlay' = [p \in Paths |->
           IF overlay[p].seq = rebuildSnapSeq[p]
           THEN [kind |-> "none", seq |-> overlay[p].seq]
           ELSE overlay[p]
       ]
    /\ rebuilding' = FALSE /\ rebuildReadDone' = {}
    /\ UNCHANGED <<disk, writeCount, rebuildBuf, rebuildSnapSeq, scanFrom, clientVars>>

ClientBeginHydration ==
    /\ clientPhase \in {"idle", "hydrated"}
    /\ clientPhase' = "fetching_shards" /\ clientPinnedWarmRev' = warmRev
    /\ fetchedShards' = {} /\ clientAppliedOverlay' = FALSE
    /\ clientDisk' = [p \in Paths |-> 0] /\ hydratedSnapshot' = [p \in Paths |-> 0]
    /\ UNCHANGED <<packVars, rebuildVars>>

\* Parallel shard fetch in arbitrary order; 409 aborts cleanly on warmRev mismatch (Audit 2 H1).
ClientFetchShard(s) ==
    /\ clientPhase = "fetching_shards" /\ s \notin fetchedShards
    /\ IF warmRev # clientPinnedWarmRev THEN
           /\ clientPhase' = "idle" /\ clientPinnedWarmRev' = 0
           /\ fetchedShards' = {} /\ clientDisk' = [p \in Paths |-> 0]
       ELSE
           /\ clientDisk' = [p \in Paths |-> IF ShardOf(p) = s THEN warmBase[p] ELSE clientDisk[p]]
           /\ fetchedShards' = fetchedShards \cup {s}
           /\ UNCHANGED <<clientPhase, clientPinnedWarmRev>>
    /\ UNCHANGED <<packVars, rebuildVars, clientAppliedOverlay, hydratedSnapshot>>

\* Terminal overlay runs only AFTER all base shards finish (Audit 2 H3).
ClientApplyTerminalOverlay ==
    /\ clientPhase = "fetching_shards" /\ fetchedShards = Shards
    /\ IF warmRev # clientPinnedWarmRev THEN
           /\ clientPhase' = "idle" /\ clientPinnedWarmRev' = 0 /\ fetchedShards' = {}
           /\ clientAppliedOverlay' = FALSE
           /\ clientDisk' = [p \in Paths |-> 0] /\ hydratedSnapshot' = [p \in Paths |-> 0]
       ELSE
           /\ clientDisk' = [p \in Paths |->
                  IF overlay[p].kind # "none" THEN disk[p] ELSE clientDisk[p]]
           /\ hydratedSnapshot' = disk /\ clientAppliedOverlay' = TRUE /\ clientPhase' = "hydrated"
           /\ UNCHANGED <<clientPinnedWarmRev, fetchedShards>>
    /\ UNCHANGED <<packVars, rebuildVars>>

Next ==
    \/ \E p \in Paths : ServerWrite(p) \/ ScanReadPath(p)
    \/ RebuildStart \/ RebuildCommit
    \/ ClientBeginHydration \/ (\E s \in Shards : ClientFetchShard(s)) \/ ClientApplyTerminalOverlay

Spec == Init /\ [][Next]_vars

MonotonicRevision == rev >= prevRev /\ rev >= warmRev
EffectivePack(p) == IF overlay[p].kind = "none" THEN warmBase[p] ELSE disk[p]
NoLostUpdateDuringRebuild == \A p \in Paths : EffectivePack(p) = disk[p]
NoStaleOverwriteOnHydration ==
    /\ (clientAppliedOverlay => fetchedShards = Shards)
    /\ (clientPhase = "hydrated" =>
          /\ fetchedShards = Shards /\ clientAppliedOverlay
          /\ \A p \in Paths : clientDisk[p] = hydratedSnapshot[p])

================================================================================
