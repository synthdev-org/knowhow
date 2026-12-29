// Serves the agent skill that ships with each image, so self-hosted customers
// can download the copy matching their server version. "/" redirects to the
// admin UI; /install.sh serves the knowhow-axi installer; everything else is a 404. No request path ever reaches the disk.
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";

const SKILL_PATH = "/skills/knowhow/SKILL.md";
const INSTALL_PATH = "/install.sh";
const BASE_URL_TOKEN = "__KNOWHOW_AXI_BASE_URL__";

export function createSkillsServer(options: { skillFile: string; installFile: string; axiBaseUrl?: string }): { server: Server; close: () => Promise<void> } {
  // Read once at startup: a missing file fails the boot, not every request.
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- operator-configured file path read once at boot, never a request path
  const skill = readFileSync(options.skillFile);
  // Fill in the installer's default release base URL (first occurrence only).
  const install = Buffer.from(
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- operator-configured file path read once at boot, never a request path
    readFileSync(options.installFile, "utf8").replace(BASE_URL_TOKEN, () => options.axiBaseUrl ?? BASE_URL_TOKEN),
  );

  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (path === SKILL_PATH) {
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-cache" });
      res.end(skill);
    } else if (path === INSTALL_PATH) {
      res.writeHead(200, { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-cache" });
      res.end(install);
    } else if (path === "/") {
      res.writeHead(302, { location: "/admin/" });
      res.end();
    } else {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
    }
  });

  return {
    server,
    close: () => new Promise((resolve, reject) => server.close((err) => {
          if (err) reject(err);
          else resolve();
        })),
  };
}
