import { nativeContext } from './context.mjs';

// Suspend only around external I/O. All original validation, HTTPS address
// pinning, response caps and provider error handling remain in the core module.
// The workspace lease stays released for the entire model response: while the
// upstream is thinking or streaming, other members must be able to commit, and
// no per-chunk acquire/release churn may hit the platform API. The lease is
// reacquired before the stream reports completion, failure, or cancellation so
// the caller resumes with the latest committed workspace.
export async function withSuspendedProvider(operation) {
  const context = nativeContext();
  await context.suspend();
  let response;
  try {
    response = await operation();
  } catch (error) {
    await context.resume();
    throw error;
  }
  if (!response.body) {
    await context.resume();
    return response;
  }
  const reader = response.body.getReader();
  let finished = false;
  let resuming;
  const resumeOnce = () => {
    if (!finished) {
      finished = true;
      resuming = context.resume();
    }
    return resuming;
  };
  const body = new ReadableStream(
    {
      async pull(controller) {
        let result;
        try {
          result = await reader.read();
        } catch (error) {
          try {
            await resumeOnce();
          } catch (resumeError) {
            error = resumeError;
          }
          controller.error(error);
          return;
        }
        if (!result.done) {
          controller.enqueue(result.value);
          return;
        }
        try {
          await resumeOnce();
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
      async cancel(reason) {
        let failure;
        try {
          await reader.cancel(reason);
        } catch (error) {
          failure = error;
        }
        try {
          await resumeOnce();
        } catch (error) {
          if (!failure) failure = error;
        }
        if (failure) throw failure;
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
