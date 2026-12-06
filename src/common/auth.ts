import jwt from 'jsonwebtoken';
import type { NextFunction, Request, Response } from 'express';
import { config } from './config';
import { forbidden, unauthorized } from './errors';

export const ROLES = [
  'candidate',
  'admin', // board / IT cell: runs the cycle, publishes results
  'controller', // controller of examinations: centres, allocation, attendance
  'finance',
  'expert', // subject experts: answer keys, objections
  'reviewer', // manual answer-sheet review
  'hub', // scanning hub upload client
  'department', // recruiting department
  'helpdesk',
] as const;
export type Role = (typeof ROLES)[number];

export interface AuthUser {
  sub: string;
  name: string;
  role: Role;
  applicantId?: string;
  departmentCode?: string;
  hubId?: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function signToken(user: AuthUser, ttl = '12h') {
  return jwt.sign(user, config.jwtSecret, { expiresIn: ttl } as jwt.SignOptions);
}

// Reads the bearer token if present. Routes decide whether they need one.
export function parseAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) {
    try {
      req.user = jwt.verify(header.slice(7), config.jwtSecret) as AuthUser;
    } catch {
      // An invalid token is treated like no token; protected routes reject it.
    }
  }
  next();
}

export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(unauthorized());
    // admin can do everything an operator can, but is never a candidate.
    if (roles.includes(req.user.role) || (req.user.role === 'admin' && !roles.every((r) => r === 'candidate'))) {
      return next();
    }
    next(forbidden(`Requires role: ${roles.join(' or ')}`));
  };
}

export function candidateId(req: Request): string {
  if (req.user?.role !== 'candidate' || !req.user.applicantId) throw forbidden('Candidates only');
  return req.user.applicantId;
}
