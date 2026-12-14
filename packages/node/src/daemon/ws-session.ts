import WebSocket from "ws";
import {
  ServerToClientFrameSchema,
  TransportError,
  type ClientToServerFrame,
  type NodePresence,
  type P2pPacket,
  type ServerToClientFrame,
} from "@agentshare/core";
import { httpToWsUrl } from "../config.js";
import type { WebRtcSignalSendInput } from "../webrtc.js";
import { DaemonHttpError } from "./http-utils.js";

export type NodeRegisteredFrame = Extract<
  ServerToClientFrame,
  { type: "node.registered" }
>;

export interface DaemonWsSessionOptions {
  serverUrl: string;
  token: string;
  wsHeartbeatMs: number;
  reconnectBaseMs: number;
  reconnectMaxMs: number;
  buildRegisterFrame: () => Extract<ClientToServerFrame, { type: "node.register" }>;
  onRegistered: (frame: NodeRegisteredFrame) => void;
  onFrame: (frame: ServerToClientFrame) => void;
  onLog: (message: string) => void;
}

export class DaemonWsSession {
  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;

  private _online = false;
  private _authStopped = false;
  private _reconnectCount = 0;
  private closing = false;

  constructor(private readonly options: DaemonWsSessionOptions) {}

  get online(): boolean {
    return this._online;
  }

  get authStopped(): boolean {
    return this._authStopped;
  }

  get reconnectCount(): number {
    return this._reconnectCount;
  }

  get isOpen(): boolean {
    return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  resetForStart(): void {
    this.closing = false;
    this._authStopped = false;
    this._online = false;
    this.reconnectAttempts = 0;
  }

  connectInitial(): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const resolveOnce = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const rejectOnce = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };
      this.openWebSocket({
        onRegistered: resolveOnce,
        onInitialError: rejectOnce,
      });
    });
  }

  sendFrame(frame: ClientToServerFrame): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket is not connected");
    }
    this.ws.send(JSON.stringify(frame));
  }

  sendWebRtcSignal(
    signal: WebRtcSignalSendInput,
    cachedPeer?: NodePresence,
  ): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new TransportError(
        "WEBRTC_UNAVAILABLE",
        "WebSocket is not connected",
        { mode: "webrtc" },
      );
    }
    if (cachedPeer && !cachedPeer.online) {
      throw new TransportError(
        "WEBRTC_UNAVAILABLE",
        `Peer ${cachedPeer.handle} is offline`,
        { mode: "webrtc" },
      );
    }
    this.sendFrame({
      type: signal.frameType,
      toNodeId: signal.toNodeId,
      signalType: signal.signalType,
      payload: signal.payload,
    });
  }

  forwardViaRelay(
    toNodeId: string,
    packet: P2pPacket,
    cachedPeer?: NodePresence,
  ): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new TransportError("RELAY_FAILED", "WebSocket is not connected", {
          mode: "relay",
        }),
      );
    }
    if (cachedPeer && !cachedPeer.online) {
      return Promise.reject(
        new TransportError(
          "RELAY_FAILED",
          `Peer ${cachedPeer.handle} is offline`,
          { mode: "relay" },
        ),
      );
    }
    const frame: ClientToServerFrame = {
      type: "relay.forward",
      toNodeId,
      packet,
    };
    return new Promise((resolve, reject) => {
      this.ws?.send(JSON.stringify(frame), (err) => {
        if (err) {
          reject(
            new TransportError("RELAY_FAILED", err.message, {
              mode: "relay",
              cause: err,
            }),
          );
          return;
        }
        resolve();
      });
    });
  }

  close(): void {
    this.closing = true;
    this.stopHeartbeat();
    this.clearReconnectTimer();

    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.terminate();
      }
    }
    this._online = false;
  }

  private openWebSocket(hooks?: {
    onRegistered?: () => void;
    onInitialError?: (err: Error) => void;
  }): void {
    if (this.closing || this._authStopped) return;

    const wsUrl = `${httpToWsUrl(this.options.serverUrl)}?token=${encodeURIComponent(this.options.token)}`;
    const ws = new WebSocket(wsUrl);
    this.ws = ws;
    let opened = false;
    let registered = false;

    ws.on("unexpected-response", (_req, res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      this._online = false;
      if (status === 401 || status === 403) {
        this._authStopped = true;
        this.clearReconnectTimer();
        const err = new DaemonHttpError(
          status,
          `WebSocket authentication failed (HTTP ${status})`,
        );
        this.options.onLog(err.message);
        hooks?.onInitialError?.(err);
        ws.terminate();
        return;
      }
      const err = new Error(`Unexpected WebSocket HTTP response: ${status}`);
      if (hooks?.onInitialError) {
        hooks.onInitialError(err);
      } else {
        this.scheduleReconnect();
      }
      ws.terminate();
    });

    ws.on("open", () => {
      opened = true;
      this.reconnectAttempts = 0;
      this.sendFrame(this.options.buildRegisterFrame());
      this.startHeartbeat();
    });

    ws.on("message", (data) => {
      const raw = typeof data === "string" ? data : data.toString("utf8");
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw);
      } catch {
        return;
      }
      const parsed = ServerToClientFrameSchema.safeParse(parsedJson);
      if (!parsed.success) {
        return;
      }
      const frame = parsed.data;
      if (frame.type === "node.registered") {
        registered = true;
        this._online = true;
        this.options.onRegistered(frame);
        hooks?.onRegistered?.();
        return;
      }
      this.options.onFrame(frame);
    });

    ws.on("error", (err) => {
      if (/\b401\b/.test(err.message)) {
        this._authStopped = true;
        this.clearReconnectTimer();
      }
      if (!registered && hooks?.onInitialError) {
        hooks.onInitialError(err);
      }
    });

    ws.on("close", (code) => {
      this.stopHeartbeat();
      if (this.ws === ws) {
        this.ws = null;
      }
      this._online = false;
      if (code === 4001) {
        this._authStopped = true;
        this.clearReconnectTimer();
        hooks?.onInitialError?.(
          new DaemonHttpError(401, "WebSocket closed with auth error (4001)"),
        );
        return;
      }
      if (!registered && hooks?.onInitialError) {
        hooks.onInitialError(
          new Error(
            opened
              ? `WebSocket closed before registration completed (code ${code})`
              : `WebSocket closed before opening (code ${code})`,
          ),
        );
        return;
      }
      if (!this.closing && !this._authStopped) {
        this.scheduleReconnect();
      }
    });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.sendFrame({ type: "ping" });
      }
    }, this.options.wsHeartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.closing || this._authStopped || this.reconnectTimer) return;
    const delay = Math.min(
      this.options.reconnectBaseMs * 2 ** this.reconnectAttempts,
      this.options.reconnectMaxMs,
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closing || this._authStopped) return;
      this._reconnectCount += 1;
      this.openWebSocket();
    }, delay);
    this.reconnectTimer.unref?.();
  }
}
