import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Duplex, Readable } from "node:stream";
import { prepareChildRuntimeFailure } from "../../infra/child-runtime-viability.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { toErrorObject } from "../../infra/errors.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { sleep } from "../../utils/sleep.js";
import { joinProcessCompletionAndOutput } from "../decoded-output.js";
import type { SpawnResult } from "../exec-result.js";
import { pipeProcessOutput } from "../pipe-output.js";
import {
  createServiceChildControlSender,
  spawnServiceChildRelay,
} from "../spawn-broker/relay-integration.js";
import { createProcessAdapterEvents } from "./adapters/process-events.js";
import { getInheritedProcessLineageFds } from "./inherited-process-lineage.js";
import {
  createCleanupExpiryError,
  createServiceChildCleanupDeadline,
} from "./service-child-cleanup-deadline.js";
import { createServiceChildCleanupTrace } from "./service-child-cleanup-trace.js";
import { readServiceChildControl } from "./service-child-control-reader.js";
import { isOwnedProcessGroupGone } from "./service-child-group-ownership.js";
import { createOutputRelay } from "./service-child-output-relay.js";
import type { ServiceChildAnchorMessage } from "./service-child-protocol.js";
import {
  createPreReadyDiagnosis,
  isTransportCloseError,
  routeControlLine,
  routeRelayMessage,
  unlessTransportClose,
} from "./service-child-relay-diagnostics.js";
import { createServiceChildHandOff } from "./service-child-relay-hand-off.js";
import {
  assertServiceChildSpawn,
  createServiceChildStart,
  grantServiceChildLaunch,
  prepareServiceChildRelay,
  startServiceChildRelayInput,
  type ServiceChildRelayAdapter,
  type ServiceChildRelayParams,
} from "./service-child-relay-preparation.js";
import {
  createServiceChildRelayRetirement,
  retainServiceChildNativeCustody,
  retireAnchor,
  stopServiceChildOwner,
} from "./service-child-relay-retirement.js";
import type { AwaitedStdoutConsumer, ProcessAdapterStartup } from "./types.js";

// The anchor writes its final control byte immediately before it exits, so a
// no-receipt control EOF can precede the child `exit` event by a few ms. Bound
// how long the failure line waits for that exit; never a pre-readiness deadline.
const ANCHOR_EXIT_OBSERVATION_MS = 200;

type CommandTreeSignal = "SIGTERM" | "SIGKILL";
type CommandCleanup = NonNullable<SpawnResult["cleanup"]>;
type CommandRelayStartup = ProcessAdapterStartup<ServiceChildRelayAdapter> & {
  stdout: Readable | null;
  stderr: Readable | null;
  readonly killed: boolean;
  result: ReturnType<ServiceChildRelayAdapter["wait"]>;
  cleanup: Promise<CommandCleanup>;
};

type CommandRelayOptions = {
  bindOwner?: (owner: ChildProcess) => void;
  signal?: AbortSignal;
  killSignal: CommandTreeSignal;
  forceKillAfterDelay?: number;
};

