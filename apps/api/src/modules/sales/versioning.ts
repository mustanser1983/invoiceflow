import { ConflictException, HttpException, HttpStatus } from '@nestjs/common';

/**
 * Optimistic locking for draft edits (ARCHITECTURE_AND_API.md §7): PATCH must send
 * `If-Match: <version>` and fails with 409 if someone else saved first.
 */
export function parseIfMatch(header: string | undefined): number {
  const value = header?.replace(/^W\//, '').replace(/"/g, '').trim();
  if (!value || !/^\d+$/.test(value)) {
    throw new HttpException(
      {
        code: 'VERSION_REQUIRED',
        message: 'Send the document version in an If-Match header',
      },
      HttpStatus.PRECONDITION_REQUIRED,
    );
  }
  return Number(value);
}

export function assertVersion(current: number, expected: number): void {
  if (current !== expected) {
    throw new ConflictException({
      code: 'VERSION_CONFLICT',
      message: 'This document was changed by someone else. Reload it and try again.',
    });
  }
}
