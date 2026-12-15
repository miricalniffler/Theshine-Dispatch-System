import { createECDH, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { PrismaClient } from "@prisma/client";
import { expect, test } from "@playwright/test";

const databaseUrl = process.env.ORDER_PUSH_TEST_DATABASE_URL;
const fixtureDir = process.env.ORDER_PUSH_TEST_CERT_DIR;
const teamToken = process.env.ORDER_PUSH_TEST_TEAM_TOKEN;

test("近期订单提醒从数据库变更到手机推送与详情页", async ({ page, context, request, baseURL }) => {
  test.skip(!databaseUrl || !fixtureDir || !teamToken, "需要独立的测试库、测试证书和本地站点");
  if (!databaseUrl || !fixtureDir || !baseURL) throw new Error("缺少测试配置");
  const database = new URL(databaseUrl);
  const site = new URL(baseURL);
  if (database.hostname !== "127.0.0.1" || database.pathname !== "/order_push_test" || site.hostname !== "127.0.0.1") {
    throw new Error("通知集成测试仅允许使用本机专用测试库和本机站点");
  }
  test.setTimeout(60_000);
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  const accepted: string[] = [];
  let responseCode = 201;
  const receiver = createServer({
    key: readFileSync(`${fixtureDir}/push-key.pem`),
    cert: readFileSync(`${fixtureDir}/push-cert.pem`),
  }, (incoming, outgoing) => {
    incoming.resume();
    incoming.on("end", () => {
      accepted.push(String(incoming.headers.topic));
      outgoing.writeHead(responseCode).end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  const address = receiver.address();
  if (!address || typeof address === "string") throw new Error("无法启动测试推送服务");
  const endpoint = `https://127.0.0.1:${address.port}/test-push`;
  const subscriber = createECDH("prime256v1");
  subscriber.generateKeys();
  const prefix = `push-test-${randomBytes(4).toString("hex")}`;
  const where = { orderNumber: { startsWith: prefix } };
  const event = (suffix: string, eventType: string) => db.orderPushEvent.findFirst({
    where: { orderNumber: `${prefix}-${suffix}`, eventType }, orderBy: { id: "desc" },
  });
  const localDate = (offset: number) => new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Kuala_Lumpur", dateStyle: "short",
  }).format(new Date(Date.now() + offset * 86_400_000));
  const pickup = (offset: number) => `${localDate(offset)}T12:00`;
  const settings = "/api/notification-settings/order-push";
  const deliver = () => page.request.post("/api/order-notifications/deliver");

  try {
    await context.addCookies([{ name: "iway-team-access", value: teamToken!, url: baseURL }]);
    expect((await request.post("/api/order-notifications/deliver", { maxRedirects: 0 })).status()).toBe(307);
    expect((await page.request.post("/api/web-push/subscription", { data: {
      endpoint, keys: { p256dh: subscriber.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") },
    } })).ok()).toBeTruthy();

    await page.goto("/rules");
    const switches = page.getByRole("region", { name: "手机订单提醒" });
    await expect(switches.getByRole("switch")).toHaveCount(4);
    for (const toggle of await switches.getByRole("switch").all()) await expect(toggle).toBeChecked();

    const todayResponse = await addOrder("today", 0);
    expect(todayResponse.ok()).toBeTruthy();
    const today = (await todayResponse.json()).data.order;
    await expect.poll(async () => (await event("today", "NEW"))?.status).toBe("SENT");
    expect((await addOrder("today", 0, "keep")).ok()).toBeTruthy();
    expect(await db.orderPushEvent.count({ where: { orderNumber: today.platformOrderNumber } })).toBe(1);

    const tomorrowResponse = await addOrder("tomorrow", 1);
    expect(tomorrowResponse.ok()).toBeTruthy();
    await expect.poll(async () => (await event("tomorrow", "NEW"))?.status).toBe("SENT");
    expect((await addOrder("later", 2)).ok()).toBeTruthy();
    expect(await event("later", "NEW")).toBeNull();

    const toggle = switches.getByRole("switch", { name: "次日新增订单提醒" });
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await page.reload();
    await expect(toggle).not.toBeChecked();
    expect((await addOrder("disabled", 1)).ok()).toBeTruthy();
    expect(await event("disabled", "NEW")).toBeNull();

    const fields = {
      serviceDate: localDate(2), pickupDateTime: new Date(`${pickup(2)}:00+08:00`),
      pickupAddress: "Hotel B", dropoffAddress: "Airport Hotel, Sample Guest +60 12-345 6789",
      flightNumber: "MH123", passengerName: "Private Name", passengerPhone: "+60 12-345 6790",
      otherNotes: "Call Private Name at +60 12-345 6790",
    };
    await Promise.all([1, 2].map(() => db.order.update({ where: { id: today.id }, data: fields })));
    const change = await event("today", "TIME_CHANGED");
    expect(JSON.stringify(change?.payload)).toContain("上车地址：Hotel A → Hotel B");
    expect(JSON.stringify(change?.payload)).toContain("原时间：");
    expect(JSON.stringify(change?.payload)).toContain("乘客姓名已变更");
    expect(JSON.stringify(change?.payload)).not.toMatch(/Sample Guest|Private Name|345 67/);
    expect(await db.orderPushEvent.count({ where: { ...where, eventType: "TIME_CHANGED" } })).toBe(1);
    expect((await Promise.all([deliver(), deliver()])).every((response) => response.status() === 204)).toBeTruthy();
    expect(accepted.filter((tag) => tag === `order-event-${change?.id}`)).toHaveLength(1);

    await db.order.update({
      where: { id: today.id }, data: { serviceDate: localDate(0), pickupDateTime: new Date(`${pickup(0)}:00+08:00`) },
    });
    expect(await db.orderPushEvent.count({ where: { ...where, eventType: "TIME_CHANGED" } })).toBe(2);
    await db.order.update({ where: { id: today.id }, data: { otherNotes: "Changed special requirements", luggage: 4 } });
    expect(JSON.stringify((await event("today", "DETAILS_CHANGED"))?.payload)).toContain("行李件数：2 → 4");
    expect((await deliver()).status()).toBe(204);

    responseCode = 500;
    const cancel = await page.request.post(`/api/orders/${today.id}/cancel`, { data: { reason: "集成测试" } });
    expect(cancel.ok()).toBeTruthy();
    await expect.poll(async () => (await event("today", "CANCELLED"))?.status).toBe("FAILED");
    expect((await db.order.findUniqueOrThrow({ where: { id: today.id } })).status).toBe("CANCELLED");
    expect((await event("today", "CANCELLED"))?.failureReason).toContain("HTTP 500");
    expect(accepted).toHaveLength(new Set(accepted).size);

    const serviceWorker = await page.request.get("/service-worker.js");
    const workerSource = await serviceWorker.text();
    const target = await page.evaluate(({ source, payload }) => {
      let target: string | null = null;
      const worker = { addEventListener(type: string, callback: (event: unknown) => void) {
        if (type === "notificationclick") callback({ notification: { close() {}, data: payload }, waitUntil() {} });
      } };
      new Function("self", "clients", source)(worker, { openWindow(url: string) { target = url; } });
      return target;
    }, { source: workerSource, payload: change?.payload });
    expect(target).toBe(`/orders/${today.id}`);
    await page.goto(target!);
    await expect(page.getByText(today.platformOrderNumber, { exact: false }).first()).toBeVisible();
  } finally {
    await db.webPushSubscription.deleteMany({ where: { endpoint } });
    await db.orderPushSettings.update({ where: { id: 1 }, data: { tomorrowNew: true } });
    await db.orderPushEvent.deleteMany({ where });
    await db.order.deleteMany({ where: { platformOrderNumber: { startsWith: prefix } } });
    await db.$disconnect();
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
  }
});
