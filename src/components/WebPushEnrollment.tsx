"use client";

import { useState } from "react";

function subscriptionKey(value: string) {
  const padded = value + "=".repeat((4 - value.length % 4) % 4);
  const raw = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

export function WebPushEnrollment() {
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  async function enable() {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
      setMessage("此浏览器不支持手机推送。iPhone 上请先从 Safari 将系统添加到主屏幕，再从主屏幕打开。");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      // Safari requires the permission prompt to start from a user gesture.
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setMessage("尚未取得通知权限，可在手机设置中开启。");
        return;
      }
      const response = await fetch("/api/web-push/subscription");
      const { data } = await response.json();
      if (!response.ok || !data?.publicKey) {
        setMessage("通知服务尚未完成配置。");
        return;
      }
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.getSubscription() ??
        await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: subscriptionKey(data.publicKey) });
      const saved = await fetch("/api/web-push/subscription", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(subscription),
      });
      setMessage(saved.ok ? "已开启此手机的系统通知。" : "订阅保存失败，请稍后重试。");
    } catch {
      setMessage("未能开启手机通知，请稍后重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="push-enrollment">
      <button type="button" disabled={busy} onClick={() => void enable()}>开启此手机的系统通知</button>
      {message && <small role="status">{message}</small>}
    </div>
  );
}
