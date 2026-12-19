// Terminal prompts, including masked secret entry.
//
// Masked input reads the TTY in raw mode and echoes nothing (not even
// asterisks, which would leak length). Echo/raw mode is restored on
// every exit path — Enter, Ctrl-C, Ctrl-D, or an error — because a
// terminal left in raw mode looks broken to the user. Ctrl-C in raw
// mode arrives as a byte, not SIGINT, so it is turned into an
// InterruptedError the entry point maps to exit code 130.

import { createInterface } from "node:readline";

export class InterruptedError extends Error {
  constructor() {
    super("Interrupted. Rerun `npm run setup` to resume.");
    this.name = "InterruptedError";
  }
}

export function createUi({ input = process.stdin, output = process.stdout } = {}) {
  const log = (text = "") => output.write(`${text}\n`);

  async function ask(question, { defaultValue } = {}) {
    const rl = createInterface({ input, output });
    try {
      const suffix = defaultValue ? ` [${defaultValue}]` : "";
      const answer = await new Promise((resolve, reject) => {
        rl.once("SIGINT", () => reject(new InterruptedError()));
        rl.question(`${question}${suffix} `, resolve);
      });
      return answer.trim() || defaultValue || "";
    } finally {
      rl.close();
    }
  }

  async function confirm(question, { defaultValue = false } = {}) {
    const hint = defaultValue ? "Y/n" : "y/N";
    for (;;) {
      const answer = (await ask(`${question} (${hint})`)).toLowerCase();
      if (!answer) return defaultValue;
      if (["y", "yes"].includes(answer)) return true;
      if (["n", "no"].includes(answer)) return false;
      log("Please answer y or n.");
    }
  }

  /** Read one line with echo disabled. Requires a TTY. */
  function secret(question) {
    if (!input.isTTY || typeof input.setRawMode !== "function") {
      return Promise.reject(new Error("Masked input needs an interactive terminal."));
    }
    output.write(`${question} `);
    return new Promise((resolve, reject) => {
      let value = "";
      const restore = () => {
        input.setRawMode(false);
        input.pause();
        input.removeListener("data", onData);
        output.write("\n");
      };
      const finish = (fn, arg) => {
        restore();
        fn(arg);
      };
      const onData = (chunk) => {
        for (const char of chunk.toString("utf8")) {
          if (char === "\u0003") return finish(reject, new InterruptedError());
          if (char === "\r" || char === "\n" || char === "\u0004") {
            return finish(resolve, value.trim());
          }
          if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
          else if (char >= " ") value += char;
        }
      };
      input.setRawMode(true);
      input.resume();
      input.on("data", onData);
    });
  }

  /** Pick one of `items` by number; never guesses an ambiguous choice. */
  async function choose(question, items, label) {
    items.forEach((item, i) => log(`  ${i + 1}. ${label(item)}`));
    for (;;) {
      const answer = await ask(`${question} (1-${items.length})`);
      const index = Number(answer) - 1;
      if (Number.isSafeInteger(index) && items[index]) return items[index];
      log("Enter the number of one of the options above.");
    }
  }

  return { log, ask, confirm, secret, choose };
}
