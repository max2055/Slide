import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
  type preHandlerHookHandler,
} from 'fastify';
import type { ActorContext, InstanceAccessLevel } from '../../src/auth/actor-context.js';

export interface TestActorOverrides {
  principalKind?: 'user' | 'service';
  userId?: number;
  username?: string;
  roles?: readonly string[];
  permissions?: readonly string[];
  sessionVersion?: number;
  instanceScopes?: Readonly<Record<number, InstanceAccessLevel>>;
  requestId?: string;
  resourceBoundary?: ActorContext['resourceBoundary'];
}

export function createTestActor(overrides: TestActorOverrides = {}): ActorContext {
  return {
    principalKind: overrides.principalKind ?? 'user',
    userId: overrides.userId ?? 1,
    username: overrides.username ?? 'test-admin',
    roles: overrides.roles ?? ['admin'],
    permissions: overrides.permissions ?? ['*'],
    sessionVersion: overrides.sessionVersion ?? 1,
    instanceScopes: overrides.instanceScopes ?? {},
    requestId: overrides.requestId ?? 'test-request',
    ...(overrides.resourceBoundary ? { resourceBoundary: overrides.resourceBoundary } : {}),
  };
}

export interface CreateTestAppOptions {
  actor?: ActorContext | TestActorOverrides | null;
  verifyToken?: preHandlerHookHandler;
}

export interface TestAppHandle {
  app: FastifyInstance;
  actor: ActorContext | null;
  verifyToken: preHandlerHookHandler;
  close(): Promise<void>;
}

export type RouteRegistrar = (
  app: FastifyInstance,
  verifyToken: preHandlerHookHandler,
) => Promise<void> | void;

export async function createTestApp(
  registerRoutes: RouteRegistrar,
  options: CreateTestAppOptions = {},
): Promise<TestAppHandle> {
  const app = Fastify({ logger: false });
  const actor =
    options.actor === null
      ? null
      : options.actor && 'userId' in options.actor && 'permissions' in options.actor && 'sessionVersion' in options.actor
        ? (options.actor as ActorContext)
        : createTestActor(options.actor ?? {});

  const verifyToken: preHandlerHookHandler =
    options.verifyToken ??
    (async (request: FastifyRequest, reply) => {
      if (!actor) {
        return reply.code(401).send({ error: 'UNAUTHORIZED' });
      }
      (request as FastifyRequest & { user?: ActorContext }).user = actor;
    });

  await registerRoutes(app, verifyToken);
  await app.ready();

  let closed = false;
  return {
    app,
    actor,
    verifyToken,
    async close() {
      if (closed) return;
      closed = true;
      await app.close();
    },
  };
}
