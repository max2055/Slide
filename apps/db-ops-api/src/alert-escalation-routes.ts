import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import { z } from "zod";
import { ActorAuthenticationError, actorContextService, type ActorContext } from "./auth/actor-context.js";
import { hasPermission } from "./auth/require-permission.js";
import { alertEscalationService } from "./alert-escalation-service.js";
import { SLIDE_MONITORING_CUTOVER } from "./monitoring/hertzbeat/cutover.js";

export async function registerAlertEscalationRoute(
  app: FastifyInstance,
  verify: preHandlerHookHandler,
  options: { retired?: boolean } = {},
) {
  app.post("/api/alerts/:id/escalate", { preHandler: [verify] }, async (req: any, reply) => {
    reply.header("Cache-Control", "private, no-store");
    if (options.retired) {
      const actor = req.user as ActorContext | undefined;
      if (!actor) return reply.code(401).send({ error: "ESCALATION_AUTH" });
      try {
        const live = await actorContextService.revalidateActor(actor, req.id);
        if (!hasPermission(new Set(live.permissions), "alert:manage")) {
          return reply.code(403).send({ error: "ESCALATION_FORBIDDEN" });
        }
        return reply.code(409).send({ error: SLIDE_MONITORING_CUTOVER });
      } catch (error) {
        if (error instanceof ActorAuthenticationError) {
          return reply.code(401).send({ error: "ESCALATION_AUTH" });
        }
        return reply.code(503).send({ error: "ESCALATION_UNAVAILABLE" });
      }
    }
    const parsed = z
      .strictObject({ new_level: z.enum(["warning", "error", "critical", "p0"]) })
      .safeParse(req.body);
    const id = Number(req.params.id);
    if (!parsed.success || !Number.isSafeInteger(id) || id <= 0)
      return reply.code(400).send({ error: "ESCALATION_INPUT" });
    const result = await alertEscalationService.manualEscalation(
      id,
      parsed.data.new_level,
      req.user,
    );
    if (!result.success)
      return reply
        .code(
          result.error === "ESCALATION_AUTH" ? 401 : result.error === "ESCALATION_FORBIDDEN"
            ? 403
            : result.error === "ESCALATION_NOT_FOUND"
              ? 404
              : result.error === "ESCALATION_LEVEL" || result.error === "ESCALATION_DIRECTION" || result.error === "ESCALATION_STATUS"
                ? 409
                : 503,
        )
        .send({ error: result.error });
    return result;
  });
}
