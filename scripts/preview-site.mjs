import { createNativeTestWorkspace } from './native-test-workspace.mjs';

const workspace = await createNativeTestWorkspace({
  demo: true,
  assistantCredentialKey: 'local-preview-fixture-credential-key-at-least-32-characters',
});
console.log(`Qoder native local preview: ${workspace.base}`);
console.log(
  'Isolated in-memory platform simulation; no live .env, database, uploads or external backend.',
);
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await workspace.close();
}
process.on('SIGINT', () => close().then(() => process.exit()));
process.on('SIGTERM', () => close().then(() => process.exit()));
