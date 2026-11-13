/* global browser, TBM */
// 脚本加载顺序的最后 1 个：连接 native 宿主、心跳、重连、把 req 派发给 TBM.dispatch。
// 日志纪律：只记连接状态与 op 名，绝不记 args / token / 邮件内容。

const TBM_HOST = "local.tbmail.mcp";
const TBM_BACKOFF_MS = [1000, 2000, 5000, 10000];
const TBM_HELLO_VERSION = 1;

let hostPort = null;
let retryTimer = null;
let retryStep = 0;

function logState(msg) {
  console.log("[tbmail] " + msg);
}

function errText(e) {
  if (!e) return "unknown";
  return String(e.message || e);
}

function post(frame) {
  const port = hostPort;
  if (!port) return false;
  try {
    port.postMessage(frame);
    return true;
  } catch (e) {
    // postMessage 失败说明管道已死，等 onDisconnect 走重连
    console.error("[tbmail] postMessage 失败: " + errText(e));
    return false;
  }
}

function scheduleRetry() {
  if (retryTimer) return;
  const delay = TBM_BACKOFF_MS[Math.min(retryStep, TBM_BACKOFF_MS.length - 1)];
  retryStep = Math.min(retryStep + 1, TBM_BACKOFF_MS.length - 1);
  logState(`reconnect in ${delay}ms`);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connect();
  }, delay);
}

function connect() {
  if (hostPort) return;
  let port;
  try {
    port = browser.runtime.connectNative(TBM_HOST);
  } catch (e) {
    console.error("[tbmail] connectNative 失败: " + errText(e));
    scheduleRetry();
    return;
  }
  hostPort = port;
  logState(`connecting to ${TBM_HOST}`);

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== "object") return;
    // 收到任何一帧就证明宿主活着：退避计数清零，下次断线仍从 1s 起
    retryStep = 0;

    if (msg.t === "ping") {
      post({ t: "pong" });
      return;
    }
    if (msg.t !== "req") return;

    logState(`req ${String(msg.op)}`);
    Promise.resolve()
      .then(() => TBM.dispatch(msg))
      .then((res) => {
        if (!post(res)) console.error("[tbmail] 回包失败: " + String(res && res.id));
      })
      .catch((e) => {
        console.error("[tbmail] dispatch 异常: " + errText(e));
      });
  });

  port.onDisconnect.addListener(() => {
    if (hostPort === port) hostPort = null;
    const why = port && port.error ? errText(port.error) : "closed";
    console.error("[tbmail] native host 断开: " + why);
    scheduleRetry();
  });

  // 连上立刻握手：宿主靠 hello 判定 connected=true
  post({
    t: "hello",
    version: TBM_HELLO_VERSION,
    extensionVersion: browser.runtime.getManifest().version,
  });
}

connect();
