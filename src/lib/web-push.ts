import * as webpush from "web-push";
import { db } from "@/lib/db";

type Subscription = { id: string; endpoint: string; p256dh: string; auth: string };
type PushPayload = { title: string; body: string; url: string; tag?: string };

export function webPushConfigured() {
  return Boolean(process.env.NEXT_PUBLIC_WEB_PUSH_PUBLIC_KEY && process.env.WEB_PUSH_PRIVATE_KEY && process.env.WEB_PUSH_CONTACT);
}

export async function sendWebPush(subscription: Subscription, payload: PushPayload) {
  const { NEXT_PUBLIC_WEB_PUSH_PUBLIC_KEY: publicKey, WEB_PUSH_PRIVATE_KEY: privateKey, WEB_PUSH_CONTACT: subject } = process.env;
  if (!publicKey || !privateKey || !subject) return "推送服务未配置";
  try {
    await webpush.sendNotification({
      endpoint: subscription.endpoint,
      keys: { p256dh: subscription.p256dh, auth: subscription.auth },
    }, JSON.stringify(payload), {
      vapidDetails: { subject, publicKey, privateKey },
      timeout: 5000,
      ...(payload.tag && { topic: payload.tag, TTL: 3600 }),
    });
    return null;
  } catch (error) {
    const statusCode = (error as { statusCode?: number } | null)?.statusCode;
    if (statusCode === 404 || statusCode === 410) {
      await db.webPushSubscription.deleteMany({
        where: { id: subscription.id, p256dh: subscription.p256dh, auth: subscription.auth },
      }).catch(() => undefined);
      return "设备订阅已失效";
    }
    // Provider errors can include endpoints or credentials. Log only the code.
    return statusCode ? `推送服务返回 HTTP ${statusCode}` : "推送请求失败或送达状态不明";
  }
}
