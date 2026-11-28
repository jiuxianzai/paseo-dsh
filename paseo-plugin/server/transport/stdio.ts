/**
 * The existing stdio bridge, expressed through the transport contract.
 *
 * This file is a pure forwarder on purpose: switching `DshSession` to a
 * transport must not change stdio behaviour by a single frame.
 *
 * @module dsh-paseo/server/transport/stdio
 */
import { DshProcess } from "../dsh-process";
import {
  FULL_CAPABILITIES,
  type HarnessTransport,
  type HarnessTransportKind,
  type HarnessTransportOptions,
} from "./contract";

export class StdioTransport implements HarnessTransport {
  readonly kind: HarnessTransportKind = "stdio";
  readonly capabilities = FULL_CAPABILITIES;
  readonly #process: DshProcess;

  constructor(options: HarnessTransportOptions) {
    this.#process = new DshProcess(options);
  }

  start(): Promise<void> {
    return this.#process.start();
  }

  catalog(): ReturnType<DshProcess["catalog"]> {
    return this.#process.catalog();
  }

  commands(): ReturnType<DshProcess["commands"]> {
    return this.#process.commands();
  }

  runCommand(name: string, args: string): ReturnType<DshProcess["runCommand"]> {
    return this.#process.runCommand(name, args);
  }

  permission(): ReturnType<DshProcess["permission"]> {
    return this.#process.permission();
  }

  usage(): ReturnType<DshProcess["usage"]> {
    return this.#process.usage();
  }

  activity(sessionId: string): ReturnType<DshProcess["activity"]> {
    return this.#process.activity(sessionId);
  }

  prompt(
    text: string,
    contentBlocks?: unknown[],
    delivery?: "auto" | "steer",
    sessionId?: string,
  ): ReturnType<DshProcess["prompt"]> {
    return this.#process.prompt(text, contentBlocks, delivery, sessionId);
  }

  rewind(seq: number): ReturnType<DshProcess["rewind"]> {
    return this.#process.rewind(seq);
  }

  currentSeq(): ReturnType<DshProcess["currentSeq"]> {
    return this.#process.currentSeq();
  }

  cancel(sessionId?: string): ReturnType<DshProcess["cancel"]> {
    return this.#process.cancel(sessionId);
  }

  closeChild(sessionId: string): ReturnType<DshProcess["closeChild"]> {
    return this.#process.closeChild(sessionId);
  }

  setPlan(active: boolean): ReturnType<DshProcess["setPlan"]> {
    return this.#process.setPlan(active);
  }

  getPlan(): ReturnType<DshProcess["getPlan"]> {
    return this.#process.getPlan();
  }

  setConfig(changes: {
    model?: string;
    provider?: string;
    reasoningEffort?: string | null;
    preset?: string;
  }): ReturnType<DshProcess["setConfig"]> {
    return this.#process.setConfig(changes);
  }

  presets(): ReturnType<DshProcess["presets"]> {
    return this.#process.presets();
  }

  sessions(options?: { query?: string; cwd?: string; limit?: number }): ReturnType<DshProcess["sessions"]> {
    return this.#process.sessions(options);
  }

  history(): ReturnType<DshProcess["history"]> {
    return this.#process.history();
  }

  shutdown(): Promise<void> {
    return this.#process.shutdown();
  }

  kill(): void {
    this.#process.kill();
  }
}
