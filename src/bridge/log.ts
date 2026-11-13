import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "./token.ts";

/**
 * 极简文件日志：单文件 + 超过阈值轮转为 `.1`。
 * 任何写盘失败都必须被吞掉——日志不得影响邮件主流程。
 */
export class FileLogger {
  #file: string;
  #max: number;

  constructor(file: string = path.join(STATE_DIR, "bridge.log"), maxBytes = 5 * 1024 * 1024) {
    this.#file = file;
    this.#max = maxBytes;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    } catch {
      // 目录建不出来也不能炸主流程
    }
  }

  info(msg: string): void {
    this.#write("INFO", msg);
  }

  /** 可恢复/非致命的异常情况（如 MCP SDK 的正常 4xx 拒绝、会话被淘汰）。 */
  warn(msg: string): void {
    this.#write("WARN", msg);
  }

  error(msg: string): void {
    this.#write("ERROR", msg);
  }

  #write(level: string, msg: string): void {
    try {
      if (fs.existsSync(this.#file) && fs.statSync(this.#file).size > this.#max) {
        fs.copyFileSync(this.#file, `${this.#file}.1`);
        fs.writeFileSync(this.#file, "");
      }
      fs.appendFileSync(this.#file, `${new Date().toISOString()} [${level}] ${sanitize(msg)}\n`);
    } catch {
      // 日志失败不得影响主流程
    }
  }
}

/** 调用方可能传入多行内容（异常信息、邮件片段），必须压成单行，避免伪造日志行。 */
function sanitize(msg: string): string {
  return msg.replace(/[\r\n]+/g, " ");
}
