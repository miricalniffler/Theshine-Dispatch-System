import type { NextRequest } from "next/server";
import { deliverOrderPushEvents } from "@/features/order-notifications/delivery";
import { failure } from "@/lib/api-response";
import { webPushConfigured } from "@/lib/web-push";

export const maxDuration = 30;

export async function POST(request: NextRequest) {
  const expected = process.env.TEAM_ACCESS_TOKEN;
  if (!expected || request.cookies.get("iway-team-access")?.value !== expected) {
    return failure("UNAUTHORIZED", "需要团队登录。", undefined, 401);
  }
  if (!webPushConfigured()) return failure("PUSH_NOT_CONFIGURED", "手机推送未配置。", undefined, 503);
  if (!await deliverOrderPushEvents()) return failure("PUSH_DELIVERY_FAILED", "暂时无法读取待发送通知。", undefined, 503);
  return new Response(null, { status: 204 });
}
