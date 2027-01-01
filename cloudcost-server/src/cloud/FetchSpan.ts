import { Span } from "@opentelemetry/sdk-trace";
import { OTelTracer } from "../OTelContext";

export interface FetchSpanOptions<T> {
  errorOf?: (result: T) => string | undefined;
}

/**
 * Own the lifecycle of a provider fetch span: start the child span, run the
 * fetch, set ERROR status on a thrown error or a non-fatal error result, end
 * the span exactly once and re-throw thrown errors.
 */
export async function WithFetchSpan<T>(
  name: string,
  parentSpan: Span,
  fn: (span: Span) => Promise<T>,
  options: FetchSpanOptions<T> = {},
): Promise<T> {
  const span = OTelTracer().startSpan(name, parentSpan);
  try {
    const result = await fn(span);
    const error = options.errorOf?.(result);
    if (error !== undefined) {
      span.setStatus({ code: 2, message: error });
    }
    span.end();
    return result;
  } catch (err) {
    span.setStatus({ code: 2, message: (err as Error).message });
    span.end();
    throw err;
  }
}
