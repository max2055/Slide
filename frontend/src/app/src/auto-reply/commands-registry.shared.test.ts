import { describe, expect, it } from "vitest";
import { buildBuiltinChatCommands } from "./commands-registry.shared.js";

describe("buildBuiltinChatCommands (#1185)", () => {
  it("uses session terminology for /kill, /steer, and /focus and omits retired /subagents", () => {
    const commands = buildBuiltinChatCommands();
    const byKey = new Map(commands.map((command) => [command.key, command]));

    expect(byKey.has("subagents")).toBe(false);
    expect(byKey.get("kill")?.description).toBe("Kill a running session (or all).");
    expect(byKey.get("steer")?.description).toBe("Send guidance to a running session.");
    expect(byKey.get("focus")?.args?.[0]?.description).toBe("Session key, id, or label");

    for (const command of commands) {
      expect(command.description.toLowerCase()).not.toContain("subagent");
      for (const arg of command.args ?? []) {
        expect(arg.description.toLowerCase()).not.toContain("subagent");
      }
    }
  });
});
