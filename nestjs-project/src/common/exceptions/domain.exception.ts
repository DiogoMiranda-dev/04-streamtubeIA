export abstract class DomainException extends Error {
  constructor(
    public readonly errorCode: string,
    public readonly httpStatus: number,
    message: string,
  ) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class EmailAlreadyExistsException extends DomainException {
  constructor() {
    super('EMAIL_ALREADY_EXISTS', 409, 'Email is already registered');
  }
}

export class InvalidCredentialsException extends DomainException {
  constructor() {
    super('INVALID_CREDENTIALS', 401, 'Invalid email or password');
  }
}

export class EmailNotConfirmedException extends DomainException {
  constructor() {
    super('EMAIL_NOT_CONFIRMED', 403, 'Email address has not been confirmed');
  }
}

export class InvalidTokenException extends DomainException {
  constructor() {
    super('INVALID_TOKEN', 401, 'Token is invalid');
  }
}

export class TokenExpiredException extends DomainException {
  constructor() {
    super('TOKEN_EXPIRED', 401, 'Token has expired');
  }
}

export class TokenReuseDetectedException extends DomainException {
  constructor() {
    super(
      'TOKEN_REUSE_DETECTED',
      401,
      'Token reuse detected — all sessions revoked',
    );
  }
}

// ---------------------------------------------------------------------------
// Fase 03 — Vídeos
// ---------------------------------------------------------------------------

export class ChannelNotFoundException extends DomainException {
  constructor() {
    super('CHANNEL_NOT_FOUND', 404, 'Channel not found for the current user');
  }
}

export class VideoNotFoundException extends DomainException {
  constructor() {
    super('VIDEO_NOT_FOUND', 404, 'Video not found');
  }
}

export class VideoAccessDeniedException extends DomainException {
  constructor() {
    super('VIDEO_ACCESS_DENIED', 403, 'You do not own this video');
  }
}

export class VideoNotReadyException extends DomainException {
  constructor() {
    super('VIDEO_NOT_READY', 409, 'Video is not ready yet');
  }
}

export class VideoInvalidStateException extends DomainException {
  constructor(action: string, status: string) {
    super(
      'VIDEO_INVALID_STATE',
      409,
      `Cannot ${action} a video in status "${status}"`,
    );
  }
}

export class VideoTooLargeException extends DomainException {
  constructor(maxBytes: number) {
    super(
      'VIDEO_TOO_LARGE',
      413,
      `Video exceeds the maximum allowed size of ${maxBytes} bytes`,
    );
  }
}

export class InvalidVideoFileException extends DomainException {
  constructor(reason: string) {
    super('INVALID_VIDEO_FILE', 400, reason);
  }
}

export class InvalidUploadPartsException extends DomainException {
  constructor(reason: string) {
    super('INVALID_UPLOAD_PARTS', 400, reason);
  }
}

export class RangeNotSatisfiableException extends DomainException {
  constructor() {
    super('RANGE_NOT_SATISFIABLE', 416, 'Requested range not satisfiable');
  }
}
