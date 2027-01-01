import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sendDurableMessageBatchCore } from "../../channels/message/send.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { drainPendingDeliveries } from "../../plugin-sdk/delivery-queue-runtime.js";
import { withServer } from "../../plugin-sdk/test-helpers/http-test-server.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import type { QueuedDelivery } from "./delivery-queue-types.js";
import {
  createRecoveryLog,
  installDeliveryQueueTmpDirHooks,
  loadPendingDeliveries,
  readQueueStatus,
} from "./delivery-queue.test-helpers.js";
import { preparedOutboundPayloads } from "./prepared-batch.js";

const { clickClackPlugin } = await loadBundledPluginFacade<{ clickClackPlugin: ChannelPlugin }>({
  pluginId: "clickclack",
  artifactBasename: "channel-plugin-api.js",
});

type StoredMessage = {
  id: string;
  body: string;
  route: string;
  quote: string;
  nonce: string;
  attachments: Array<{ id: string }>;
};
type Create = { nonce: string; body: string; status: number };

/**
 * Repeats the server's documented nonce contract (openclaw/clickclack 2280a307,
 * docs/features/messages.md and uploads.md): the same nonce with the same content returns the
 * stored object with 200, other content is a 409 conflict, and lookups mark themselves supported.
 */
function createClickClackServer() {
  const messages: StoredMessage[] = [];
  const uploads: Array<{ id: string; nonce: string; filename: string }> = [];
  const creates: Create[] = [];
  const uploadStatuses: number[] = [];
  let drop: { at: number; stored: boolean; before: () => Promise<void> } | undefined;
  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("latin1");
  };
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://clickclack.invalid");
    const reply = (status: number, value: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(value));
    };
    const body = await readBody(req);
    const nonce = url.searchParams.get("nonce") ?? "";
    if (url.pathname === "/api/messages/by-nonce") {
      const message = messages.find((entry) => entry.nonce === nonce);
      reply(message ? 200 : 404, message ? { message } : { error: "message not found" }, {
        "X-ClickClack-Message-Nonce": "supported",
      });
      return;
    }
    if (url.pathname === "/api/uploads/by-nonce") {
      const upload = uploads.find((entry) => entry.nonce === nonce);
      reply(upload ? 200 : 404, upload ? { upload } : { error: "upload not found" }, {
        "X-ClickClack-Upload-Nonce": "supported",
      });
      return;
    }
    if (url.pathname === "/api/uploads") {
      const existing = uploads.find((entry) => entry.nonce === nonce);
      const upload = existing ?? { id: `upl_${uploads.length + 1}`, nonce, filename: "part.png" };
      if (!existing) {
        uploads.push(upload);
      }
      uploadStatuses.push(existing ? 200 : 201);
      reply(existing ? 200 : 201, { upload });
      return;
    }
    const attach = /^\/api\/messages\/([^/]+)\/attachments$/u.exec(url.pathname);
    if (attach) {
      const message = messages.find((entry) => entry.id === attach[1]);
      const id = (JSON.parse(body) as { upload_id: string }).upload_id;
      if (message && !message.attachments.some((entry) => entry.id === id)) {
        message.attachments.push({ id });
      }
      reply(message ? 200 : 404, { ok: Boolean(message) });
      return;
    }
    if (req.method === "POST" && /^\/api\/channels\/[^/]+\/messages$/u.test(url.pathname)) {
      const input = JSON.parse(body) as {
        body: string;
        nonce?: string;
        quoted_message_id?: string;
      };
      const wanted = {
        body: input.body.trim(),
        route: url.pathname,
        quote: input.quoted_message_id ?? "",
        nonce: input.nonce ?? "",
      };
      const existing = wanted.nonce
        ? messages.find((entry) => entry.nonce === wanted.nonce)
        : undefined;
      const conflict =
        existing &&
        (existing.body !== wanted.body ||
          existing.route !== wanted.route ||
          existing.quote !== wanted.quote);
      const status = conflict ? 409 : existing ? 200 : 201;
      const create = { nonce: wanted.nonce, body: wanted.body, status };
      const message = existing ?? { id: `msg_${messages.length + 1}`, ...wanted, attachments: [] };
      const store = () => {
        if (!existing) {
          messages.push(message);
        }
      };
      if (drop && creates.length + 1 === drop.at) {
        const { stored, before } = drop;
        drop = undefined;
        await before();
        if (stored) {
          store();
        }
        res.destroy();
        return;
      }
      store();
      creates.push(create);
      reply(status, conflict ? { error: "nonce conflict" } : { message });
      return;
    }
    reply(404, { error: `unexpected ${req.method} ${url.pathname}` });
  };
  return {
    messages,
    uploads,
    creates,
    uploadStatuses,
    /** Drops the connection on one create, before or after the message is stored. */
    dropCreate: (at: number, stored: boolean, before: () => Promise<void>) => {
      drop = { at, stored, before };
    },
    handler: (req: IncomingMessage, res: ServerResponse) => {
      void handle(req, res).catch((error: unknown) => res.destroy(error as Error));
    },
  };
}

