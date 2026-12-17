/* global browser, document, TBM */
// 选项页逻辑：每个勾选变化立刻写 browser.storage.local（不设「保存」按钮）。
// 说明文案集中在 TOOL_META，键必须与 TBM.TOOL_NAMES 一一对应。
(function () {
  "use strict";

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

  function fillMeta() {
    for (const name of Object.keys(TOOL_META)) {
      const meta = TOOL_META[name];
      const label = document.querySelector(`[data-label-for="${name}"]`);
      if (label) label.textContent = meta.label;
      const desc = document.querySelector(`[data-desc-for="${name}"]`);
      if (desc) desc.textContent = meta.desc;
    }
  }

  async function render(tools) {
    for (const cb of qsa("input[data-tool]")) {
      cb.checked = tools[cb.getAttribute("data-tool")] === true;
    }
  }

  async function refresh() {
    await render(await TBM.storage.read());
  }

  function bind() {
    for (const cb of qsa("input[data-tool]")) {
      cb.addEventListener("change", () => {
        const name = cb.getAttribute("data-tool");
        Promise.resolve(TBM.storage.setToolSwitch(name, cb.checked)).catch(() => refresh());
      });
    }
    document
      .getElementById("btn-all-on")
      .addEventListener("click", () => TBM.storage.setAll(true).then(render));
    document
      .getElementById("btn-all-off")
      .addEventListener("click", () => TBM.storage.setAll(false).then(render));
    document
      .getElementById("btn-reset")
      .addEventListener("click", () => TBM.storage.resetDefaults().then(render));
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
