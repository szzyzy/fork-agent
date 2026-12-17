import * as readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

let pipedReadline: readline.Interface | null = null;
let pipedLineIterator: AsyncIterator<string> | null = null;

/** 关闭非 TTY 管道模式复用中的 readline（REPL 退出时释放 stdin） */
export function closeInteractiveInput(): void {
  if (pipedReadline) {
    pipedReadline.close();
    pipedReadline = null;
    pipedLineIterator = null;
  }
}

export async function readNonTtyLine(promptText: string): Promise<string | null> {
  if (!pipedLineIterator) {
    pipedReadline = readline.createInterface({
      input,
      crlfDelay: Infinity,
      terminal: false,
    });
    pipedLineIterator = pipedReadline[Symbol.asyncIterator]();
  }
  output.write(promptText);
  try {
    const next = await pipedLineIterator!.next();
    if (next.done) {
      closeInteractiveInput();
      return null;
    }
    return next.value;
  } catch {
    closeInteractiveInput();
    return null;
  }
}
