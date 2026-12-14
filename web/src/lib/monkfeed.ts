// monkfeed.ts: loads the widget once and tells it who is signed in.
type MonkfeedUser = { user_id: string; email: string; name?: string };

export async function bootMonkfeed() {
  const w = window as any;
  w.Monkfeed = w.Monkfeed || function () { (w.Monkfeed.q = w.Monkfeed.q || []).push(arguments); };

  // Ask YOUR server who is signed in (it signs the user_jwt). Logged out => anonymous widget.
  let identity: { user: MonkfeedUser; user_jwt: string } | null = null;
  try {
    const res = await fetch("/api/monkfeed-identity", { credentials: "same-origin" });
    if (res.ok) identity = await res.json();
  } catch {}

  w.monkfeedSettings = { tenant_id: "1accb873-851c-457c-945a-cccc41aafd56", ...(identity ? { ...identity.user, user_jwt: identity.user_jwt } : {}) };
  if (document.getElementById("monkfeed-script")) {
    if (identity) w.Monkfeed("update", { ...identity.user, user_jwt: identity.user_jwt });
    return;
  }
  const css = document.createElement("link");
  css.rel = "stylesheet";
  css.href = "https://www.monkfeed.com/widget.css";
  document.head.appendChild(css);
  const root = document.createElement("div");
  root.id = "feedback-widget-root";
  document.body.appendChild(root);
  const s = document.createElement("script");
  s.id = "monkfeed-script";
  s.async = true;
  s.src = "https://www.monkfeed.com/feedback-widget.js";
  s.dataset.tenantId = "1accb873-851c-457c-945a-cccc41aafd56";
  document.body.appendChild(s);
}

// Call on logout: clears the identity in this browser (no data is deleted).
export function shutdownMonkfeed() {
  (window as any).Monkfeed?.("shutdown");
}
