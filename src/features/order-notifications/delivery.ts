import { after } from "next/server";
import { db } from "@/lib/db";
import { sendWebPush, webPushConfigured } from "@/lib/web-push";

type ClaimedEvent = {
  id: bigint;
  payload: { title: string; body: string; url: string };
};

export async function deliverOrderPushEvents() {
  if (!webPushConfigured()) return false;
  try {
    await db.orderPushEvent.updateMany({
      where: { status: "PENDING", occurredAt: { lt: new Date(Date.now() - 60 * 60_000) } },
      data: { status: "EXPIRED", failureReason: "事件已超过发送时限" },
    });
    // A worker might stop after the push service accepted a request but before
    // the result was saved. Never send that event again on an ambiguous outcome.
    await db.orderPushEvent.updateMany({
      where: { status: "SENDING", claimedAt: { lt: new Date(Date.now() - 10 * 60_000) } },
      data: { status: "UNKNOWN", failureReason: "发送进程中断，无法确认送达状态" },
    });
    const subscriptions = await db.webPushSubscription.findMany();
    for (let batch = 0; batch < 3; batch++) {
      const events = await db.$queryRaw<ClaimedEvent[]>`
        WITH pending AS (
          SELECT id FROM "OrderPushEvent" WHERE status = 'PENDING'
          ORDER BY "occurredAt", id LIMIT 8 FOR UPDATE SKIP LOCKED
        )
        UPDATE "OrderPushEvent" AS event
        SET status = 'SENDING', "claimedAt" = clock_timestamp() AT TIME ZONE 'UTC'
        FROM pending WHERE event.id = pending.id RETURNING event.id, event.payload
      `;
      await Promise.all(events.map(async ({ id, payload }) => {
        const results = await Promise.all(subscriptions.map((item) =>
          sendWebPush(item, { ...payload, tag: `order-event-${id}` })));
        const failures = results.filter((result) => result !== null);
        const sentCount = results.length - failures.length;
        await db.orderPushEvent.update({
          where: { id, status: "SENDING" },
          data: {
            status: sentCount ? (failures.length ? "PARTIAL" : "SENT") : (results.length ? "FAILED" : "NO_SUBSCRIBERS"),
            sentAt: sentCount ? new Date() : null,
            sentCount,
            failedCount: failures.length,
            failureReason: results.length ? ([...new Set(failures)].join("；") || null) : "没有已订阅的手机",
          },
        }).catch(() => console.error("Order push result could not be saved", String(id)));
      }));
      if (events.length < 8) break;
    }
    return true;
  } catch {
    console.error("Could not process pending order push events");
    return false;
  }
}

export function scheduleOrderPushDelivery() {
  after(async () => { await deliverOrderPushEvents(); });
}
