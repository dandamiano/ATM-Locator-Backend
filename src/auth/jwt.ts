import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { AppError } from '../http/errors.js';

export type Role =
  | 'bank_admin'
  | 'bank_operator'
  | 'queue_reporter'
  | 'platform_admin'
  | 'platform_analyst';

export type JwtClaims = {
  sub: string;
  role: Role;
  bank_id?: string | null;
  /** The session (user_sessions row) the token belongs to; signing out ends it. */
  sid?: string;
  /** Set on the short token that only allows the second sign-in step. */
  purpose?: 'mfa';
  exp?: number;
};

export type AuthUser = {
  id: string;
  role: Role;
  bankId: string | null;
  /** Missing only on tokens from before sessions were recorded. */
  sessionId?: string;
  displayName?: string;
};

/** Minutes the person has to enter the code from their authenticator app. */
const MFA_TOKEN_SEC = 5 * 60;

export function signAccessToken(user: AuthUser): {
  accessToken: string;
  expiresIn: number;
} {
  const expiresIn = config.jwtExpiresSec;
  const payload: JwtClaims = {
    sub: user.id,
    role: user.role,
    bank_id: user.bankId,
    sid: user.sessionId,
  };
  const accessToken = jwt.sign(payload, config.jwtSecret, { expiresIn });
  return { accessToken, expiresIn };
}

export function verifyAccessToken(token: string): AuthUser {
  try {
    const decoded = jwt.verify(token, config.jwtSecret) as JwtClaims;
    if (decoded.purpose) throw new Error('Not an access token');
    return {
      id: decoded.sub,
      role: decoded.role,
      bankId: decoded.bank_id ?? null,
      sessionId: decoded.sid,
    };
  } catch {
    throw new AppError('unauthorized', 'Invalid or expired token');
  }
}

/** After a correct password, when the account also needs a code: allows only that step. */
export function signMfaToken(userId: string): string {
  const payload = { sub: userId, purpose: 'mfa' };
  return jwt.sign(payload, config.jwtSecret, { expiresIn: MFA_TOKEN_SEC });
}

export function verifyMfaToken(token: string): string {
  try {
    const decoded = jwt.verify(token, config.jwtSecret) as JwtClaims;
    if (decoded.purpose !== 'mfa') throw new Error('Not a sign-in step token');
    return decoded.sub;
  } catch {
    throw new AppError('unauthorized', 'The sign-in took too long. Enter your password again.');
  }
}
