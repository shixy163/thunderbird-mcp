/* global browser, document, TBM */
// 选项页逻辑：每个勾选变化立刻写 browser.storage.local（不设「保存」按钮）。
// 说明文案集中在 TOOL_META，键必须与 TBM.TOOL_NAMES 一一对应。
//
// 发信权限特别说明：Thunderbird 把 `messages.send` 定义成 OptionalOnlyPermission
// （不能写进 manifest.permissions 预授予），只能在用户手势里调用
// browser.permissions.request() 申请。所以 send_message 勾选 = 申请权限 → 授权后才写开关；
// 取消勾选 / 全部停用 / 恢复默认 会撤销该权限。
(function () {
  "use strict";

  const SEND_TOOL = "send_message";
  const SEND_PERMISSION = "messages.send";

  const TOOL_META = {
    search_messages: {
      label: "搜索邮件",
      desc: "按主题、发件人、日期、标签等条件搜索邮件（只读）。",
    },
    get_message: {
      label: "查看邮件正文",
      desc: "读取单封邮件的完整正文与附件列表（只读）。",
    },
    get_attachment: {
      label: "下载附件",
      desc: "把指定附件保存到本机指定目录（写磁盘）。",
    },
    list_folders: {
      label: "列出文件夹",
      desc: "列出账户下的文件夹结构（只读）。",
    },
    search_addressbook: {
      label: "搜索通讯录",
      desc: "按姓名或邮箱在通讯录中查找联系人（只读）。",
    },
    create_draft: {
      label: "创建草稿",
      desc: "新建一封草稿，不会发送。",
    },
    move_message: {
      label: "移动邮件",
      desc: "把邮件移动到指定文件夹。",
    },
    mark_read: {
      label: "标记已读/未读",
      desc: "修改邮件的已读、旗标等状态。",
    },
    set_tags: {
      label: "设置标签",
      desc: "给邮件添加或移除标签。",
    },
    delete_message: {
      label: "删除邮件",
      desc: "把邮件移到回收站（非永久删除）。",
    },
    send_message: {
      label: "发送邮件（直接发出）",
      desc: "直接发送邮件，不弹撰写窗口、不经过草稿箱；成功只表示已提交发送，不保证对方收到。",
    },
  };

  // 供静态测试核对键集合与 TBM.TOOL_NAMES 一致
  if (typeof TBM !== "undefined") TBM.OPTIONS_TOOL_META = TOOL_META;

  function qsa(sel) {
    return Array.from(document.querySelectorAll(sel));
  }

  function showPermHint(text) {
    const el = document.getElementById("send-perm-hint");
    if (!el) return;
    el.textContent = text || "";
    el.hidden = !text;
  }

  function fillMeta() {
    for (const name of Object.keys(TOOL_META)) {
      const meta = TOOL_META[name];
      const label = document.querySelector(`[data-label-for="${name}"]`);
      if (label) label.textContent = meta.label;
      const desc = document.querySelector(`[data-desc-for="${name}"]`);
      if (desc) desc.textContent = meta.desc;
    }
  }

  async function hasSendPermission() {
    if (!browser.permissions || typeof browser.permissions.contains !== "function") return false;
    try {
      return (await browser.permissions.contains({ permissions: [SEND_PERMISSION] })) === true;
    } catch (e) {
      return false;
    }
  }

  /**
   * 申请发信权限。必须在用户手势（click/change）里**同步**调用，不能先 await 别的。
   */
  function requestSendPermission() {
    if (!browser.permissions || typeof browser.permissions.request !== "function") {
      return Promise.resolve(false);
    }
    try {
      return Promise.resolve(browser.permissions.request({ permissions: [SEND_PERMISSION] }))
        .then((granted) => granted === true)
        .catch(() => false);
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  function removeSendPermission() {
    if (!browser.permissions || typeof browser.permissions.remove !== "function") {
      return Promise.resolve(false);
    }
    try {
      return Promise.resolve(browser.permissions.remove({ permissions: [SEND_PERMISSION] })).catch(() => false);
    } catch (e) {
      return Promise.resolve(false);
    }
  }

  async function render(tools) {
    for (const cb of qsa("input[data-tool]")) {
      cb.checked = tools[cb.getAttribute("data-tool")] === true;
    }
  }

  async function refresh() {
    const tools = await TBM.storage.read();
    // 对齐可选权限：旧数据/外部撤销时，开关不得停在「开着但没权限」。
    if (tools[SEND_TOOL] === true && !(await hasSendPermission())) {
      tools[SEND_TOOL] = false;
      await TBM.storage.setToolSwitch(SEND_TOOL, false).catch(() => {});
    }
    await render(tools);
  }

  function bind() {
    for (const cb of qsa("input[data-tool]")) {
      cb.addEventListener("change", () => {
        const name = cb.getAttribute("data-tool");
        if (name === SEND_TOOL) {
          if (cb.checked) {
            // 先同步发起权限申请（用户手势），授权后才写开关
            requestSendPermission().then((granted) => {
              if (!granted) {
                cb.checked = false;
                showPermHint("未授予发信权限，发送邮件保持关闭。");
                return TBM.storage.setToolSwitch(SEND_TOOL, false);
              }
              showPermHint("");
              return TBM.storage.setToolSwitch(SEND_TOOL, true);
            }).catch(() => refresh());
            return;
          }
          showPermHint("");
          Promise.resolve(TBM.storage.setToolSwitch(SEND_TOOL, false))
            .then(() => removeSendPermission())
            .catch(() => refresh());
          return;
        }
        Promise.resolve(TBM.storage.setToolSwitch(name, cb.checked)).catch(() => refresh());
      });
    }
    document.getElementById("btn-all-on").addEventListener("click", () => {
      // 同样先同步申请权限：授权 → 全部启用；拒绝 → 其余 10 个启用，send_message 保持关闭
      requestSendPermission().then((granted) => {
        if (granted) {
          showPermHint("");
          return TBM.storage.setAll(true).then(render);
        }
        showPermHint("未授予发信权限：已启用其余 10 个工具，发送邮件保持关闭。");
        return TBM.storage.resetDefaults().then(render);
      }).catch(() => refresh());
    });
    document.getElementById("btn-all-off").addEventListener("click", () => {
      showPermHint("");
      Promise.resolve(TBM.storage.setAll(false))
        .then(render)
        .then(() => removeSendPermission())
        .catch(() => refresh());
    });
    document.getElementById("btn-reset").addEventListener("click", () => {
      showPermHint("");
      Promise.resolve(TBM.storage.resetDefaults())
        .then(render)
        .then(() => removeSendPermission())
        .catch(() => refresh());
    });
  }

  async function showStatus() {
    const el = document.getElementById("status");
    try {
      const st = await browser.runtime.sendMessage({ type: "status" });
      if (st && st.connected) {
        el.textContent = `MCP 宿主：已连接（v${st.version}）`;
        el.classList.remove("off");
        el.classList.add("on");
        return;
      }
    } catch (e) {
      // 落到下面的未连接分支
    }
    el.textContent = "MCP 宿主：未连接（Thunderbird 未运行？）";
    el.classList.remove("on");
    el.classList.add("off");
  }

  document.addEventListener("DOMContentLoaded", () => {
    fillMeta();
    bind();
    void refresh();
    void showStatus();
  });
})();
