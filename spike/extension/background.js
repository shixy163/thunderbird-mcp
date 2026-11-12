const HOST = "local.tbmail.mcp";

function log(...a) {
  messenger.runtime.getPlatformInfo; // 探针：确认 messenger 全局存在
  console.log("[spike]", ...a);
}

function connect() {
  let port;
  try {
    port = browser.runtime.connectNative(HOST);
  } catch (e) {
    log("connectNative threw", String(e));
    setTimeout(connect, 3000);
    return;
  }
  port.onMessage.addListener((m) => {
    log("recv", JSON.stringify(m));
    if (m && m.t === "ping") port.postMessage({ t: "pong", echo: m.echo, version: browser.runtime.getManifest().version });
  });
  port.onDisconnect.addListener(() => {
    log("disconnected", String(port.error));
    setTimeout(connect, 3000);
  });
  port.postMessage({ t: "hello", version: browser.runtime.getManifest().version });
}

connect();
