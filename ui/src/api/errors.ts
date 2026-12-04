/** One field-level problem of a 422 response. */
export interface ErrorDetail {
  path: string;
  message: string;
}

/** A failed API call: the HTTP status plus the `{error: {code, message, request_id, details}}` body. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  readonly details: ErrorDetail[];

  constructor(status: number, code: string, message: string, requestId: string | null = null, details: ErrorDetail[] = []) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
  }

  /** True for network failures (no response at all). */
  get isNetwork(): boolean {
    return this.status === 0;
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError;
}

/** A readable one-line message for any thrown value. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

function normalizeDetails(raw: unknown): ErrorDetail[] {
  if (!Array.isArray(raw)) return [];
  const out: ErrorDetail[] = [];
  for (const item of raw) {
    if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const path = typeof rec.path === "string" ? rec.path : Array.isArray(rec.loc) ? rec.loc.join(".") : "";
      const message = typeof rec.message === "string" ? rec.message : typeof rec.msg === "string" ? rec.msg : "";
      if (message) out.push({ path, message });
    }
  }
  return out;
}

/** Builds an ApiError from a failed response, tolerating bodies that are not the documented envelope. */
export async function errorFromResponse(response: Response): Promise<ApiError> {
  const requestId = response.headers.get("X-Request-Id");
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    /* not JSON */
  }
  const envelope = body && typeof body === "object" ? (body as Record<string, unknown>).error : undefined;
  if (envelope && typeof envelope === "object") {
    const rec = envelope as Record<string, unknown>;
    return new ApiError(
      response.status,
      typeof rec.code === "string" ? rec.code : `HTTP_${response.status}`,
      typeof rec.message === "string" ? rec.message : response.statusText || "Request failed",
      typeof rec.request_id === "string" ? rec.request_id : requestId,
      normalizeDetails(rec.details),
    );
  }
  // FastAPI's own validation shape: {detail: [{loc, msg}]}
  const detail = body && typeof body === "object" ? (body as Record<string, unknown>).detail : undefined;
  if (Array.isArray(detail)) {
    const details = normalizeDetails(detail);
    return new ApiError(response.status, "VALIDATION_ERROR", details[0]?.message ?? "The request is not valid", requestId, details);
  }
  return new ApiError(response.status, `HTTP_${response.status}`, response.statusText || "Request failed", requestId);
}
