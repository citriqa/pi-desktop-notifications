/**
 * Event-flow tests: drive the extension factory's real event handlers through
 * a fake ExtensionAPI and assert on the notification calls and UI feedback.
 * Zero test dependencies: node:test + Node's native TS type stripping.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import factory, { backendCandidates } from "../index.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { withEnv, withFakeTerminal, withPlatform } from "./support.ts";
import type { ExecCall } from "./support.ts";

// Deterministic platform: the default-flow assertions below are darwin-shaped
// (terminal-notifier argv), and the module-level backend probe cache in
// index.ts persists across tests in this process. Pin the platform so the
// host running the suite never leaks into the results; tests that need a
// different platform override explicitly via withPlatform("linux", ...).
Object.defineProperty(process, "platform", { value: "darwin", configurable: true });

type Handler = (event: any, ctx: ExtensionContext) => unknown;

interface Harness {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  execLog: ExecCall[];
  uiMessages: Array<{ message: string; level: string }>;
  fire: (event: string, payload?: Record<string, unknown>) => Promise<void>;
  notifySends: () => ExecCall[];
  runCommand: (input: string) => Promise<void>;
  /** Offer `data` to the registered terminal-input listeners; returns the first result. */
  terminalInput: (data: string) => { consume?: boolean } | undefined;
  inputListeners: () => number;
}

function createHarness(
  options: { execCode?: number; execThrows?: boolean; isIdle?: boolean; mode?: string } = {},
): Harness {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, Handler>();
  const execLog: ExecCall[] = [];
  const uiMessages: Array<{ message: string; level: string }> = [];
  const inputHandlers = new Set<(data: string) => { consume?: boolean } | undefined>();

  const fake = {
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand(name: string, def: { handler: Handler }) {
      commands.set(name, def.handler);
    },
    async exec(cmd: string, args: string[], opts?: unknown) {
      execLog.push({ cmd, args, opts });
      if (options.execThrows) throw new Error("spawn failed");
      return {
        code: options.execCode ?? 0,
        stdout: "/usr/bin/fake",
        stderr: "",
        killed: false,
      };
    },
  };

  const ctxBase = {
    cwd: "/home/me/my-proj",
    mode: options.mode,
    isIdle: () => options.isIdle ?? true,
    ui: {
      onTerminalInput: (handler: (data: string) => { consume?: boolean } | undefined) => {
        inputHandlers.add(handler);
        return () => inputHandlers.delete(handler);
      },
      notify: (message: string, level?: string) => {
        uiMessages.push({ message, level: level ?? "info" });
      },
    },
  };

  const harness: Harness = {
    pi: fake as unknown as ExtensionAPI,
    ctx: ctxBase as unknown as ExtensionContext,
    execLog,
    uiMessages,
    async fire(event, payload = {}) {
      for (const handler of handlers.get(event) ?? []) {
        await handler(payload, ctxBase as unknown as ExtensionContext);
      }
    },
    notifySends: () => execLog.filter((call) => call.cmd !== "which"),
    async runCommand(input) {
      const handler = commands.get("notify");
      assert.ok(handler, "/notify command must be registered");
      await handler(input, ctxBase as unknown as ExtensionContext);
    },
    terminalInput(data) {
      for (const handler of inputHandlers) {
        const result = handler(data);
        if (result) return result;
      }
      return undefined;
    },
    inputListeners: () => inputHandlers.size,
  };
  return harness;
}

/** Drive the full settle sequence the way pi would fire it. */
async function settle(harness: Harness, opts: { messages?: unknown[]; outcome?: string } = {}) {
  await harness.fire("before_agent_start");
  if (opts.messages) {
    await harness.fire("agent_end", { messages: opts.messages });
  }
  await harness.fire("agent_before_settle", { outcome: opts.outcome ?? "completed" });
  await harness.fire("agent_settled");
}

// ---------------------------------------------------------------------------
// agent_settled behavior
// ---------------------------------------------------------------------------

test("completed settle notifies with project title and assistant snippet", async () => {
  await withPlatform("darwin", async () => {
    await withEnv({}, async () => {
      const h = createHarness();
      factory(h.pi);
      await settle(h, { messages: [{ role: "assistant", content: "All tests pass" }] });

      const sends = h.notifySends();
      assert.equal(sends.length, 1);
      assert.equal(sends[0]?.cmd, "terminal-notifier");
      assert.deepEqual(sends[0]?.args.slice(0, 4), [
        "-title",
        "Pi · my-proj",
        "-message",
        "✅ All tests pass",
      ]);
    });
  });
});

