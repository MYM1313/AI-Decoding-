import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  executeAnalyzePracticeRequest,
  getClientIpForNodeRequest,
  readJsonBodyFromNodeRequest,
  sendJsonResponse,
  setStandardApiHeaders,
} from '../../server/practiceHandler.ts';

export default async function handler(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse
): Promise<void> {
  const method = (req.method || 'GET').toUpperCase();

  if (method === 'OPTIONS') {
    setStandardApiHeaders(res);
    res.setHeader('Allow', 'POST');
    res.statusCode = 204;
    res.end();
    return;
  }

  if (method !== 'POST') {
    sendJsonResponse(
      res,
      405,
      { error: 'Method not allowed. Use POST.', code: 'METHOD_NOT_ALLOWED' },
      { Allow: 'POST' }
    );
    return;
  }

  const parsedBody = await readJsonBodyFromNodeRequest(req);
  if (!parsedBody.ok) {
    sendJsonResponse(res, parsedBody.status, {
      error: parsedBody.error,
      code: parsedBody.code,
    });
    return;
  }

  const abortController = new AbortController();
  const onResClose = () => {
    if (!res.writableFinished) {
      abortController.abort();
    }
  };
  res.on('close', onResClose);

  try {
    const clientIp = getClientIpForNodeRequest(req);
    const outcome = await executeAnalyzePracticeRequest(
      parsedBody.body,
      clientIp,
      abortController.signal
    );
    if (!res.writableEnded && !res.destroyed) {
      sendJsonResponse(res, outcome.status, outcome.body, outcome.headers);
    }
  } finally {
    res.off('close', onResClose);
  }
}
