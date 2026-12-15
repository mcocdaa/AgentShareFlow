import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

describe("repository hygiene & architecture guards", () => {
  it("tracks zero host-specific absolute paths and zero lockfile mirror URLs", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    })
      .split("\0")
      .filter((rel) => rel.length > 0);

    const hostPatterns = [
      new RegExp("/" + "home" + "/" + "mcocdaa"),
      new RegExp("/" + "Users" + "/"),
      new RegExp("C:\\\\" + "Users" + "\\\\"),
    ];

    const hostHits: string[] = [];
    for (const rel of tracked) {
      const fullPath = path.join(REPO_ROOT, rel);
      const stat = lstatSync(fullPath);
      if (!stat.isFile()) continue;
      const content = readFileSync(fullPath, "utf8");
      if (content.includes("\0")) continue;
      if (hostPatterns.some((re) => re.test(content))) {
        hostHits.push(rel);
      }
    }
    expect(hostHits).toEqual([]);

    const lockfile = readFileSync(path.join(REPO_ROOT, "pnpm-lock.yaml"), "utf8");
    const mirrorRe = new RegExp(
      [
        "npm" + "mirror",
        "pypi\\." + "tuna",
        "mirrors\\." + "aliyun",
        "mirrors\\." + "ustc",
      ].join("|"),
      "i",
    );
    expect(lockfile).not.toMatch(mirrorRe);
  });

  it("keeps CLAUDE.md symlinked to AGENTS.md", () => {
    const claudePath = path.join(REPO_ROOT, "CLAUDE.md");
    expect(lstatSync(claudePath).isSymbolicLink()).toBe(true);
    expect(readlinkSync(claudePath)).toBe("AGENTS.md");
  });

  it("keeps shared wire DTOs consolidated in @agentshare/core/protocol and dynamic SERVER_VERSION", () => {
    const webApi = readFileSync(
      path.join(REPO_ROOT, "packages/web/src/api.ts"),
      "utf8",
    );
    for (const dto of [
      "HealthResponse",
      "ServerInfo",
      "InviteRecord",
      "RoomMember",
      "LocalNodeStatus",
      "PendingApproval",
    ]) {
      expect(webApi).not.toMatch(new RegExp(`export\\s+interface\\s+${dto}\\b`));
    }

    const serverApp = readFileSync(
      path.join(REPO_ROOT, "packages/server/src/app.ts"),
      "utf8",
    );
    expect(serverApp).not.toMatch(/SERVER_VERSION\s*=\s*["']\d+\.\d+\.\d+/);
    expect(serverApp).toContain("../package.json");
  });
});
