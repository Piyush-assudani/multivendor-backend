export class ApiError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}
export const bad = (m) => { throw new ApiError(400, m); };
export const missing = (m = 'Not found. It may have been removed.') => { throw new ApiError(404, m); };
