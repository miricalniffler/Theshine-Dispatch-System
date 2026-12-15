import { failure, success } from "@/lib/api-response";
import { identifyVehicleFromImage, translateThaiForReview } from "@/features/assist/service";
import { db } from "@/lib/db";
import { NextRequest } from "next/server";
import { isIwayNewRideEmail, parseIwayNewRide } from "@/features/import/iway-new-ride-parser";
import { parseCompactEsfortyList, parseIwayLabelledOrder, parseStandardOrder } from "@/features/import/manual-order-parsers";

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  if (typeof body.text !== "string" || !body.text.trim()) return failure("EMPTY_SOURCE", "请粘贴订单原文。", undefined, 422);
  const text = body.text.trim();
  const isIwayRide = isIwayNewRideEmail(text);
  const isStandardOrder = /(?:Order Number|Order ID)\s*[:：]/i.test(text) && /Passenger Name\s*[:：]/i.test(text);
  const isIwayLabelled = /(?:ride\s*)?(?:order\s*)?(?:number|no\.?|id)\s*[:#№-]/i.test(text)
    && /(?:pickup\s*)?(?:date|time)\s*[:：]/i.test(text)
    && /(?:from|pickup(?:\s+(?:address|point|location))?)\s*[:：]/i.test(text)
    && /(?:to|dropoff|destination)(?:\s+(?:address|point|location))?\s*[:：]/i.test(text);
  const compactOrders = parseCompactEsfortyList(text);
  const isCompactEsforty = compactOrders.length > 0;
  const sourceType = body.sourceType;
  if (sourceType === "iway_feishu" && !isIwayRide && !isIwayLabelled && !isCompactEsforty) return failure("SOURCE_MISMATCH", "这段内容不符合 i’way 订单格式，已阻止导入。", undefined, 422);
  if (sourceType === "esforty" && !isStandardOrder && !isCompactEsforty) return failure("SOURCE_MISMATCH", "这段内容不符合 esforty/标准订单格式，已阻止导入。", undefined, 422);
  if (sourceType === "manual" && body.confirmedSource !== true) return failure("SOURCE_UNCONFIRMED", "手工录入前必须确认订单来源。", undefined, 422);
  if (!["iway_feishu", "esforty", "manual"].includes(sourceType)) return failure("SOURCE_REQUIRED", "请选择订单来源后再识别。", undefined, 422);
  if (!isIwayRide && !isIwayLabelled && !isStandardOrder && !isCompactEsforty) return failure("NOT_AN_ORDER", "未识别到订单格式。可粘贴 i’way 邮件、WhatsApp/Telegram 标签订单、带字段标签的订单，或 esforty 紧凑列表。", undefined, 422);

  const parsedOrders = isCompactEsforty ? compactOrders : [isIwayRide ? parseIwayNewRide(text) : isIwayLabelled ? parseIwayLabelledOrder(text) : parseStandardOrder(text)];
  const required = ["platformOrderNumber", "passengerName", "passengerPhone", "pickupDateTime", "pickupAddress", "dropoffAddress", "platformVehicleType", "city"] as const;
  const orders = await Promise.all(parsedOrders.map(async (parsed) => {
    // Time-zone evidence is used by the cloud mail importer. It is not an
    // editable order field in the manual-review form, where service city
    // remains the operator-facing routing decision.
    const { cityDetection, serviceTimeZone: _serviceTimeZone, timeZoneDetection: _timeZoneDetection, ...fields } = parsed;
    const missingFields = required.filter((key) => !fields[key]);
    const exact = fields.platformOrderNumber ? await db.order.findMany({ where: { platformOrderNumber: fields.platformOrderNumber }, select: { id: true, platformOrderNumber: true } }) : [];
    const suspected = fields.passengerName ? await db.order.findMany({ where: { passengerName: fields.passengerName }, select: { id: true, platformOrderNumber: true } }) : [];
    return { fields, cityDetection, missingFields, duplicates: { exact: exact.map((order) => ({ id: order.id, orderNo: order.platformOrderNumber })), suspected: suspected.filter((order) => !exact.some((item) => item.id === order.id)).map((order) => ({ id: order.id, orderNo: order.platformOrderNumber, reason: "乘客姓名相同，请人工核对服务时间和路线" })) } };
  }));
  const first = orders[0];
  const [thaiTranslation, vehicleImage] = await Promise.all([translateThaiForReview(text), identifyVehicleFromImage(typeof body.vehicleImageUrl === "string" ? body.vehicleImageUrl : "")]);
  return success({ ...first, orders, fields: first.fields, rawText: text, source: { type: sourceType, format: isCompactEsforty ? "compact_iway_or_esforty" : isIwayRide ? "iway_new_ride" : isIwayLabelled ? "iway_labelled_chat" : "standard_order", verified: sourceType !== "manual" || body.confirmedSource === true }, status: first.missingFields.length ? "PENDING_REVIEW" : "READY_TO_DISPATCH", duplicates: first.duplicates, assistance: { thaiTranslation, vehicleImage } });
}