export function createServiceChildRelayAdapter(
  params: ServiceChildRelayParams & { stdoutConsumption: "awaited" },
): Promise<ProcessAdapterStartup<ServiceChildRelayAdapter & AwaitedStdoutConsumer>>;
export function createServiceChildRelayAdapter(
  params: ServiceChildRelayParams & { prepareTargetSpawn: () => Promise<void> },
  commandOptions: CommandRelayOptions,
): Promise<CommandRelayStartup>;
export function createServiceChildRelayAdapter(
  params: ServiceChildRelayParams,
): Promise<ProcessAdapterStartup<ServiceChildRelayAdapter>>;
export async function createServiceChildRelayAdapter(
  input: ServiceChildRelayParams,
  commandOptions?: CommandRelayOptions,
) {
  const generation = randomUUID();
  const constructionStartedAt = performance.now();
  const params: ServiceChildRelayParams =
    commandOptions && getInheritedProcessLineageFds().length > 0
      ? { ...input, retainNativeCustody: true, releaseOnRootExit: undefined }
      : input;
  using preparation = prepareServiceChildRelay(params);
  const { useWindowsJobAnchor, useLinuxSubreaper, retainNativeCustody, controlFd, lineageFd } =
    preparation;

  if (commandOptions && params.retainNativeCustody && !retainNativeCustody) {
    throw new Error(
      "The job did not start because this build cannot track every process it launches. " +
        "Install and start the full OpenClaw Gateway on Linux, then retry the job there. " +
        "Learn more at https://docs.openclaw.ai/platforms/linux#cli-and-ssh-alternative",
    );
  }
  assertServiceChildSpawn(params);
  const { child, cleanup, transportReady } = spawnServiceChildRelay({
    ...preparation.spawn,
    onSpawnCleanup: params.onSpawnCleanup,
  });
  if (transportReady) {
    await transportReady;
  }

  // SAFETY: a defined controlFd was reserved as a pipe in this exact spawn stdio array.
  const control = controlFd === undefined ? null : (child.stdio[controlFd] as Duplex | null);
  // SAFETY: lineageFd was reserved as a pipe in this exact spawn stdio array.
  const lineage = lineageFd === undefined ? null : (child.stdio[lineageFd] as Readable | null);
  if (
    !child.connected ||
    (!useWindowsJobAnchor && (!control || !lineage || !child.stdout || !child.stderr))
  ) {
    stopServiceChildOwner(child, useLinuxSubreaper);
    let error = new Error(
      "service child cleanup identity lost: lifecycle channels were not created",
    );
    error = (await prepareChildRuntimeFailure({ error })) ?? error;
    cleanup.completion.reject(error);
    throw error;
  }
  const events = createProcessAdapterEvents();
  const outputFailure = (stream: "stdout" | "stderr", error: Error) => {
    resultError ??= error;
    events.emitError(error, stream);
    settleWait();
  };
  const stdoutRelay = createOutputRelay(
    child.stdout ?? undefined,
    Boolean(commandOptions),
    params.stdoutConsumption === "awaited"
      ? () => requestedSignal !== "SIGKILL" && kill("SIGKILL")
      : undefined,
    (error) => outputFailure("stdout", error),
  );
  const stderrRelay = createOutputRelay(
    child.stderr ?? undefined,
    Boolean(params.stderrDestination || commandOptions),
    undefined,
    (error) => outputFailure("stderr", error),
  );
  commandOptions?.bindOwner?.(child);
  const unpipeStderr =
    child.stderr && params.stderrDestination
      ? pipeProcessOutput(child.stderr, params.stderrDestination, (error) =>
          events.emitError(error, "stderr"),
        )
      : undefined;
  // A pre-`ready` anchor death leaves `observedError=none`: the anchor's own reason is
  // not a process error, a control error, or lineage EOF. Capture the anchor's first
  // stderr line so the no-receipt diagnosis can carry it instead of guessing. Bounded
  // to one line and only meaningful before readiness; a later line is ordinary command
  // output and must not be reattributed to the anchor. Skipped when stderr is piped to a
  // dedicated destination (the consumer there owns the stream).
  const preReady = createPreReadyDiagnosis(
    { child, control, lineage, generation, useLinuxSubreaper, constructionStartedAt },
    params.stderrDestination ? undefined : stderrRelay,
    () => state === "starting",
  );
  if (!params.terminateOnHostLoss) {
    child.stdin?.on("error", (error) => events.emitError(error, "stdin"));
  }

  let state: "starting" | "active" | "closing" | "closed" | "identity-lost" = "starting";
  let startIssued = false;
  let constructionAbortedBeforeStart = false;
  const isTerminal = () => state === "closed" || state === "identity-lost";
  const isRunning = () => state === "starting" || state === "active";
  const outputEnded = () => stdoutRelay.ended && stderrRelay.ended;
  let commandPid: number | undefined;
  let anchorPid: number | undefined = useLinuxSubreaper ? child.pid : undefined;
  let outboundSequence = 0;
  let inboundSequence = 0;
  let rootResult: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let resultError: Error | undefined;
  let closingReceipt: "process-group" | "linux-subreaper" | undefined;
  let controlError: Error | undefined;
  let childError: Error | undefined;
  let childDisconnected = false;
  let childExited = false;
  const custody = retainNativeCustody
    ? retainServiceChildNativeCustody({
        child,
        generation,
        nextSequence: () => ++outboundSequence,
        onLost: (message) => loseIdentity(message),
      })
    : undefined;
  const relayExit = createDeferredCore();
  const lineageEnd = createDeferredCore();
  let requestedSignal: CommandTreeSignal | undefined;
  let deliveredSignal: CommandTreeSignal | undefined;
  let killed = false;
  let forceReceived = false;
  let retirementDeferred = false;
  const abortCommand = () => kill(commandOptions?.killSignal);
  let waitError: Error | undefined;
  const startup = createDeferredCore();
  const resultCompletion = createDeferredCore<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>();
  void startup.promise.catch(() => {});
  const constructionAbort = createDeferredCore<never>();
  void constructionAbort.promise.catch(() => {});
  const rejectStartup = (error: Error) => {
    startup.reject(error);
    if (commandOptions) {
      constructionAbort.reject(error);
    }
  };
  let startupErrorAckDelivery: Promise<void> | undefined;
  let completionSettled = false;
  void Promise.allSettled([resultCompletion.promise, cleanup.outcome]).then(() => {
    completionSettled = true;
    cleanupDeadline.clear();
    commandOptions?.signal?.removeEventListener("abort", abortCommand);
  });

  const settleWait = () => {
    retirement.reconcile();
    const error = resultError ?? (rootResult ? undefined : waitError);
    if (error) {
      if (!rootResult && waitError && params.stdoutConsumption === "awaited") {
        stdoutRelay.clear();
        child.stdout?.resume();
      }
      resultCompletion.reject(error);
      return;
    }
    if (!rootResult || !outputEnded() || (requestedSignal && !isTerminal())) {
      return;
    }
    resultCompletion.resolve(rootResult);
  };
  const recordExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (!rootResult && !resultError) {
      rootResult = { code, signal };
      events.emitExit(code, signal);
    }
    settleWait();
  };

  for (const stream of [child.stdout, child.stderr]) {
    stream?.once("end", settleWait);
    stream?.once("close", settleWait);
  }

  const rejectCleanup = (reason: unknown) => {
    settleWait();
    cleanup.completion.reject(reason);
    if (!params.ownedWorker) {
      lineage?.destroy();
    }
    if (!useWindowsJobAnchor && child.connected) {
      child.disconnect();
    }
  };

  const loseIdentity = (message: string, options?: ErrorOptions) => {
    if (isTerminal()) {
      return;
    }
    state = "identity-lost";
    waitError = new Error(`service child cleanup identity lost: ${message}`, options);
    try {
      events.emitError(waitError, "process");
    } catch (error) {
      waitError = toErrorObject(error, "service child cleanup error observer failed");
    }
    if (!commandPid) {
      rejectStartup(waitError);
    }
    rejectCleanup(waitError);
  };

  const expireCleanup = () => {
    if (completionSettled) {
      return;
    }
    traceCleanup("cleanup-expired");
    const expiredState = state;
    const error = createCleanupExpiryError(
      {
        closingReceipt: !closingReceipt,
        controlClose: !control?.closed,
        relayExit: !childExited,
        lineageEof: !lineage?.readableEnded,
        extinctionUnconfirmed: state !== "closed",
        stdoutEnd: !stdoutRelay.ended,
        stderrEnd: !stderrRelay.ended,
      },
      {
        generation,
        relayPid: child.pid,
        anchorPid,
        commandPid,
        treeOwnership: useLinuxSubreaper ? "linux-subreaper" : "process-group",
      },
      retirement.diagnostics(),
    );
    resultError ??= error;
    rejectStartup(error);
    resultCompletion.reject(error);
    cleanup.completion.reject(error);
    try {
      loseIdentity(error.message);
    } finally {
      if (retirementDeferred) {
        retireAnchor(child, anchorPid, expiredState, skipRetire, control, loseIdentity);
      }
      control?.destroy();
      if (!params.ownedWorker) {
        lineage?.destroy();
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
  };
  const skipRetire = Boolean(custody || commandOptions);
  const traceCleanup = createServiceChildCleanupTrace(() => ({
    anchorPid,
    commandPid,
    state,
    hasRootResult: rootResult !== undefined,
    rootCode: rootResult?.code,
    rootSignal: rootResult?.signal,
    closingReceipt,
    lineageClosed: lineage?.readableEnded,
    stdoutEnded: stdoutRelay.ended,
    stderrEnded: stderrRelay.ended,
    controlClosed: control?.closed,
    ownerExited: childExited,
    retirementSkipped: skipRetire,
  }));
  const cleanupDeadline = createServiceChildCleanupDeadline({
    enabled: () => !useWindowsJobAnchor && !completionSettled,
    expire: expireCleanup,
    force: (hard) => {
      if (!hard) {
        kill();
        return;
      }
      traceCleanup("retirement-deadline");
      if (forceReceived) {
        retirementDeferred = true;
        return;
      }
      retireAnchor(child, anchorPid, state, skipRetire, control, loseIdentity);
    },
  });
  const recordControlError = (error: unknown) => {
    controlError ??= toErrorObject(error, "service child control delivery failed");
    cleanupDeadline.begin();
  };
  const recordAuthorityError = (error: unknown, fallback: string) =>
    custody ? recordControlError(error) : loseIdentity(toErrorObject(error, fallback).message);

  const sendControlMessage = createServiceChildControlSender({
    child,
    getControl: () => control,
    useWindowsJobAnchor,
    startup: startup.promise,
    cleanup: cleanup.completion.promise,
    generation,
    nextSequence: () => ++outboundSequence,
  });

  const handOff = createServiceChildHandOff(child, generation, sendControlMessage, {
    lineage,
    useLinuxSubreaper,
    outputs: [stdoutRelay, stderrRelay],
  });

  const anchorGone = () =>
    useLinuxSubreaper || (anchorPid !== undefined && isOwnedProcessGroupGone(anchorPid));
  const retirement = createServiceChildRelayRetirement({
    child,
    generation,
    nextSequence: () => ++outboundSequence,
    startedAt: () => cleanupDeadline.startedAt!,
    anchorGone: () => {
      try {
        return anchorGone();
      } catch {
        return false;
      }
    },
    canRetire: () =>
      (!useLinuxSubreaper || closingReceipt === "linux-subreaper") &&
      (!custody || custody.confirmed) &&
      state === "closing" &&
      control?.closed === true &&
      lineage?.readableEnded === true &&
      outputEnded() &&
      performance.now() < cleanupDeadline.at!,
  });

  lineage?.once("end", () => {
    lineageEnd.resolve();
    retirement.reconcile();
    if (!isRunning()) {
      return;
    }
    void sendControlMessage({ type: "lineage-closed" }).catch((error: unknown) => {
      // A control channel that is already closed cannot receive this notification,
      // so its write failure carries no new fact: the close itself is what
      // finishPosixAuthority reports, with the full pre-ready diagnosis
      // (readiness=, anchorPid=, ...). Charging the write failure here (identity
      // loss is first-wins) would replace that line with the bare
      // `service child control pipe is closed`. Only a failure on a channel that
      // is still open is news. The Windows Job anchor has no control pipe and
      // keeps its IPC delivery failure authoritative.
      // A transport-level write failure (the peer anchor is already gone) is not
      // news either, even when the local socket is not yet marked destroyed: the
      // close itself is what finishPosixAuthority reports, with the full pre-ready
      // diagnosis. Charging it (identity loss is first-wins) would replace that
      // line with the bare errno text (`write EPIPE`) before it can be built.
      const notificationIsAuthoritative =
        useWindowsJobAnchor ||
        (control !== null && !control.destroyed && !isTransportCloseError(error));
      if ((state === "starting" || state === "active") && notificationIsAuthoritative) {
        recordAuthorityError(error, "lineage notification failed");
      }
    });
  });
  lineage?.once("error", (error) => loseIdentity("lineage observation failed", { cause: error }));
  lineage?.once("close", () => {
    if (!lineage.readableEnded) {
      loseIdentity("lineage reader closed before EOF");
    }
  });
  lineage?.resume();

  let startDelivered = false;
  let constructionAbortRequested = false;
  const onConstructionAbort = () => {
    if (constructionAbortRequested) {
      return;
    }
    constructionAbortRequested = true;
    if (!startIssued && !useWindowsJobAnchor) {
      // No start frame was written, so the relay never spawned an anchor or
      // command. The killed owner is the entire tree; retained custody can close.
      constructionAbortedBeforeStart = true;
      cleanupDeadline.begin();
      stopServiceChildOwner(child, false);
      custody?.confirm();
    } else if (startDelivered && !useWindowsJobAnchor) {
      // A delivered start lets the anchor cancel its own group and return a closing
      // receipt, so cleanup can prove extinction instead of rejecting forever.
      kill("SIGKILL");
    } else {
      stopServiceChildOwner(child, useLinuxSubreaper);
      // The anchor may still be cleaning its group after relay loss. Keep that
      // uncertainty observable; a later receipt cannot prove this aborted startup extinct.
      loseIdentity("construction aborted");
    }
    constructionAbort.reject(waitError ?? new Error("service child construction aborted"));
  };

  const commandNeverStarted = () => constructionAbortedBeforeStart && !startIssued && childExited;
  const finishAuthorityClose = (missingReceiptError: () => string) => {
    if (state === "closed" || state === "identity-lost") {
      return;
    }
    if (!closingReceipt && !custody?.confirmed && !commandNeverStarted()) {
      loseIdentity(missingReceiptError());
      return;
    }
    state = "closed";
    if (!commandPid && requestedSignal) {
      const error = new Error("Command stopped during startup");
      startup.reject(error);
      constructionAbort.reject(error);
    }
    recordExit(null, requestedSignal ?? null);
    cleanup.completion.resolve();
    if (retirement.result) {
      cleanupDeadline.budget?.warn(
        "service child relay required forced retirement; cleanup completed",
      );
    }
  };

  const finishPosixAuthority = async () => {
    // Identity loss or a confirmed close is already decided, so the observation
    // wait below must not hold the authority close open behind a timer.
    if (isTerminal()) {
      return;
    }
    // A no-receipt control EOF is charged as identity loss the instant it fires,
    // but the anchor writes its final control byte just before it exits, so that
    // EOF can precede the child `exit` event by a few ms. Give the exit a bounded
    // chance to arrive first so the failure line can tell an anchor crash from a
    // transport split. This only delays the failure line, never a success path or
    // a pre-readiness deadline.
    if ((!closingReceipt || !anchorPid) && !childExited) {
      await Promise.race([relayExit.promise, sleep(ANCHOR_EXIT_OBSERVATION_MS)]);
    }
    // Built lazily: the liveness probe is only meaningful (and only cheap) on the
    // no-receipt failure path, never on a confirmed close.
    // Before `ready`, a transport-close control error (a failed `stdin-end` write, or the
    // socket's own EPIPE) is the close itself, not news: keep the full diagnosis instead.
    traceCleanup("authority-close-observed");
    const missingReceiptError = () =>
      childError?.message ??
      (state === "starting" && isTransportCloseError(controlError)
        ? undefined
        : controlError?.message) ??
      preReady.describe(state, childExited, childError, controlError, anchorPid, commandPid);
    retirement.reconcile();
    if (isTerminal()) {
      return;
    }
    if (custody) {
      cleanupDeadline.begin();
      await custody.wait(cleanup.completion.promise);
      if (waitError) {
        return;
      }
      if (!closingReceipt) {
        state = "closing";
        if (!rootResult && !requestedSignal) {
          resultError ??= new Error("service child anchor exited before its command result");
          startup.reject(resultError);
          settleWait();
        }
      }
    }
    const noCommandProof = commandNeverStarted();
    if (noCommandProof) {
      state = "closing";
    } else if (!anchorPid || (!closingReceipt && !custody?.confirmed)) {
      loseIdentity(missingReceiptError());
      return;
    } else if (useLinuxSubreaper && closingReceipt !== "linux-subreaper" && !custody?.confirmed) {
      loseIdentity("native owner closed without kernel descendant extinction");
      return;
    }
    if (!lineage?.readableEnded) {
      const lineageBound = createDeferredCore();
      const lineageWaitMs = cleanupDeadline.lineageWaitMs;
      const boundTimer =
        lineageWaitMs === undefined
          ? undefined
          : setTimeout(() => setImmediate(() => lineageBound.resolve()), lineageWaitMs);
      await Promise.race([
        lineageEnd.promise,
        cleanup.completion.promise,
        lineageBound.promise,
      ]).finally(() => clearTimeout(boundTimer));
      if (!lineage?.readableEnded && state === "closing") {
        expireCleanup();
        return;
      }
    }
    for (;;) {
      if (state !== "closing") {
        return;
      }
      retirement.reconcile();
      if (childExited) {
        let extinct = useLinuxSubreaper || noCommandProof;
        try {
          // Native mode already supplied its kernel certificate; never probe its PGID.
          extinct ||= anchorPid !== undefined && isOwnedProcessGroupGone(anchorPid);
        } catch (cause) {
          loseIdentity("owned process group disappearance could not be confirmed", { cause });
          return;
        }
        if (extinct) {
          finishAuthorityClose(missingReceiptError);
          return;
        }
      }
      const remainingMs = cleanupDeadline.at! - performance.now();
      if (remainingMs <= 0 && childExited) {
        expireCleanup();
        return;
      }
      await Promise.race([
        ...(remainingMs > 0 ? [sleep(Math.min(100, remainingMs))] : []),
        ...(!childExited ? [relayExit.promise] : []),
        cleanup.completion.promise,
      ]);
    }
  };

  const handleAnchorMessage = (message: ServiceChildAnchorMessage) => {
    if (message.generation !== generation || message.sequence <= inboundSequence) {
      loseIdentity("stale anchor generation or sequence");
      return;
    }
    inboundSequence = message.sequence;
    if (message.type === "prepared" && state === "starting" && start.type === "prepare") {
      grantServiceChildLaunch({
        params,
        initiateLaunch,
        isStarting: () => state === "starting" && !constructionAbortRequested && !requestedSignal,
        sendControlMessage,
        // Covers the `launch` write and the refusal path's `cancel` write alike.
        onError: unlessTransportClose((error) => {
          if (state === "starting" || state === "active") {
            loseIdentity(String(error));
          }
        }),
        onRefused: (cause) => {
          cleanupDeadline.begin();
          startup.reject(cause);
        },
      });
    } else if (message.type === "ready" && state === "starting") {
      if ((message.treeOwnership === "linux-subreaper") !== useLinuxSubreaper) {
        loseIdentity("process owner did not admit the selected ownership contract");
        return;
      }
      commandPid = message.commandPid;
      anchorPid = useLinuxSubreaper && !retainNativeCustody ? child.pid : message.anchorPid;
      state = "active";
      startup.resolve();
    } else if (message.type === "root-result") {
      stdin?.destroy?.();
      recordExit(message.code, message.signal);
      traceCleanup("root-result-received");
    } else if (message.type === "cancel-received") {
      forceReceived = true;
    } else if (message.type === "stdin-closed") {
      stdin?.destroy?.();
    } else if (message.type === "worker-message" && params.ownedWorker) {
      try {
        params.onWorkerMessage?.(message.message);
      } catch {}
    } else if (message.type === "result-error") {
      resultError ??= new Error(`service child result unavailable: ${message.error}`);
      settleWait();
    } else if (message.type === "output" || message.type === "output-end") {
      const output = message.stream === "stdout" ? stdoutRelay : stderrRelay;
      if (message.type === "output-end") {
        output.end();
      } else if (output.push(message.chunk)) {
        return;
      } else {
        resultError ??= new Error(
          `service child ${message.stream} exceeded its pre-subscription buffer`,
        );
      }
      settleWait();
    } else if (message.type === "closing" || message.type === "released") {
      if (isTerminal()) {
        return;
      }
      if (message.type === "released" && (!preparation.releaseOnRootExit || state !== "active")) {
        return;
      }
      if (message.forced) {
        deliveredSignal = "SIGKILL";
      }
      if (message.type === "released") {
        state = "closed";
        handOff.accept(message.survivors, message.sequence);
        settleWait();
        cleanup.completion.resolve();
        return;
      }
      closingReceipt = message.descendantsReaped === true ? "linux-subreaper" : "process-group";
      state = "closing";
      traceCleanup("closing-received");
      cleanupDeadline.begin();
      if (useLinuxSubreaper && closingReceipt === "linux-subreaper") {
        retirement.request();
      } else {
        retirement.reconcile();
      }
      if (control) {
        void sendControlMessage({
          type: "closing-ack",
          closingSequence: message.sequence,
        }).catch(recordControlError);
      }
    } else if (message.type === "startup-error") {
      const syscall = message.errorDetails?.syscall;
      if (syscall === "spawn" || syscall?.startsWith("spawn ")) {
        refuseLaunch();
      }
      anchorPid ??= message.anchorPid;
      cleanupDeadline.begin();
      if (useWindowsJobAnchor || anchorPid !== undefined) {
        startup.reject(Object.assign(new Error(message.error), message.errorDetails));
      } else {
        loseIdentity(message.error);
      }
      startupErrorAckDelivery = sendControlMessage({ type: "startup-error-ack" });
      void startupErrorAckDelivery.catch(
        unlessTransportClose((error) =>
          loseIdentity(toErrorObject(error, "startup error acknowledgement failed").message),
        ),
      );
    }
  };

  if (control) {
    readServiceChildControl(
      control,
      (line) => routeControlLine(line, handleAnchorMessage, loseIdentity),
      () => {
        kill("SIGKILL");
        loseIdentity("control pipe pending line exceeded cap");
        stopServiceChildOwner(child, useLinuxSubreaper);
      },
    );
    const finishControl = cleanup.bindAuthorityClose(finishPosixAuthority, (reason) => {
      state = "identity-lost";
      waitError = toErrorObject(reason, "service child authority close failed");
      startup.reject(reason);
      rejectCleanup(reason);
    });
    control.once("end", finishControl);
    control.once("close", () => {
      if (!control.readableEnded) {
        finishControl();
      }
    });
    control.on("error", recordControlError);
  }

  child.on("message", (raw: unknown) =>
    routeRelayMessage(
      raw,
      useWindowsJobAnchor,
      generation,
      handleAnchorMessage,
      (error) => retirement.recordSignalError(error),
      loseIdentity,
      () => custody?.confirm(),
    ),
  );
  child.once("error", (error) => {
    childError ??= error;
    events.emitError(error, "process");
  });
  const finishChildAuthority = () => {
    if (useWindowsJobAnchor && childDisconnected && childExited && !isTerminal()) {
      finishAuthorityClose(
        () =>
          childError?.message ?? "Windows service child anchor exited without a closing receipt",
      );
    }
  };
  child.once("disconnect", () => {
    childDisconnected = true;
    finishChildAuthority();
  });
  child.once("exit", (code, signal) => {
    childExited = true;
    retirement.observeExit(code, signal);
    relayExit.resolve();
    params.abortSignal?.removeEventListener("abort", onConstructionAbort);
    finishChildAuthority();
  });

  const start = createServiceChildStart(params, preparation, generation, Boolean(control));
  if (commandOptions) {
    start.detachedPayload = true;
  }
  const { stdin, ready, initiateLaunch, refuseLaunch } = startServiceChildRelayInput({
    params,
    preparation,
    child,
    start,
    startup: startup.promise,
    constructionAbort: constructionAbort.promise,
    cleanup: cleanup.promise,
    onConstructionAbort,
    onStartIssued: () => {
      startIssued = true;
    },
    onStartDelivered: () => {
      startDelivered = true;
    },
    getStartupAcknowledgement: () => startupErrorAckDelivery,
    getWaitError: () => waitError,
    hasCommand: () => Boolean(commandPid),
    sendControl: sendControlMessage,
    onControlError: recordControlError,
    onInputError: (error) => {
      events.emitError(error, "stdin");
      if (commandOptions && !hasErrnoCode(error, "EPIPE")) {
        resultError ??= error;
        settleWait();
      }
    },
    retire: () => {
      void stdoutRelay.drain();
      unpipeStderr?.();
      void stderrRelay.drain();
      if (
        constructionAbortRequested &&
        (startDelivered || constructionAbortedBeforeStart) &&
        !useWindowsJobAnchor
      ) {
        return;
      }
      stopServiceChildOwner(child, useLinuxSubreaper, commandPid ? kill : undefined);
    },
  });
  void ready.catch(() => {});

  function kill(signal: NodeJS.Signals = "SIGKILL") {
    if (handOff.receipt) {
      return;
    }
    const normalized = signal === "SIGTERM" ? "SIGTERM" : "SIGKILL";
    const starting =
      state === "starting" && (commandOptions !== undefined || constructionAbortRequested);
    const active = (state === "active" || starting) && !custody?.confirmed;
    if (starting) {
      cleanupDeadline.begin();
    }
    cleanupDeadline.cancel(normalized, active ? commandOptions?.forceKillAfterDelay : undefined);
    if (normalized === "SIGKILL") {
      retirement.request();
    }
    if (
      !active ||
      ((commandOptions !== undefined || constructionAbortRequested) &&
        (requestedSignal === normalized || requestedSignal === "SIGKILL"))
    ) {
      return;
    }
    requestedSignal = normalized;
    traceCleanup("cancel-requested", normalized);
    if (commandOptions) {
      killed ||= commandPid !== undefined && !rootResult;
      stdin?.destroy?.();
    }
    const sent = () => {
      if (deliveredSignal !== "SIGKILL") {
        deliveredSignal = normalized;
      }
    };
    if (custody && normalized === "SIGKILL") {
      void custody.force().then(sent, recordControlError);
      return;
    }
    void sendControlMessage({
      type: "cancel",
      signal: normalized,
    }).then(sent, (error: unknown) => {
      // Delivery can fail after the anchor has already sent its closing receipt.
      if (
        (state === "active" || (state === "starting" && starting)) &&
        !isTransportCloseError(error)
      ) {
        recordAuthorityError(error, "service child cancellation failed");
      }
    });
  }

  let startGate: Promise<void> | undefined;
  let startGateClosed = false;
  const openStartGate = params.ownedWorker
    ? () => {
        if (startGateClosed || state !== "active" || requestedSignal) {
          return Promise.reject(new Error("worker lifecycle closed before startup"));
        }
        return (startGate ??= sendControlMessage({ type: "worker-start" }));
      }
    : undefined;

  const adapter: ServiceChildRelayAdapter = {
    memoryRootPid: child.pid,
    get pid() {
      return params.ownedWorker ? anchorPid : commandPid;
    },
    stdin,
    oomScoreWrapperSelected: params.oomScoreWrapperSelected,
    supportsRawOutput: !useWindowsJobAnchor,
    onStdout: stdoutRelay.subscribe,
    ...(stdoutRelay.consume ? { consumeStdout: stdoutRelay.consume } : {}),
    onStderr: stderrRelay.subscribe,
    onExit: events.onExit,
    onError: events.onError,
    wait: async () => {
      const output = stdoutRelay.drain();
      void stderrRelay.drain();
      settleWait();
      return output
        ? await joinProcessCompletionAndOutput(resultCompletion.promise, output)
        : await resultCompletion.promise;
    },
    ...(useLinuxSubreaper ? { treeOwnership: "linux-subreaper" as const } : {}),
    waitForExtinction: () => cleanup.promise.then(() => handOff.receipt),
    ...(preparation.releaseOnRootExit && {
      release: () => handOff.request(state === "active", cleanup.outcome),
    }),
    confirmExtinction: () =>
      state === "closed" ||
      Boolean(
        !useWindowsJobAnchor &&
        !useLinuxSubreaper &&
        anchorPid &&
        childExited &&
        lineage?.readableEnded &&
        outputEnded() &&
        anchorGone(),
      ),
    get cleanupResult() {
      return state === "closed" ? retirement.result : undefined;
    },
    kill,
    openStartGate,
    closeStartGate: params.ownedWorker
      ? () => {
          startGateClosed = true;
          void sendControlMessage({ type: "worker-close" }).catch((error: unknown) => {
            if (state === "active" && !isTransportCloseError(error)) {
              loseIdentity("worker startup channel could not be closed", { cause: error });
            }
          });
        }
      : undefined,
    dispose: () => {
      if (unpipeStderr) {
        unpipeStderr();
        child.stderr?.destroy();
      }
      stdoutRelay.clear();
      stderrRelay.clear();
      events.clear();
    },
  };
  if (!commandOptions) {
    return { adapter, ready };
  }
  commandOptions.signal?.addEventListener("abort", abortCommand, { once: true });
  if (commandOptions.signal?.aborted) {
    abortCommand();
  }
  const exited = ready.then(() => adapter.wait());
  const completion = exited
    .then(
      ({ code, signal }) => code === 0 && !signal && outputEnded(),
      () => false,
    )
    .then(async (cleanExit): Promise<CommandCleanup> => {
      try {
        if (!requestedSignal && state !== "closed") {
          if (cleanExit) {
            await handOff.request(state === "active", cleanup.outcome);
          }
          if (!handOff.receipt && !closingReceipt && !custody?.confirmed) {
            kill("SIGKILL");
          }
        }
        await cleanup.promise;
        return deliveredSignal === "SIGKILL"
          ? "forced"
          : deliveredSignal
            ? "cooperative"
            : "normal";
      } catch {
        return "uncertain";
      } finally {
        adapter.dispose();
      }
    });
  const result = exited.catch(async (error: unknown) => {
    if ((rootResult || requestedSignal) && (await completion) === "uncertain") {
      return rootResult ?? { code: null, signal: null };
    }
    throw error;
  });
  void result.catch(() => {});
  return {
    adapter,
    ready,
    stdout: child.stdout,
    stderr: child.stderr,
    get killed() {
      return killed;
    },
    result,
    cleanup: completion,
  } satisfies CommandRelayStartup;
}
