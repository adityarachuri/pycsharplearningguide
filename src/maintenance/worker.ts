/**
 * Worker entry point (wrangler `main`). Thin wiring only — all logic lives in
 * ./maintenance and ./maintenanceDo so it stays unit-testable.
 */

import { handleRequest, type Env } from './maintenance';
import { MaintenanceDO } from './maintenanceDo';

export { MaintenanceDO };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
};
