// MMG Law Firm Desk service worker (OPS-495, from JetNine OPS-473). It does one job: show a desk
// alert when a push arrives and open the right admin page when it is tapped. It has no fetch
// handler, so it never touches a page load, the edge cache or the enquiry form. Scope: /admin
// (registered by every admin page). The file sits outside /admin so the sign-in gate never holds it.
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function adminPath(path) {
  return typeof path === "string" && /^\/admin(\/[\w\-./\[\]]*)?$/.test(path) && path.indexOf("..") === -1 ? path : "/admin";
}

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = typeof data.title === "string" && data.title ? data.title.slice(0, 80) : "MMG Law Firm Desk";
  const options = {
    body: typeof data.body === "string" ? data.body.slice(0, 160) : "",
    tag: typeof data.tag === "string" && data.tag ? data.tag.slice(0, 80) : "desk",
    icon: "/desk-icon-192.png",
    badge: "/desk-icon-192.png",
    renotify: true,
    requireInteraction: true,
    data: { url: adminPath(data.url) },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = adminPath(event.notification.data && event.notification.data.url);
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if (c.url && new URL(c.url).pathname.indexOf("/admin") === 0 && "focus" in c) {
          if ("navigate" in c) c.navigate(url);
          return c.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});

// A browser can rotate a subscription. Subscribe again with the same key and tell the site, so the
// phone keeps getting alerts without anyone pressing the button again.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const key = event.oldSubscription && event.oldSubscription.options && event.oldSubscription.options.applicationServerKey;
        if (!key) return;
        const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        await fetch("/api/admin/push-device", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify(sub.toJSON()),
        });
      } catch {
        /* Settings shows the device as not answering; the admin presses the button again */
      }
    })(),
  );
});
