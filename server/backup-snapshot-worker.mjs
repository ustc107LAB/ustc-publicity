import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
let source, snapshot;
try {
  source = new DatabaseSync(workerData.source, { readOnly: true });
  source.exec('PRAGMA busy_timeout=5000');
  source.prepare('VACUUM INTO ?').run(workerData.target);
  snapshot = new DatabaseSync(workerData.target, { readOnly: true });
  const attachments = snapshot.prepare(workerData.attachmentListSql).all();
  parentPort.postMessage({ ok: true, attachments });
} catch (error) {
  parentPort.postMessage({ ok: false, error: { message: error.message } });
} finally {
  snapshot?.close();
  source?.close();
}
