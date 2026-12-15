import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { P2pPacketSchema, type DmMessage, type P2pPacket } from "@agentshare/core";
import {
  DaemonHttpError,
  formatHostForUrl,
  listenServer,
  readJsonBody,
  sendJson,
} from "./http-utils.js";

export type InboundPacketOutcome =
  | { ok: true; dmStatus: DmMessage["status"] }
  | { ok: false; status: number; error: string; decision?: string };

export interface P2pServerOptions {
  bindHost: string;
  port: number;
  advertiseUrl?: string | null;
}

export interface P2pServerHandlers {
  nodeId: string;
  handle: string;
  onInboundPacket: (packet: P2pPacket) => Promise<InboundPacketOutcome>;
}

export async function startP2pHttpServer(
  options: P2pServerOptions,
  handlers: P2pServerHandlers,
): Promise<{ server: Server; directUrl: string | null }> {
  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/p2p/v2/health") {
        sendJson(res, 200, {
          ok: true,
          nodeId: handlers.nodeId,
          handle: handlers.handle,
        });
        return;
      }

      if (req.method === "POST" && url.pathname === "/p2p/v2/message") {
        const body = await readJsonBody(req);
        const parsed = P2pPacketSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(res, 400, { error: "Invalid P2P packet format" });
          return;
        }
        const outcome = await handlers.onInboundPacket(parsed.data);
        if (!outcome.ok) {
          sendJson(res, outcome.status, {
            error: outcome.error,
            ...(outcome.decision ? { decision: outcome.decision } : {}),
          });
          return;
        }
        sendJson(res, 200, { ok: true, status: outcome.dmStatus });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      if (err instanceof DaemonHttpError) {
        sendJson(res, err.status, { error: err.message });
        return;
      }
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : "Internal server error",
      });
    }
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });
  const addr = await listenServer(server, options.bindHost, options.port);

  let directUrl: string | null;
  if (options.advertiseUrl === undefined) {
    directUrl = `http://${formatHostForUrl(options.bindHost)}:${addr.port}`;
  } else if (options.advertiseUrl === null || options.advertiseUrl === "") {
    directUrl = null;
  } else {
    directUrl = options.advertiseUrl.replace(/\/+$/, "");
  }

  return { server, directUrl };
}