test("completed settle without assistant text falls back to 'Task complete'", async () => {
  await withEnv({}, async () => {
    const h = createHarness();
    factory(h.pi);
    await settle(h);

    assert.equal(h.notifySends()[0]?.args[3], "✅ Task complete");
  });
});

test("error settle notifies with the error body", async () => {
  await withEnv({}, async () => {
    const h = createHarness();
    factory(h.pi);
    await settle(h, { outcome: "error" });

    const sends = h.notifySends();
    assert.equal(sends.length, 1);
    assert.match(String(sends[0]?.args[3]), /❌/);
  });
});

test("aborted settle is silent by default", async () => {
  await withEnv({}, async () => {
    const h = createHarness();
    factory(h.pi);
    await settle(h, { outcome: "aborted" });

    assert.equal(h.notifySends().length, 0);
  });
});

test("aborted settle notifies when PI_NOTIFY_ABORT=1", async () => {
  await withEnv({ PI_NOTIFY_ABORT: "1" }, async () => {
    const h = createHarness();
    factory(h.pi);
    await settle(h, { outcome: "aborted" });

    const sends = h.notifySends();
    assert.equal(sends.length, 1);
    assert.match(String(sends[0]?.args[3]), /⏹/);
  });
});

test("notifications are disabled entirely by PI_NOTIFY=0", async () => {
  await withEnv({ PI_NOTIFY: "0" }, async () => {
    const h = createHarness();
    factory(h.pi);
    await settle(h, { messages: [{ role: "assistant", content: "done" }] });

    assert.equal(h.notifySends().length, 0);
  });
});

test("duplicate settles within the cooldown window are suppressed", async () => {
  await withEnv({ PI_NOTIFY_MIN_INTERVAL: "60000" }, async () => {
    const h = createHarness();
    factory(h.pi);
    await settle(h, { messages: [{ role: "assistant", content: "first" }] });
    await settle(h, { messages: [{ role: "assistant", content: "second" }] });

    assert.equal(h.notifySends().length, 1);
  });
});

// ---------------------------------------------------------------------------
// ui_prompt_start behavior
// ---------------------------------------------------------------------------

test("blocking prompt mid-run notifies with the kind label and title", async () => {
  await withEnv({}, async () => {
    const h = createHarness();
    factory(h.pi);
    await h.fire("before_agent_start");
    await h.fire("ui_prompt_start", { kind: "confirm", title: "Delete everything?" });

    const sends = h.notifySends();
    assert.equal(sends.length, 1);
    assert.deepEqual(sends[0]?.args.slice(0, 4), [
      "-title",
      "Pi needs your input · my-proj",
      "-message",
      "💬 a confirmation: Delete everything?",
    ]);
  });
});

test("prompt notifications are skipped when the agent is not running", async () => {
  await withEnv({}, async () => {
    const h = createHarness();
    factory(h.pi);
    // no before_agent_start: the user typed the command interactively
    await h.fire("ui_prompt_start", { kind: "input", title: "Type something" });

    assert.equal(h.notifySends().length, 0);
  });
});

test("prompt notifications respect PI_NOTIFY_PROMPT=0", async () => {
  await withEnv({ PI_NOTIFY_PROMPT: "0" }, async () => {
    const h = createHarness();
    factory(h.pi);
    await h.fire("before_agent_start");
    await h.fire("ui_prompt_start", { kind: "select", title: "Pick one" });

    assert.equal(h.notifySends().length, 0);
  });
});

test("unknown prompt kinds fall back to the raw kind", async () => {
  await withEnv({}, async () => {
    const h = createHarness();
    factory(h.pi);
    await h.fire("before_agent_start");
    await h.fire("ui_prompt_start", { kind: "future-kind" });

    assert.equal(h.notifySends()[0]?.args[3], "💬 Pi is waiting for future-kind");
  });
});

// ---------------------------------------------------------------------------
// state resets and failure surfacing
// ---------------------------------------------------------------------------

