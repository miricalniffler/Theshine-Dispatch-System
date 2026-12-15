"use client";

import { useEffect, useState } from "react";
import { WebPushEnrollment } from "@/components/WebPushEnrollment";

const options = {
  todayNew: "当日新增订单提醒",
  tomorrowNew: "次日新增订单提醒",
  cancellation: "当日及次日订单取消提醒",
  change: "当日及次日订单变更提醒",
};
type Setting = keyof typeof options;
type Settings = Record<Setting, boolean>;
const endpoint = "/api/notification-settings/order-push";

export function OrderPushSettings() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(endpoint, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error();
        setSettings((await response.json()).data);
      } catch {
        if (!controller.signal.aborted) setNotice("读取订单提醒设置失败，请刷新后重试。");
      }
    }
    void load();
    return () => controller.abort();
  }, []);

  async function update(key: Setting, enabled: boolean) {
    setSaving(true);
    setNotice("");
    try {
      const response = await fetch(endpoint, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key, enabled }),
      });
      if (!response.ok) throw new Error();
      setSettings((await response.json()).data);
      setNotice("订单提醒设置已保存。");
    } catch {
      setNotice("保存订单提醒设置失败，请重试。");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="notification-settings" aria-label="手机订单提醒">
      <header><div><h2>手机订单提醒</h2></div></header>
      <p>这些开关对团队已订阅的手机生效。用车日期按订单所在地区的当地时间计算。</p>
      <WebPushEnrollment />
      {settings ? (
        <div className="notification-settings-list">
          {(Object.keys(options) as Setting[]).map((key) => (
            <label key={key}>
              <span><strong>{options[key]}</strong></span>
              <input type="checkbox" role="switch" checked={settings[key]} disabled={saving}
                onChange={(event) => void update(key, event.target.checked)} />
            </label>
          ))}
        </div>
      ) : !notice && <p>正在读取订单提醒设置…</p>}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
