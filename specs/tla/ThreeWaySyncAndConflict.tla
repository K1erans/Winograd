------------------------ MODULE ThreeWaySyncAndConflict ------------------------
EXTENDS Naturals

CONSTANTS MaxVer
Val == 0..MaxVer

VARIABLES
    L, R, O, nextVer, localDirExists, rehydrating, watchPending,
    recPhase, recSnapL, recSnapR, recSnapO,
    hold, holdL, holdR, holdO,
    silentOverwrite, echoUpload, remoteDeletedByMissingDir

recVars   == <<recPhase, recSnapL, recSnapR, recSnapO>>
holdVars  == <<hold, holdL, holdR, holdO>>
latchVars == <<silentOverwrite, echoUpload, remoteDeletedByMissingDir>>
vars      == <<L, R, O, nextVer, localDirExists, rehydrating, watchPending,
               recPhase, recSnapL, recSnapR, recSnapO,
               hold, holdL, holdR, holdO,
               silentOverwrite, echoUpload, remoteDeletedByMissingDir>>

TypeOK ==
    /\ {L, R, O, recSnapL, recSnapR, recSnapO, holdL, holdR, holdO} \subseteq Val
    /\ nextVer \in 2..(MaxVer + 1)
    /\ {localDirExists, rehydrating, watchPending, hold,
        silentOverwrite, echoUpload, remoteDeletedByMissingDir} \subseteq BOOLEAN
    /\ recPhase \in {"idle", "scanned", "applying_r2l", "uploading_l2r"}
    /\ (~localDirExists => L = 0)

Init ==
    /\ L = 1 /\ R = 1 /\ O = 1 /\ nextVer = 2
    /\ localDirExists = TRUE /\ rehydrating = FALSE /\ watchPending = FALSE
    /\ recPhase = "idle" /\ recSnapL = 0 /\ recSnapR = 0 /\ recSnapO = 0
    /\ hold = FALSE /\ holdL = 0 /\ holdR = 0 /\ holdO = 0
    /\ silentOverwrite = FALSE /\ echoUpload = FALSE /\ remoteDeletedByMissingDir = FALSE

