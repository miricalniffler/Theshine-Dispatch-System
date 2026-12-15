import { z } from "zod";
import { db } from "@/lib/db";
import { failure, success } from "@/lib/api-response";

const updateSchema = z.object({
  key: z.enum(["todayNew", "tomorrowNew", "cancellation", "change"]),
  enabled: z.boolean(),
});

export const dynamic = "force-dynamic";

export async function GET() {
  return success(await db.orderPushSettings.findUniqueOrThrow({ where: { id: 1 } }));
}

export async function PUT(request: Request) {
  const parsed = updateSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return failure("VALIDATION_ERROR", "请选择有效的提醒开关。", undefined, 422);
  return success(await db.orderPushSettings.update({
    where: { id: 1 },
    data: { [parsed.data.key]: parsed.data.enabled },
  }));
}
