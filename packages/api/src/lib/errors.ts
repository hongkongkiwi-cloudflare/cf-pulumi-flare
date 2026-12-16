export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export const badRequest = (message: string) => new ApiError(400, message);
export const unauthorized = (message = 'unauthorized') => new ApiError(401, message);
export const forbidden = (message = 'forbidden') => new ApiError(403, message);
export const notFound = (message = 'not found') => new ApiError(404, message);
export const conflict = (message = 'conflict') => new ApiError(409, message);
export const tooLarge = (message = 'payload too large') => new ApiError(413, message);
export const unsupported = (message = 'unsupported') => new ApiError(400, message);

export function errorBody(status: number, message: string): { code: number; message: string } {
  return { code: status, message };
}