LocalUserEdit ==
    /\ localDirExists
    /\ \/ (nextVer <= MaxVer /\ L' = nextVer /\ nextVer' = nextVer + 1)
       \/ (L # 0 /\ L' = 0 /\ UNCHANGED nextVer)
    /\ watchPending' = TRUE /\ rehydrating' = FALSE
    /\ UNCHANGED <<R, O, localDirExists, recVars, holdVars, latchVars>>

RemoteAgentEdit ==
    /\ \/ (nextVer <= MaxVer /\ R' = nextVer /\ nextVer' = nextVer + 1)
       \/ (R # 0 /\ R' = 0 /\ UNCHANGED nextVer)
    /\ UNCHANGED <<L, O, localDirExists, rehydrating, watchPending, recVars, holdVars, latchVars>>

\* State-based echo absorption: L = O short-circuits with zero upload.
WatcherProcess ==
    /\ watchPending /\ localDirExists /\ ~hold /\ recPhase = "idle"
    /\ watchPending' = FALSE
    /\ IF L = O THEN UNCHANGED recVars
       ELSE /\ recPhase' = "uploading_l2r" /\ recSnapL' = L /\ recSnapR' = R /\ recSnapO' = O
    /\ UNCHANGED <<L, R, O, nextVer, localDirExists, rehydrating, holdVars, latchVars>>

ReconcileStart ==
    /\ localDirExists /\ ~hold /\ recPhase = "idle"
    /\ recPhase' = "scanned" /\ recSnapL' = L /\ recSnapR' = R /\ recSnapO' = O
    /\ UNCHANGED <<L, R, O, nextVer, localDirExists, rehydrating, watchPending, holdVars, latchVars>>

ReconcileDecide ==
    /\ recPhase = "scanned" /\ ~hold
    /\ IF recSnapL = recSnapR THEN
           /\ O' = recSnapL /\ recPhase' = "idle" /\ rehydrating' = FALSE /\ UNCHANGED holdVars
       ELSE IF recSnapL = recSnapO /\ recSnapR # recSnapO THEN
           /\ recPhase' = "applying_r2l" /\ UNCHANGED <<O, rehydrating, holdVars>>
       ELSE IF recSnapR = recSnapO /\ recSnapL # recSnapO THEN
           /\ recPhase' = "uploading_l2r" /\ UNCHANGED <<O, rehydrating, holdVars>>
       ELSE
           /\ hold' = TRUE /\ holdL' = recSnapL /\ holdR' = recSnapR /\ holdO' = recSnapO
           /\ recPhase' = "idle" /\ UNCHANGED <<O, rehydrating>>
    /\ UNCHANGED <<L, R, nextVer, localDirExists, watchPending, recSnapL, recSnapR, recSnapO, latchVars>>

\* Pre-write local hash check prevents clobbering concurrent local edits (Audit 3 H1).
ApplyR2L ==
    /\ recPhase = "applying_r2l" /\ recPhase' = "idle"
    /\ IF ~localDirExists \/ hold THEN
           UNCHANGED <<L, O, rehydrating, watchPending, holdVars, silentOverwrite>>
       ELSE IF L # recSnapL THEN
           IF L = recSnapR THEN
               /\ O' = recSnapR /\ rehydrating' = FALSE
               /\ UNCHANGED <<L, watchPending, holdVars, silentOverwrite>>
           ELSE
               /\ hold' = TRUE /\ holdL' = L /\ holdR' = recSnapR /\ holdO' = recSnapO
               /\ UNCHANGED <<L, O, rehydrating, watchPending, silentOverwrite>>
       ELSE
           /\ silentOverwrite' = (silentOverwrite \/ (L # O))
           /\ L' = recSnapR /\ O' = recSnapR /\ rehydrating' = FALSE /\ watchPending' = TRUE
           /\ UNCHANGED holdVars
    /\ UNCHANGED <<R, nextVer, localDirExists, recSnapL, recSnapR, recSnapO,
                   echoUpload, remoteDeletedByMissingDir>>

\* CAS If-Match against ancestor recSnapO; 409 enters Conflict Hold preserving both sides.
UploadL2R ==
    /\ recPhase = "uploading_l2r" /\ recPhase' = "idle"
    /\ IF ~localDirExists \/ hold THEN
           UNCHANGED <<R, O, holdVars, latchVars>>
       ELSE IF R = recSnapO THEN
           /\ echoUpload' = (echoUpload \/ (recSnapL = recSnapO))
           /\ silentOverwrite' = (silentOverwrite \/ (R # O))
           /\ remoteDeletedByMissingDir' =
                (remoteDeletedByMissingDir \/ (rehydrating /\ R # 0 /\ recSnapL = 0))
           /\ R' = recSnapL /\ O' = recSnapL /\ UNCHANGED holdVars
       ELSE IF recSnapL = R THEN
           /\ O' = R /\ UNCHANGED <<R, holdVars, latchVars>>
       ELSE
           /\ hold' = TRUE /\ holdL' = recSnapL /\ holdR' = R /\ holdO' = recSnapO
           /\ UNCHANGED <<R, O, latchVars>>
    /\ UNCHANGED <<L, nextVer, localDirExists, rehydrating, watchPending, recSnapL, recSnapR, recSnapO>>

\* Keep Local: CAS If-Match against reviewed holdR; reject stale 409 without blind retry (Audit 3 H4).
ResolveKeepLocal ==
    /\ hold /\ localDirExists /\ recPhase = "idle"
    /\ IF R = holdR THEN
           /\ silentOverwrite' = (silentOverwrite \/ (R # holdR))
           /\ R' = L /\ O' = L /\ hold' = FALSE /\ holdL' = 0 /\ holdR' = 0 /\ holdO' = 0
       ELSE IF L = R THEN
           /\ O' = L /\ hold' = FALSE /\ holdL' = 0 /\ holdR' = 0 /\ holdO' = 0
           /\ UNCHANGED <<R, silentOverwrite>>
       ELSE
           /\ holdL' = L /\ holdR' = R /\ UNCHANGED <<R, O, hold, holdO, silentOverwrite>>
    /\ UNCHANGED <<L, nextVer, localDirExists, rehydrating, watchPending, recVars,
                   echoUpload, remoteDeletedByMissingDir>>

ResolveKeepRemote ==
    /\ hold /\ localDirExists /\ recPhase = "idle"
    /\ IF L = holdL THEN
           /\ silentOverwrite' = (silentOverwrite \/ (L # holdL))
           /\ L' = holdR /\ O' = holdR /\ watchPending' = TRUE
           /\ hold' = FALSE /\ holdL' = 0 /\ holdR' = 0 /\ holdO' = 0
       ELSE IF L = R THEN
           /\ O' = L /\ hold' = FALSE /\ holdL' = 0 /\ holdR' = 0 /\ holdO' = 0
           /\ UNCHANGED <<L, watchPending, silentOverwrite>>
       ELSE
           /\ holdL' = L /\ holdR' = R /\ UNCHANGED <<L, O, watchPending, hold, holdO, silentOverwrite>>
    /\ UNCHANGED <<R, nextVer, localDirExists, rehydrating, recVars,
                   echoUpload, remoteDeletedByMissingDir>>

LocalDirRemoved ==
    /\ localDirExists /\ recPhase = "idle"
    /\ localDirExists' = FALSE /\ L' = 0 /\ rehydrating' = TRUE /\ watchPending' = FALSE
    /\ hold' = FALSE /\ holdL' = 0 /\ holdR' = 0 /\ holdO' = 0
    /\ UNCHANGED <<R, O, nextVer, recVars, latchVars>>

\* Missing-dir rehydration clears stale persisted O before reconciling (Audit 3 C2).
RehydrateMissingDir ==
    /\ ~localDirExists
    /\ localDirExists' = TRUE /\ L' = 0 /\ O' = 0 /\ watchPending' = FALSE /\ recPhase' = "idle"
    /\ hold' = FALSE /\ holdL' = 0 /\ holdR' = 0 /\ holdO' = 0
    /\ UNCHANGED <<R, nextVer, rehydrating, recSnapL, recSnapR, recSnapO, latchVars>>

Next ==
    \/ LocalUserEdit \/ RemoteAgentEdit \/ WatcherProcess
    \/ ReconcileStart \/ ReconcileDecide \/ ApplyR2L \/ UploadL2R
    \/ ResolveKeepLocal \/ ResolveKeepRemote
    \/ LocalDirRemoved \/ RehydrateMissingDir

Spec == Init /\ [][Next]_vars

NoSilentOverwrite == ~silentOverwrite
NoEchoUpload == ~echoUpload /\ (recPhase = "uploading_l2r" => recSnapL # recSnapO)
HoldPreservesBothSides == hold => (holdL # holdR /\ recPhase = "idle")
MissingDirNeverDeletesRemote ==
    ~remoteDeletedByMissingDir /\ (~localDirExists => recPhase # "uploading_l2r")

================================================================================