/** Puts the row back to what was on disk when the connection dropped, with its lease run out. */
function restoreRowAtCrash(stateDir: string, atCrash: QueuedDelivery) {
  const entry = { ...atCrash, availableAt: 1 };
  const database = openOpenClawStateDatabase({
    env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
  });
  database.db
    .prepare(
      `UPDATE delivery_queue_entries
       SET status = 'pending', recovery_state = ?, last_error = NULL, entry_json = ?
       WHERE id = ?`,
    )
    .run(entry.recoveryState ?? null, JSON.stringify(entry), entry.id);
}

function readHeld(stateDir: string, id: string): QueuedDelivery | undefined {
  const database = openOpenClawStateDatabase({
    env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
  });
  const row = database.db
    .prepare("SELECT entry_json FROM delivery_queue_entries WHERE id = ? AND status = 'held'")
    .get(id) as { entry_json: string } | undefined;
  return row && (JSON.parse(row.entry_json) as QueuedDelivery);
}

const state = installDeliveryQueueTmpDirHooks();
beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", state.tmpDir());
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "clickclack", source: "test", plugin: clickClackPlugin }]),
  );
});
afterEach(() => {
  resetPluginRuntimeStateForTest();
  vi.unstubAllEnvs();
});

const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

it.each(
  [true, false].flatMap((keyed) =>
    (
      [
        { kind: "media", arrived: "only the first part, its answer lost", dropAt: 1, stored: true },
        { kind: "media", arrived: "nothing", dropAt: 1, stored: false },
        { kind: "media", arrived: "the first part, answered", dropAt: 2, stored: false },
        { kind: "text", arrived: "nothing", dropAt: 1, stored: false },
        { kind: "text", arrived: "the message, its answer lost", dropAt: 1, stored: true },
      ] as const
    ).map((scenario) => Object.assign({ keyed }, scenario)),
  ),
)(
  "sends nothing again when a $kind send stops after $arrived (keyed: $keyed)",
  async ({ kind, dropAt, stored, keyed }) => {
    const stateDir = state.tmpDir();
    const server = createClickClackServer();
    await withServer(server.handler, async (baseUrl) => {
      const cfg = {
        channels: {
          clickclack: {
            baseUrl,
            apiBaseUrl: baseUrl,
            token: "test-token-placeholder",
            workspace: "wsp_1",
          },
        },
      } as OpenClawConfig;
      const workspace = path.join(stateDir, "workspace");
      const mediaUrls =
        kind === "media"
          ? ["first.png", "second.png"].map((name) => path.join(workspace, name))
          : [];
      await fs.mkdir(workspace);
      await Promise.all(mediaUrls.map((file) => fs.writeFile(file, pixel)));
      let atCrash: QueuedDelivery | undefined;
      server.dropCreate(dropAt, stored, async () => {
        const rows = await loadPendingDeliveries(stateDir);
        expect(rows).toHaveLength(1);
        atCrash = rows[0];
      });
      const first = await sendDurableMessageBatchCore({
        cfg,
        channel: "clickclack",
        to: "channel:chn_general",
        payloads: [
          { text: "Caption of the first part", ...(mediaUrls.length > 0 ? { mediaUrls } : {}) },
        ],
        durability: "required",
        ...(keyed ? { requireUnknownSendReconciliation: true } : {}),
        mediaAccess: { localRoots: [workspace] },
      });
      expect(first.status).not.toBe("sent");
      const row = expectDefined(atCrash, "row at the crash");
      const arrived = server.messages.map((message) => message.nonce);
      expect(arrived).toHaveLength(dropAt - 1 + (stored ? 1 : 0));
      restoreRowAtCrash(stateDir, row);
      await closeStateDatabaseForTest();

      server.creates.length = 0;
      const log = createRecoveryLog();
      const drain = () =>
        drainPendingDeliveries({
          drainKey: "clickclack:default",
          logLabel: "ClickClack restart",
          cfg,
          log,
          stateDir,
          selectEntry: () => ({ match: true, bypassBackoff: true }),
        });
      await drain();
      const found = keyed && stored && kind === "text";
      expect(server.creates).toEqual([]);
      expect(server.messages.map((message) => message.nonce)).toEqual(arrived);
      if (found) {
        // The receipt settles the row, and an acknowledged row without a retention is removed.
        expect(readQueueStatus(stateDir, row.id)).toBeUndefined();
        return;
      }
      expect(readQueueStatus(stateDir, row.id)).toBe("held");
      const held = expectDefined(readHeld(stateDir, row.id), "held row");
      expect(held).toMatchObject({
        preparedBatch: row.preparedBatch,
        lastError: expect.stringContaining(
          dropAt === 1
            ? "nothing proves that the original request carried the delivery ID it looked up"
            : "does not prove that nothing from the original attempt was sent",
        ),
      });
      const kept = preparedOutboundPayloads(held.preparedBatch)[0];
      expect(kept?.text).toBe("Caption of the first part");
      const files = kept?.mediaUrls ?? [];
      expect(files).toHaveLength(mediaUrls.length);
      for (const file of files) {
        expect(await fs.readFile(file)).toEqual(pixel);
      }
      await drain();
      expect(server.creates).toEqual([]);
    });
  },
);