test("session_start resets run state: prompts stay silent until a new run", async () => {
  await withEnv({}, async () => {
    const h = createHarness();
    factory(h.pi);
    await settle(h);
    await h.fire("session_start");
    await h.fire("ui_prompt_start", { kind: "confirm", title: "Continue?" });

    assert.equal(h.notifySends().length, 1);
  });
});

test("backend failure with idle agent surfaces a warning via ui", async () => {
  // linux stub: darwin probes are cached true by earlier tests, so switch
  // platforms to exercise the no-native-notifier fallback deterministically
  await withPlatform("linux", async () => {
    await withEnv({}, async () => {
      const h = createHarness({ execCode: 1, isIdle: true });
      factory(h.pi);
      await settle(h);

      assert.equal(h.notifySends().length, 0);
      assert.equal(h.uiMessages.length, 1);
      assert.match(h.uiMessages[0]?.message ?? "", /Desktop notification failed/);
    });
  });
});

test("backend failure while the agent is busy stays silent (never disturbs the run)", async () => {
  await withPlatform("linux", async () => {
    await withEnv({}, async () => {
      const h = createHarness({ execCode: 1, isIdle: false });
      factory(h.pi);
      await settle(h);

      assert.equal(h.notifySends().length, 0);
      assert.equal(h.uiMessages.length, 0);
    });
  });
});

test("exec throwing never rejects the event handler", async () => {
  await withPlatform("linux", async () => {
    await withEnv({}, async () => {
      const h = createHarness({ execThrows: true, isIdle: false });
      factory(h.pi);
      await settle(h, { messages: [{ role: "assistant", content: "done" }] });

      assert.equal(h.notifySends().length, 0);
      assert.equal(h.uiMessages.length, 0);
    });
  });
});

// ---------------------------------------------------------------------------
// /notify command
// ---------------------------------------------------------------------------

test("/notify off then settle: no notification; /notify on restores it", async () => {
  await withEnv({}, async () => {
    const h = createHarness();
    factory(h.pi);

    await h.runCommand("off");
    await settle(h);
    assert.equal(h.notifySends().length, 0);

    await h.runCommand("on");
    await settle(h, { messages: [{ role: "assistant", content: "again" }] });
    assert.equal(h.notifySends().length, 1);
  });
});

test("/notify status reports the on state and detected backends", async () => {
  await withPlatform("darwin", async () => {
    await withEnv({}, async () => {
      const h = createHarness();
      factory(h.pi);

      await h.runCommand("status");
      const message = h.uiMessages.at(-1)?.message ?? "";
      assert.match(message, /Desktop notifications: on/);
      assert.match(message, /backend: terminal-notifier/);
    });
  });
});

test("/notify test sends a message and reports the backend", async () => {
  await withPlatform("darwin", async () => {
    await withEnv({}, async () => {
      const h = createHarness();
      factory(h.pi);

      await h.runCommand("test hello from the test");
      const sends = h.notifySends().filter((call) => call.cmd === "terminal-notifier");
      assert.equal(sends.length, 1);
      assert.equal(sends[0]?.args[3], "hello from the test");
      assert.match(h.uiMessages.at(-1)?.message ?? "", /Test notification sent via/);
    });
  });
});

test("/notify test reports an error when no backend works", async () => {
  await withEnv({}, async () => {
    const h = createHarness({ execThrows: true });
    factory(h.pi);

    await h.runCommand("test");
    assert.equal(
      h.uiMessages.some((m) => m.level === "error" && m.message.startsWith("Test failed")),
      true,
    );
  });
});

// ---------------------------------------------------------------------------
// Terminal focus: no notification while the terminal is already in front
// ---------------------------------------------------------------------------

/**
 * A TUI-mode harness with a fresh backend probe cache. The cache is module
 * state in index.ts, so an earlier test whose exec threw would otherwise leave
 * every later test without a native backend.
 */
async function createTuiHarness(): Promise<Harness> {
  const h = createHarness({ mode: "tui" });
  await backendCandidates(h.pi, true);
  h.execLog.length = 0;
  return h;
}

test("session_start in TUI mode enables focus reporting and listens on stdin", async () => {
  await withFakeTerminal(async (terminal) => {
    const h = await createTuiHarness();
    factory(h.pi);
    await h.fire("session_start");

    assert.deepEqual(terminal.written, ["\x1b[?1004h"]);
    assert.equal(terminal.stdinListeners(), 1);
    await h.fire("session_shutdown", { reason: "reload" });
  });
});

