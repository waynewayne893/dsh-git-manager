export class GitManagerError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'GitManagerError';
    this.code = code;
    this.details = details;
  }
}

export function fail(code, message, details) {
  throw new GitManagerError(code, message, details);
}

export function asGitManagerError(error) {
  if (error instanceof GitManagerError) return error;
  const wrapped = new GitManagerError('INTERNAL_ERROR', 'Git Manager operation failed');
  wrapped.cause = error;
  return wrapped;
}
