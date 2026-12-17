import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendJsonResponse } from '../server/practiceHandler.ts';

export default function handler(_req: IncomingMessage, res: ServerResponse): void {
  sendJsonResponse(res, 404, {
    error: 'API endpoint not found.',
    code: 'NOT_FOUND',
  });
}
