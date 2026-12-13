import type { PoolConnection } from "mysql2/promise";
import type { NotificationTransition } from "./workflows/notification-dispatch.js";

/** Slide alert notification delivery has been retired in favor of HertzBeat. */
export async function enqueueNotificationTransition(
  _c: PoolConnection,
  _alertId: number,
  _transition: NotificationTransition,
): Promise<number> {
  return 0;
}
