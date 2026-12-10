import { ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export interface Message {
  jsonrpc: "2.0";
  id?: number;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string };
}

type PendingRequest = {
  resolve: (result: any) => void;
  reject: (error: Error) => void;
};

const SERVER_PATH = path.join(__dirname, "..", "server", "server.js");
const WAIT_TIMEOUT_MS = 10000;

/**
 * Minimal LSP client that drives the compiled language server over stdio.
 */
export class LspTestClient {
  readonly notifications: Message[] = [];
  private readonly process: ChildProcess;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Set<(message: Message) => void>();

  constructor(private readonly configuration: Record<string, unknown>) {
    this.process = spawn(process.execPath, [SERVER_PATH, "--stdio"], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.process.stdout!.on("data", (chunk: Buffer) => this.onData(chunk));
  }

  /** Messages the server logged through window/logMessage. */
  get logs(): string[] {
    return this.notifications
      .filter((message) => message.method === "window/logMessage")
      .map((message) => message.params.message);
  }

  request(method: string, params: unknown): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  waitForNotification(
    predicate: (message: Message) => boolean,
  ): Promise<Message> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(listener);
        reject(new Error("Timed out waiting for a server notification"));
      }, WAIT_TIMEOUT_MS);
      const listener = (message: Message) => {
        if (predicate(message)) {
          clearTimeout(timer);
          this.listeners.delete(listener);
          resolve(message);
        }
      };
      this.listeners.add(listener);
    });
  }

  async shutdown(): Promise<void> {
    try {
      await this.request("shutdown", null);
      this.notify("exit", null);
    } finally {
      this.process.kill();
    }
  }

  private send(message: Message): void {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    this.process.stdin!.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.process.stdin!.write(body);
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) {
        return;
      }
      const header = this.buffer.subarray(0, headerEnd).toString("ascii");
      const length = Number(/Content-Length: (\d+)/i.exec(header)![1]);
      const end = headerEnd + 4 + length;
      if (this.buffer.length < end) {
        return;
      }
      const body = this.buffer.subarray(headerEnd + 4, end).toString("utf8");
      this.buffer = this.buffer.subarray(end);
      this.dispatch(JSON.parse(body));
    }
  }

  private dispatch(message: Message): void {
    if (message.id !== undefined && message.method === undefined) {
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) {
        pending?.reject(new Error(message.error.message));
      } else {
        pending?.resolve(message.result);
      }
      return;
    }

    if (message.id !== undefined) {
      const result =
        message.method === "workspace/configuration"
          ? message.params.items.map(
              (item: { section: string }) =>
                this.configuration[item.section] ?? null,
            )
          : null;
      this.send({ jsonrpc: "2.0", id: message.id, result });
      return;
    }

    this.notifications.push(message);
    for (const listener of Array.from(this.listeners)) {
      listener(message);
    }
  }
}

/**
 * Start the server for a workspace and wait until its include graph is built.
 */
export async function startServer(
  workspace: string,
  compileCommandsPath: string,
): Promise<LspTestClient> {
  const client = new LspTestClient({ tablegen: { compileCommandsPath } });
  const workspaceUri = pathToFileURL(workspace).toString();
  await client.request("initialize", {
    processId: process.pid,
    rootUri: workspaceUri,
    workspaceFolders: [{ uri: workspaceUri, name: "workspace" }],
    capabilities: { workspace: { configuration: true } },
  });
  const ready = client.waitForNotification(
    (message) =>
      message.method === "tablegen/status" &&
      (message.params.type === "ready" || message.params.type === "error"),
  );
  client.notify("initialized", {});
  const status = await ready;
  if (status.params.type !== "ready") {
    await client.shutdown();
    throw new Error(`Server failed to start: ${status.params.message}`);
  }
  return client;
}

/**
 * Run `body` against a server for a temporary workspace holding `files`, with
 * Root.td as the only root file.
 */
export async function withServer(
  files: Record<string, string>,
  body: (client: LspTestClient, dir: string) => Promise<void>,
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tblgen-server-"));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content, "utf-8");
  }
  const compileCommands = path.join(dir, "tablegen_compile_commands.yml");
  fs.writeFileSync(
    compileCommands,
    `--- !FileInfo:\n  filepath: "${path.join(dir, "Root.td")}"\n  includes: "${dir}"\n`,
    "utf-8",
  );

  const client = await startServer(dir, compileCommands);
  try {
    await body(client, dir);
  } finally {
    await client.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function openDocument(client: LspTestClient, file: string): void {
  client.notify("textDocument/didOpen", {
    textDocument: {
      uri: pathToFileURL(file).toString(),
      languageId: "tablegen",
      version: 1,
      text: fs.readFileSync(file, "utf-8"),
    },
  });
}