test("session_start outside TUI mode leaves the terminal and stdin alone", async () => {
  // In RPC mode stdin carries JSON commands, not keystrokes.
  for (const mode of ["rpc", "json", "print", undefined]) {
    await withFakeTerminal(async (terminal) => {
      const h = createHarness({ mode });
      factory(h.pi);
      await h.fire("session_start");

      assert.deepEqual(terminal.written, []);
      assert.equal(terminal.stdinListeners(), 0);
      assert.equal(h.inputListeners(), 0);
    });
  }
});

test("a settled run is silent while the terminal has focus", async () => {
  await withFakeTerminal(async (terminal) => {
    await withEnv({}, async () => {
      const h = await createTuiHarness();
      factory(h.pi);
      await h.fire("session_start");
      terminal.emitStdin("\x1b[I");
      await settle(h, { messages: [{ role: "assistant", content: "done" }] });

      assert.equal(h.notifySends().length, 0);
      await h.fire("session_shutdown", { reason: "reload" });
    });
  });
});

test("a settled run notifies once the terminal loses focus", async () => {
  await withFakeTerminal(async (terminal) => {
    await withEnv({}, async () => {
      const h = await createTuiHarness();
      factory(h.pi);
      await h.fire("session_start");
      terminal.emitStdin("\x1b[I");
      terminal.emitStdin("\x1b[O");
      await settle(h, { messages: [{ role: "assistant", content: "done" }] });

      assert.equal(h.notifySends().length, 1);
      await h.fire("session_shutdown", { reason: "reload" });
    });
  });
});

test("an unknown focus state still notifies", async () => {
  await withFakeTerminal(async () => {
    await withEnv({}, async () => {
      const h = await createTuiHarness();
      factory(h.pi);
      await h.fire("session_start");
      await settle(h, { messages: [{ role: "assistant", content: "done" }] });

      assert.equal(h.notifySends().length, 1);
      await h.fire("session_shutdown", { reason: "reload" });
    });
  });
});

test("keystrokes alone leave the state unknown, so a terminal without focus reporting keeps notifying", async () => {
  await withFakeTerminal(async (terminal) => {
    await withEnv({}, async () => {
      const h = await createTuiHarness();
      factory(h.pi);
      await h.fire("session_start");
      terminal.emitStdin("x");
      await settle(h);

      assert.equal(h.notifySends().length, 1);
      await h.fire("session_shutdown", { reason: "reload" });
    });
  });
});

test("once focus reports are known, a keystroke counts as focus", async () => {
  await withFakeTerminal(async (terminal) => {
    await withEnv({}, async () => {
      const h = await createTuiHarness();
      factory(h.pi);
      await h.fire("session_start");
      terminal.emitStdin("\x1b[O");
      terminal.emitStdin("x");
      await settle(h);

      assert.equal(h.notifySends().length, 0);
      await h.fire("session_shutdown", { reason: "reload" });
    });
  });
});

test("mouse reports and terminal replies do not mark an unfocused terminal as focused", async () => {
  await withFakeTerminal(async (terminal) => {
    await withEnv({}, async () => {
      const h = await createTuiHarness();
      factory(h.pi);
      await h.fire("session_start");
      terminal.emitStdin("\x1b[O");
      terminal.emitStdin("\x1b[<35;33;34M");
      terminal.emitStdin("\x1b]10;rgb:0000/0000/0000\x07");
      await settle(h);

      assert.equal(h.notifySends().length, 1);
      await h.fire("session_shutdown", { reason: "reload" });
    });
  });
});

test("a blocking prompt is silent while the terminal has focus", async () => {
  await withFakeTerminal(async (terminal) => {
    await withEnv({}, async () => {
      const h = await createTuiHarness();
      factory(h.pi);
      await h.fire("session_start");
      await h.fire("before_agent_start");
      terminal.emitStdin("\x1b[I");
      await h.fire("ui_prompt_start", { kind: "confirm", title: "Delete everything?" });
      assert.equal(h.notifySends().length, 0);

      terminal.emitStdin("\x1b[O");
      await h.fire("ui_prompt_start", { kind: "confirm", title: "Delete everything?" });
      assert.equal(h.notifySends().length, 1);
      await h.fire("session_shutdown", { reason: "reload" });
    });
  });
});

