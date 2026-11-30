/**
 * Graceful shutdown: stop taking new HTTP, abort active SDK runs and
 * wait for their terminal writes, drain the DB pool, exit. Docker
 * gives ~10s after SIGTERM before SIGKILL - the bounded path here
 * lands well inside that window.
 *
 * Built from what it closes rather than reaching for module state, so a
 * test can hand it fakes and watch the order things happen in.
 */

export interface ShutdownDependencies {
  /** The HTTP server, or null if it is not listening yet. */
  getServer: () => { close: () => void } | null;
  abortAllAndWait: () => Promise<void>;
  closeDb: () => Promise<void>;
  exit: (code: number) => void;
}

/**
 * Returns the signal handler. Only the first signal does anything: a
 * second SIGTERM while shutting down must not abort or close twice.
 */
export function createShutdown(deps: ShutdownDependencies): (signal: string) => Promise<void> {
  let shuttingDown = false;

  return async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;

    shuttingDown = true;
    console.log(`Received ${signal}, shutting down gracefully`);

    const server = deps.getServer();

    if (server) {
      server.close();
    }

    try {
      await deps.abortAllAndWait();
    } catch (err) {
      console.error("Error aborting SDK processes:", err);
    }

    try {
      await deps.closeDb();
    } catch (err) {
      console.error("Error closing DB pool:", err);
    }

    console.log("Shutdown complete");
    deps.exit(0);
  };
}
