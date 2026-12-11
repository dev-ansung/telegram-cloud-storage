// Stable error mapping and response envelope (TECHNICAL.md §11.2).

export interface ErrorEnvelope {
  error: { code: string; message: string; request_id: string };
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  requestId: string,
): Response {
  const body: ErrorEnvelope = { error: { code, message, request_id: requestId } };
  return Response.json(body, { status });
}

export function notImplementedResponse(requestId: string): Response {
  return errorResponse(
    501,
    "not_implemented",
    "This endpoint is part of the scaffold only and is not implemented yet.",
    requestId,
  );
}
