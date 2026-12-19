// Worker thread for align audit's transcript reader (engine/audit-scan.ts workerRunner). It receives one batch of files,
// reads each with scanFile, posts each file's result as soon as it is done, then posts "done". It writes nothing and
// opens no ledger: what it returns is usage counts and folder names, never transcript text.
import { parentPort } from "node:worker_threads";
import { scanFile, type AuditWorkerReply, type AuditWorkerRequest } from "../engine/audit-scan.ts";

const port = parentPort;
if (port) {
  port.on("message", async (req: AuditWorkerRequest) => {
    try {
      const manifests = new Map(req.manifests);
      for (const { index, file } of req.files) {
        const result = await scanFile(file, req.deadline, manifests);
        port.postMessage({ type: "file", index, result } satisfies AuditWorkerReply);
      }
      port.postMessage({ type: "done" } satisfies AuditWorkerReply);
    } catch (err) {
      port.postMessage({ type: "error", message: String((err as Error)?.message ?? err) } satisfies AuditWorkerReply);
    }
  });
}
