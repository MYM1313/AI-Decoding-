import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  getNaraRouterStatusPayload,
  sendJsonResponse,
  setStandardApiHeaders,
} from '../../server/practiceHandler.ts';

export default function handler(req: IncomingMessage, res: ServerResponse): void {
  const method = (req.method || 'GET').toUpperCase();

  if (method === 'OPTIONS') {
    setStandardApiHeaders(res);
    res.setHeader('Allow', 'GET');
    res.statusCode = 204;
    res.end();
    return;
  }

  if (method !== 'GET') {
    sendJsonResponse(
      res,
      405,
      { error: 'Method not allowed. Use GET.', code: 'METHOD_NOT_ALLOWED' },
      { Allow: 'GET' }
    );
    return;
  }

  sendJsonResponse(res, 200, getNaraRouterStatusPayload());
}
