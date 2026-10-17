import { body, isMultipart, multipart } from './http-body.mjs';
import { MAX_ATTACHMENT_BYTES, MAX_MULTIPART_UPLOAD_BYTES } from './attachments.mjs';
import { fail } from './validation.mjs';

// Chat and Work share upload parsing and failure cleanup, with distinct payload limits.
export async function readAssistantInput(req, { uploadDir, attachmentService, maxBytes, message }) {
  if (!isMultipart(req)) return { input: await body(req, maxBytes), uploaded: [] };
  const parsed = await multipart(req, {
    uploadDir,
    maxBytes: MAX_MULTIPART_UPLOAD_BYTES,
    maxFileBytes: MAX_ATTACHMENT_BYTES,
    maxFields: 1,
    maxFieldBytes: maxBytes,
  });
  try {
    if (typeof parsed.fields.payload !== 'string') fail(400, message);
    const input = JSON.parse(parsed.fields.payload);
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, message);
    return { input, uploaded: parsed.files };
  } catch (error) {
    await attachmentService.removeIncomingUploads(parsed.files);
    if (error.status) throw error;
    fail(400, message);
  }
}
