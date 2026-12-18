/**
 * Sign-up and sign-in with bcrypt password hashes and short-lived JWTs.
 * The user id always comes from the verified token, never from the request body.
 */
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { ulid } from 'ulid';
import type { NextFunction, Request, Response } from 'express';
import { badRequest, conflict, credentialsSchema, unauthorized, type Deps } from '@reportflow/core';

export interface AuthedRequest extends Request {
  userId?: string;
}

const TOKEN_TTL = '1h';

export function authService(deps: Deps, secret: string) {
  const issue = (userId: string, email: string) => jwt.sign({ email }, secret, { subject: userId, expiresIn: TOKEN_TTL, algorithm: 'HS256' });

  return {
    async signup(body: unknown) {
      const parsed = credentialsSchema.safeParse(body);
      if (!parsed.success) throw badRequest('Use a valid email and a password of at least 8 characters', parsed.error.issues);
      const { email, password } = parsed.data;
      const user = { userId: `usr_${ulid()}`, email, passwordHash: await bcrypt.hash(password, 10), createdAt: new Date().toISOString() };
      if (!(await deps.users.create(user))) throw conflict('An account with this email already exists');
      deps.logger.info({ userId: user.userId, event: 'user.signup' }, 'user signed up');
      return { token: issue(user.userId, email), user: { userId: user.userId, email } };
    },

    async login(body: unknown) {
      const parsed = credentialsSchema.safeParse(body);
      if (!parsed.success) throw unauthorized('Wrong email or password');
      const user = await deps.users.getByEmail(parsed.data.email);
      // Compare even when the user does not exist, so response time does not reveal which emails exist.
      const ok = await bcrypt.compare(parsed.data.password, user?.passwordHash ?? '$2b$10$invalidinvalidinvalidinvalidinvalidinvalidinvalidinv');
      if (!user || !ok) throw unauthorized('Wrong email or password');
      return { token: issue(user.userId, user.email), user: { userId: user.userId, email: user.email } };
    },

    /** Express middleware: requires `Authorization: Bearer <jwt>`. */
    requireUser(req: AuthedRequest, _res: Response, next: NextFunction) {
      const header = req.headers.authorization ?? '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      try {
        const payload = jwt.verify(token, secret, { algorithms: ['HS256'] });
        if (typeof payload === 'string' || !payload.sub) throw new Error('bad token');
        req.userId = payload.sub;
        next();
      } catch {
        next(unauthorized('Your session has expired. Sign in again.'));
      }
    },
  };
}
