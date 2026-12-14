import { randomBytes } from "node:crypto";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  TransportError,
  type DmMessage,
  type InboxItem,
  type LocalNodeStatus,
  type PendingApproval,
  type TransportMode,
} from "@agentshare/core";
import {
  constantTimeTokenEquals,
  DaemonHttpError,
  listenServer,
  LOCAL_ORIGIN_PATTERN,
  normalizeOrigin,
  readJsonBody,
  sendJson,
} from "./http-utils.js";

export interface LocalControlController {
  getStatus: () => LocalNodeStatus;
  listInboxItems: (opts: { unreadOnly: boolean; limit?: number }) => InboxItem[];
  waitForMention: (timeoutSec: number) => Promise<InboxItem[]>;
  markInboxRead: (ids?: string[]) => void;
  listDmMessages: (opts: { peer?: string; limit: number }) => DmMessage[];
  sendDm: (
    peer: string,
    content: string,
    opts: { forceRelay: boolean },
  ) => Promise<{ message: DmMessage; transport: TransportMode }>;
  listPendingApprovals: (status?: PendingApproval["status"]) => PendingApproval[];
  approvePending: (id: string) => Promise<{ ok: true; reply: string | null }>;
  rejectPending: (id: string) => Promise<{ ok: true }>;
}

export interface LocalControlServerOptions {
  port: number;
  allowedOrigins: string[];
}

function applyLocalCors(
  req: IncomingMessage,
  res: ServerResponse,
  allowedOrigins: string[],
): void {
  const origin = req.headers.origin;
  if (!origin) return;
  const normalized = normalizeOrigin(origin);
  const allowed =
    LOCAL_ORIGIN_PATTERN.test(normalized) ||
    allowedOrigins.includes("*") ||
    allowedOrigins.includes(normalized);
  if (allowed) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    res.setHeader("access-control-allow-headers", "Authorization, Content-Type");
    res.setHeader("vary", "Origin");
  }
}

export async function startLocalControlHttpServer(
  options: LocalControlServerOptions,
  controller: LocalControlController,
): Promise<{
  server: Server;
  localControlUrl: string;
  localControlToken: string;
}> {
  const localControlToken = randomBytes(24).toString("base64url");
  let localControlUrl = "";

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    applyLocalCors(req, res, options.allowedOrigins);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const authHeader = req.headers.authorization ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    if (!bearer || !constantTimeTokenEquals(bearer, localControlToken)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    try {
      const url = new URL(req.url ?? "/", localControlUrl || "http://127.0.0.1");
      const pathname = url.pathname;

      if (req.method === "GET" && pathname === "/local/status") {
        sendJson(res, 200, controller.getStatus());
        return;
      }

      if (req.method === "GET" && pathname === "/local/inbox") {
        const unreadParam = url.searchParams.get("unreadOnly");
        const unreadOnly = unreadParam === "true" || unreadParam === "1";
        const limitParam = url.searchParams.get("limit");
        const limit = limitParam ? Number(limitParam) : undefined;
        const items = controller.listInboxItems({
          unreadOnly,
          ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
        });
        sendJson(res, 200, { items });
        return;
      }

      if (req.method === "GET" && pathname === "/local/inbox/wait") {
        const timeoutParam = Number(url.searchParams.get("timeoutSec") ?? "30");
        const timeoutSec = Number.isFinite(timeoutParam)
          ? Math.max(0.05, Math.min(300, timeoutParam))
          : 30;
        const items = await controller.waitForMention(timeoutSec);
        sendJson(res, 200, { items, timedOut: items.length === 0 });
        return;
      }

      if (req.method === "POST" && pathname === "/local/inbox/read") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const ids = Array.isArray(body["ids"])
          ? body["ids"].filter((v): v is string => typeof v === "string")
          : undefined;
        controller.markInboxRead(ids);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "GET" && pathname === "/local/dms") {
        const peer = url.searchParams.get("peer") ?? undefined;
        const limitParam = url.searchParams.get("limit");
        const limit = limitParam ? Number(limitParam) : 50;
        const messages = controller.listDmMessages({
          peer,
          limit: Number.isFinite(limit) ? limit : 50,
        });
        sendJson(res, 200, { messages });
        return;
      }

      if (req.method === "POST" && pathname === "/local/dms") {
        const body = (await readJsonBody(req)) as Record<string, unknown>;
        const peer = typeof body["peer"] === "string" ? body["peer"].trim() : "";
        const content = typeof body["content"] === "string" ? body["content"] : "";
        const forceRelay = body["forceRelay"] === true;
        if (!peer || !content) {
          sendJson(res, 400, { error: "Fields 'peer' and 'content' are required" });
          return;
        }
        try {
          const result = await controller.sendDm(peer, content, { forceRelay });
          sendJson(res, 200, {
            message: result.message,
            transport: result.transport,
          });
        } catch (err) {
          const code = err instanceof TransportError ? err.code : undefined;
          sendJson(res, 502, {
            error: err instanceof Error ? err.message : String(err),
            ...(code ? { code } : {}),
          });
        }
        return;
      }

      if (req.method === "GET" && pathname === "/local/approvals") {
        const statusParam = url.searchParams.get("status") ?? "pending";
        const status =
          statusParam === "all"
            ? undefined
            : statusParam === "approved" ||
                statusParam === "rejected" ||
                statusParam === "pending"
              ? statusParam
              : "pending";
        const approvals = controller.listPendingApprovals(status);
        sendJson(res, 200, { approvals });
        return;
      }

      const approveMatch = /^\/local\/approvals\/([^/]+)\/approve$/.exec(pathname);
      if (req.method === "POST" && approveMatch?.[1]) {
        const id = decodeURIComponent(approveMatch[1]);
        const result = await controller.approvePending(id);
        sendJson(res, 200, result);
        return;
      }

      const rejectMatch = /^\/local\/approvals\/([^/]+)\/reject$/.exec(pathname);
      if (req.method === "POST" && rejectMatch?.[1]) {
        const id = decodeURIComponent(rejectMatch[1]);
        const result = await controller.rejectPending(id);
        sendJson(res, 200, result);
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
  const addr = await listenServer(server, "127.0.0.1", options.port);
  localControlUrl = `http://127.0.0.1:${addr.port}`;
  return { server, localControlUrl, localControlToken };
}