test("PI_NOTIFY_WHEN_FOCUSED=1 notifies even while the terminal has focus", async () => {
  await withFakeTerminal(async (terminal) => {
    await withEnv({ PI_NOTIFY_WHEN_FOCUSED: "1" }, async () => {
      const h = await createTuiHarness();
      factory(h.pi);
      await h.fire("session_start");
      terminal.emitStdin("\x1b[I");
      await settle(h);

      assert.equal(h.notifySends().length, 1);
      await h.fire("session_shutdown", { reason: "reload" });
    });
  });
});

test("a focused terminal does not consume the throttle for the next notification", async () => {
  await withFakeTerminal(async (terminal) => {
    await withEnv({ PI_NOTIFY_MIN_INTERVAL: "60000" }, async () => {
      const h = await createTuiHarness();
      factory(h.pi);
      await h.fire("session_start");
      terminal.emitStdin("\x1b[I");
      await settle(h);
      terminal.emitStdin("\x1b[O");
      await settle(h);

      assert.equal(h.notifySends().length, 1);
      await h.fire("session_shutdown", { reason: "reload" });
    });
  });
});

test("/notify test is never suppressed by focus", async () => {
  await withFakeTerminal(async (terminal) => {
    await withEnv({}, async () => {
      const h = await createTuiHarness();
      factory(h.pi);
      await h.fire("session_start");
      terminal.emitStdin("\x1b[I");
      await h.runCommand("test");

      assert.equal(h.notifySends().length, 1);
      await h.fire("session_shutdown", { reason: "reload" });
    });
  });
});

test("/notify status reports the tracked focus state", async () => {
  await withFakeTerminal(async (terminal) => {
    await withEnv({}, async () => {
      const h = await createTuiHarness();
      factory(h.pi);
      await h.fire("session_start");

      await h.runCommand("status");
      assert.match(h.uiMessages.at(-1)?.message ?? "", /terminal focus: unknown/);
      terminal.emitStdin("\x1b[I");
      await h.runCommand("status");
      assert.match(h.uiMessages.at(-1)?.message ?? "", /terminal focus: yes/);
      terminal.emitStdin("\x1b[O");
      await h.runCommand("status");
      assert.match(h.uiMessages.at(-1)?.message ?? "", /terminal focus: no/);
      await h.fire("session_shutdown", { reason: "reload" });
    });
  });
});

test("focus reports are consumed so they never reach the editor", async () => {
  await withFakeTerminal(async () => {
    const h = await createTuiHarness();
    factory(h.pi);
    await h.fire("session_start");

    assert.deepEqual(h.terminalInput("\x1b[I"), { consume: true });
    assert.deepEqual(h.terminalInput("\x1b[O"), { consume: true });
    assert.equal(h.terminalInput("a"), undefined);
    await h.fire("session_shutdown", { reason: "reload" });
  });
});

test("each run re-asserts focus reporting that leaving fullscreen mode turned off", async () => {
  await withFakeTerminal(async (terminal) => {
    const h = await createTuiHarness();
    factory(h.pi);
    await h.fire("session_start");
    await h.fire("before_agent_start");

    assert.deepEqual(terminal.written, ["\x1b[?1004h", "\x1b[?1004h"]);
    await h.fire("session_shutdown", { reason: "reload" });
  });
});

test("session_shutdown stops tracking; only quit turns focus reporting off", async () => {
  await withFakeTerminal(async (terminal) => {
    const h = await createTuiHarness();
    factory(h.pi);
    await h.fire("session_start");

    await h.fire("session_shutdown", { reason: "reload" });
    assert.equal(terminal.stdinListeners(), 0);
    assert.equal(h.inputListeners(), 0);
    assert.deepEqual(terminal.written, ["\x1b[?1004h"]);

    await h.fire("session_start");
    await h.fire("session_shutdown", { reason: "quit" });
    assert.equal(terminal.written.at(-1), "\x1b[?1004l");
  });
});

test("a repeated session_start does not stack stdin listeners", async () => {
  await withFakeTerminal(async (terminal) => {
    const h = await createTuiHarness();
    factory(h.pi);
    await h.fire("session_start");
    await h.fire("session_start");

    assert.equal(terminal.stdinListeners(), 1);
    await h.fire("session_shutdown", { reason: "reload" });
  });
});
